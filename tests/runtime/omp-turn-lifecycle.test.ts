import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import { hardenOmpExtensionSource } from "../../src/runtime/omp-adapter";
import { OMP_EXTENSION_SOURCE } from "../../src/runtime/omp-extension-template";

type Message = { role: string; content: unknown; timestamp?: number; stopReason?: string };
type Completed = { turnId: string; goal: string; summary: string; transcript: unknown[]; taskSucceeded: boolean | null };

const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });
const assistant = (text: string, stopReason = "stop"): Message => ({ role: "assistant", content: [{ type: "text", text }], stopReason });
const toolCall = (): Message => ({ role: "assistant", content: [{ type: "toolCall", name: "bash" }], stopReason: "toolUse" });

/** Runs the installed extension's own source against recorded OMP events, with the daemon calls captured. */
const load = () => {
  const source = hardenOmpExtensionSource(OMP_EXTENSION_SOURCE, "/runtime");
  const body = source
    .slice(source.indexOf("const ONLYBOTS_CONTEXT_PREFIX"))
    .replace("export default function", "function")
    .replace("runtime = new OmpOnlyBotsRuntime(", "runtime = createRuntime(");
  const prepared: { turnId: string; prompt: string }[] = [];
  const completed: Completed[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
  const extension = runInNewContext(`${body}\nonlybotsOmpExtension`, {
    process: { env: {}, pid: 1, argv: [] }, REPO_ROOT: "/work", MAX_SUMMARY_CHARS: 1_200, DEFAULT_REQUEST_TIMEOUT_MS: 1_000,
    fs: {}, path: { join: (...parts: string[]) => parts.join("/"), basename: (value: string) => value }, trace: () => {},
    createRuntime: () => ({
      startSession: async () => {},
      prepareTurn: async (turn: { turnId: string; prompt: string }) => {
        prepared.push(turn);
        return { packId: null, contextText: "SAVED CONTEXT" };
      },
      completeTurn: async (turn: Completed) => { completed.push(JSON.parse(JSON.stringify(turn))); },
    }),
  }) as (pi: unknown) => void;
  extension({ on: (name: string, handler: never) => handlers.set(name, handler), registerCommand: () => {} });
  const fire = (name: string, event: Record<string, unknown> = {}) =>
    handlers.get(name)?.({ type: name, ...event }, { cwd: "/work", ui: { notify: () => {} } });
  const context = async (...messages: Message[]) => ((await fire("context", { messages })) as { messages: Message[] } | undefined)?.messages;
  const start = async () => { await fire("before_agent_start"); await fire("agent_start"); };
  const end = async (messages: Message[] = []) => { await fire("agent_end", { messages }); await new Promise((resolve) => setImmediate(resolve)); };
  return { prepared, completed, fire, context, start, end };
};
const holdsContext = (message: Message) => JSON.stringify(message.content).includes("SAVED CONTEXT");

describe("OMP turn lifecycle", () => {
  it("saves one request once, however many model calls it takes", async () => {
    const omp = load();
    const request = user("fix the build", 1);
    const history: Message[] = [request];
    await omp.start();
    for (let step = 0; step < 5; step += 1) {
      const messages = await omp.context(...history);
      expect(messages?.filter(holdsContext)).toHaveLength(1);
      expect(holdsContext(messages![0])).toBe(true);
      await omp.fire("turn_end", { message: toolCall() });
      history.push(toolCall(), { role: "toolResult", content: "ok" });
    }
    await omp.context(...history);
    await omp.fire("turn_end", { message: assistant("The build passes.") });
    await omp.end([...history, assistant("The build passes.")]);

    expect(omp.prepared).toHaveLength(1);
    expect(omp.completed).toEqual([expect.objectContaining({
      turnId: omp.prepared[0].turnId, goal: "fix the build", summary: "The build passes.", taskSucceeded: true,
      transcript: [{ role: "user", content: "fix the build" }, { role: "assistant", content: "The build passes." }],
    })]);
  });

  it("never records OMP's own title and prediction requests", async () => {
    const omp = load();
    const request = user("fix the build", 1);
    await omp.start();
    await omp.context(request);
    const title = await omp.context(request, toolCall(), user("<title-request>", 2));
    expect(holdsContext(title![0])).toBe(true);
    expect(holdsContext(title![2])).toBe(false);
    await omp.fire("turn_end", { message: assistant("Done.") });
    await omp.context(request, assistant("Done."), user("<composer-prediction>", 3));
    await omp.end();
    expect(await omp.context(request, assistant("Done."), user("<composer-prediction>", 4))).toBeUndefined();

    expect(omp.prepared.map((turn) => turn.prompt)).toEqual(["fix the build"]);
    expect(omp.completed).toHaveLength(1);
    expect(JSON.stringify(omp.completed)).not.toMatch(/title-request|composer-prediction/);
  });

  it("keeps a message sent mid-request, and an identical later request", async () => {
    const omp = load();
    const first = user("ok", 1);
    const steer = user("also run lint", 2);
    await omp.start();
    await omp.context(first);
    await omp.fire("turn_end", { message: toolCall() });
    await omp.fire("before_agent_start");
    await omp.context(first, toolCall(), steer);
    await omp.fire("turn_end", { message: assistant("Both pass.") });
    await omp.end();
    await omp.start();
    await omp.context(first, toolCall(), steer, assistant("Both pass."), user("ok", 3));
    await omp.fire("turn_end", { message: assistant("Merged.") });
    await omp.end();

    expect(omp.completed.map((turn) => turn.transcript)).toEqual([
      [{ role: "user", content: "ok" }, { role: "user", content: "also run lint" }, { role: "assistant", content: "Both pass." }],
      [{ role: "user", content: "ok" }, { role: "assistant", content: "Merged." }],
    ]);
  });

  it("does not archive the history of a resumed session or repeat a prompt when OMP continues by itself", async () => {
    const omp = load();
    const history = [user("old request", 1), assistant("Old reply."), user("new request", 2)];
    await omp.start();
    await omp.context(...history);
    await omp.fire("turn_end", { message: assistant("New reply.") });
    await omp.end();
    await omp.start();
    await omp.context(...history, assistant("New reply."));
    await omp.fire("turn_end", { message: assistant("Background job finished.") });
    await omp.end();

    expect(omp.completed.map((turn) => turn.transcript)).toEqual([
      [{ role: "user", content: "new request" }, { role: "assistant", content: "New reply." }],
      [{ role: "assistant", content: "Background job finished." }],
    ]);
  });

  it.each(["interrupted", "quit"])("saves the request without a made-up reply when %s", async (how) => {
    const omp = load();
    await omp.start();
    await omp.context(user("fix the build", 1));
    await omp.fire("turn_end", { message: toolCall() });
    if (how === "quit") {
      await omp.fire("session_shutdown");
      await omp.fire("turn_end", { message: { role: "assistant", content: [], stopReason: "aborted" } });
    } else {
      await omp.fire("turn_end", { message: { role: "assistant", content: [], stopReason: "aborted" } });
      await omp.end();
    }
    expect(omp.completed).toEqual([expect.objectContaining({
      summary: "Failed a hooked turn.", taskSucceeded: null, transcript: [{ role: "user", content: "fix the build" }],
    })]);
  });
});

it("says so when a turn could not be saved", () => {
  expect(hardenOmpExtensionSource(OMP_EXTENSION_SOURCE, "/runtime")).toMatch(/catch \(error\) \{\s+try \{\s+ctx\.ui\.notify\("Crosshead could not save this turn/);
});

it("waits for an automatic update to replace the daemon before it sends a turn", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "crosshead-omp-update-"));
  try {
    const state = path.join(home, "state");
    mkdirSync(state);
    const daemon = (port: number) => writeFileSync(path.join(state, "daemon.json"), JSON.stringify({ status: "running", port, controlToken: "t" }));
    daemon(1111);
    const marker = path.join(state, "release-switch.json");
    writeFileSync(marker, JSON.stringify({ pid: process.ppid, at: Date.now(), phase: "restarting" }));
    const source = hardenOmpExtensionSource(OMP_EXTENSION_SOURCE, home);
    const start = source.indexOf("class OmpOnlyBotsRuntime");
    const fetch = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ saved: true }) }));
    const Runtime = runInNewContext(`${source.slice(start, source.indexOf("\n}\n", start) + 3)}\nOmpOnlyBotsRuntime`, {
      fs, path, process, fetch, AbortController, setTimeout, clearTimeout, DEFAULT_REQUEST_TIMEOUT_MS: 1_000, queryString: () => "",
      readJson: (file: string) => JSON.parse(readFileSync(file, "utf8")),
    });
    const runtime = Object.assign(Object.create(Runtime.prototype), { home, daemonFile: path.join(state, "daemon.json") });
    const sent = runtime.request("POST", "/v1/events", { body: {} });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fetch).not.toHaveBeenCalled();
    expect(Date.now() - JSON.parse(readFileSync(path.join(state, "host-activity.json"), "utf8")).at).toBeLessThan(5_000);
    daemon(2222);
    rmSync(marker);
    expect(await sent).toEqual({ saved: true });
    expect(fetch.mock.calls[0]![0]).toContain(":2222/v1/events");
    // An updater that died holds nothing back.
    writeFileSync(marker, JSON.stringify({ pid: 2 ** 30, at: Date.now() }));
    await runtime.request("POST", "/v1/events", { body: {} });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
