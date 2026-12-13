import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HostedOnlyBotsRequestError } from "./hosted-client";

export class TeamProfileChanged extends Error {}

export type TeamCall = (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
export type WorkerOptions = {
  org: string; service: string; from: string; executable: string; once: boolean;
  timeoutMs: number; signal: AbortSignal;
  renewIntervalMs?: number;
};
interface Work {
  id: string; sender: string; recipient: string; service: string;
  text: string; wakeEligible: boolean; replies: unknown[]; status: string;
}
type Result = { status: "completed" | "failed" | "declined"; summary: string; evidence?: string[] };
const failed = (summary: string): Result => ({ status: "failed", summary });

function parseResult(output: string): Result {
  try {
    const { status, summary, evidence } = JSON.parse(output);
    const valid = (s: unknown, max: number) => typeof s === "string" && s.trim() && s.length <= max &&
      !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s);
    if (["completed", "failed", "declined"].includes(status) && valid(summary, 1500) &&
	(evidence === undefined || (Array.isArray(evidence) && evidence.length <= 8 && evidence.every(e => valid(e, 300)))))
      return { status, summary, evidence };
  } catch { /* Never forward process diagnostics to the requester. */ }
  return failed("Handler returned an invalid result. Check the operation before retrying.");
}

// One explicit executable and no shell arguments. Private inputs travel over stdin.
// Keep the lease, runtime credentials and inherited provider keys out of the payload.
function runHandler(options: WorkerOptions, work: Work, signal: AbortSignal): Promise<Result> {
  signal.throwIfAborted();
  const { HOME, LANG, PATH, TMPDIR } = process.env;
  const child = spawn(options.executable, [], {
    shell: false, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"],
    env: { HOME, LANG, PATH, TMPDIR },
  });
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Result | undefined;
    const stop = (message: string) => {
      failure ??= failed(message);
      if (!child.pid) return;
      try {
	if (process.platform === "win32") child.kill("SIGKILL");
	else process.kill(-child.pid, "SIGKILL");
      } catch { /* The child may already have exited. */ }
      child.stdout.destroy();
    };
    const abort = () => stop("Worker stopped.");
    signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => stop("Handler timed out. Verify downstream state before retrying."), options.timeoutMs);
    child.stdin.on("error", () => stop("Could not deliver request to handler."));
    child.stdout.on("error", () => stop("Could not read handler output."));
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 16_384) stop("Handler output too large.");
      else chunks.push(chunk);
    });
    child.on("error", () => { failure = failed("Could not run handler."); });
    child.on("close", code => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      resolve(failure ?? (code === 0 ? parseResult(Buffer.concat(chunks).toString("utf8"))
	: failed("Handler exited unsuccessfully. Verify downstream state before retrying.")));
    });
    child.stdin.end(JSON.stringify({
      version: 1, org: options.org, id: work.id, service: work.service, from: work.sender, to: work.recipient,
      text: work.text, replies: work.replies,
    }) + "\n");
  });
}

async function handle(call: TeamCall, options: WorkerOptions, id: string) {
  const { org, from, service, signal } = options;
  const claim = await call({ action: "claim", org, id, worker: true, from, service });
  const work = claim.request as Work;
  const lease = claim.lease;
  if (!work || work.id !== id || work.sender !== from || work.service !== service ||
      work.status !== "claimed" || typeof lease !== "string" || !/^[a-f0-9]{64}$/.test(lease))
    throw new Error("Invalid team claim");
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  let lost = false;
  const heartbeat = (async () => {
    while (!stop.aborted) {
      await delay(Math.min(options.renewIntervalMs ?? 20_000, 20_000), undefined, { signal: stop }).catch(() => {});
      if (stop.aborted) return;
      try {
	for (let attempt = 0; ; attempt++) {
	  try {
	    await call({ action: "renew", org, id, lease });
	    break;
	  } catch (error) {
	    if (attempt >= 1 || error instanceof TeamProfileChanged ||
		(error instanceof HostedOnlyBotsRequestError && error.status < 500 && error.status !== 429)) throw error;
	    // Completion cancels the backoff too. Only a definitive denial
	    // or a failed retry should discard the result.
	    await delay(500, undefined, { signal: stop }).catch(() => {});
	    if (stop.aborted) return;
	  }
	}
      } catch {
	lost = true;
	controller.abort();
	return;
      }
    }
  })();
  let result;
  try {
    result = await runHandler(options, work, stop);
  } finally {
    controller.abort();
    await heartbeat;
  }
  if (lost || signal.aborted) throw new Error("Worker interrupted or lease lost. Check the request before retrying.");
  // Keep the result while resolving an ambiguous response. The service
  // recognizes a retry by the same lease holder with the same result.
  for (let attempt = 0; ; attempt++) {
    try {
      return await call({ action: "finish", org, id, lease, ...result });
    } catch (error) {
      if (attempt >= 2 || error instanceof TeamProfileChanged ||
	  (error instanceof HostedOnlyBotsRequestError && error.status < 500 && error.status !== 429)) throw error;
      await delay(500 * 2 ** attempt, undefined, { signal });
    }
  }
}

export async function watchTeam(call: TeamCall, options: WorkerOptions): Promise<Record<string, unknown>> {
  const { org, from, service, executable, once, signal } = options;
  if (!isAbsolute(executable) || !statSync(executable).isFile()) throw new Error("Use an absolute path to a trusted executable file");
  accessSync(executable, constants.X_OK);
  let after: string | undefined;
  let errors = 0;
  while (!signal.aborted) {
    let polling = true;
    try {
      const page = await call({ action: "inbox", org, service, from, pending: true, after });
      polling = false;
      after = typeof page.next === "string" ? page.next : undefined;
      const work = (page.entries as Work[]).find(w => w.sender === from && w.service === service && w.wakeEligible);
      errors = 0;
      if (work && !signal.aborted) {
	const result = await handle(call, options, work.id);
	if (once) return result;
	process.stderr.write("Finished team request " + work.id + "\n");
      } else if (once) {
	if (after) continue;
	return { idle: true };
      }
    } catch (error) {
      if (signal.aborted) break;
      const status = error instanceof HostedOnlyBotsRequestError ? error.status : 0;
      if (once || error instanceof TeamProfileChanged || (polling && [400, 401, 403, 404].includes(status))) throw error;
      errors++;
      process.stderr.write("Team poll or processing failed. Rechecking the queue.\n");
    }
    await delay(Math.min(60_000, 10_000 * 2 ** Math.min(errors, 3)), undefined, { signal }).catch(() => {});
  }
  return { stopped: true };
}
