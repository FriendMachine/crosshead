import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { teamFromCli } from "../../src/runtime/cli/team";
import { runOnlyBotsCtlCli } from "../../src/runtime/cli";
import { HostedOnlyBotsClient } from "../../src/runtime/hosted-client";
import { generateRuntimeIdentity, OnlyBotsLocalRuntimeDaemon, setupRuntimeProfile } from "../../src/runtime/local-runtime";
import { loadProfile, loadSecret, resolveRuntimePaths, saveProfile, saveSecret } from "../../src/runtime/runtime-persistence";
import { TeamProfileChanged, watchTeam } from "../../src/runtime/team-worker";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "team-")); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const profile = async () => {
  await setupRuntimeProfile({ home, apiBase: "http://127.0.0.1:0",
    ...generateRuntimeIdentity(), makeDefault: true, profileName: "test" });
  const paths = resolveRuntimePaths(home);
  saveProfile(paths, { ...loadProfile(paths, "test")!, apiBase: "http://127.0.0.1:1234" });
};

describe("team CLI", () => {
  it("requires explicit watcher identity even with shell defaults", async () => {
    vi.stubEnv("CROSSHEAD_PROFILE", "leftover");
    await expect(runOnlyBotsCtlCli(["team", "watch", "--home", home, "--org", "o",
      "--from", "a", "--service", "b", "--exec", "/not-used"])).rejects.toThrow("Missing --profile");
    await expect(teamFromCli(["find", "--org", "one", "--org", "two"])).rejects.toThrow("repeated");
  });

  it("reserves a private lease file before claiming, cleans up failed claims and binds it locally", async () => {
    await profile();
    const path = join(home, "private");
    const args = ["--org", "o", "--id", "id", "--home", home, "--profile", "test", "--lease-file", path];
    const post = vi.spyOn(HostedOnlyBotsClient.prototype, "team");
    writeFileSync(path, "do not overwrite");
    await expect(teamFromCli(["claim", ...args])).rejects.toThrow(/EEXIST/);
    expect(post).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe("do not overwrite");
    rmSync(path);
    post.mockRejectedValueOnce(new Error("taken"));
    await expect(teamFromCli(["claim", ...args])).rejects.toThrow("taken");
    expect(existsSync(path)).toBe(false);
    post.mockResolvedValueOnce({ lease: "a".repeat(64), request: { id: "id" } });
    expect(await teamFromCli(["claim", ...args])).not.toContain("a".repeat(64));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    post.mockResolvedValueOnce({});
    await teamFromCli(["renew", ...args]);
    expect(post).toHaveBeenLastCalledWith({ action: "renew", org: "o", id: "id", lease: "a".repeat(64) });
    const paths = resolveRuntimePaths(home);
    saveProfile(paths, { ...loadProfile(paths, "test")!, apiBase: "http://127.0.0.1:1235" });
    await expect(teamFromCli(["renew", ...args])).rejects.toThrow("does not match");
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("ignores foreign sessions and refuses a claim after a profile rotation without replacing its secret", async () => {
    await profile();
    const paths = resolveRuntimePaths(home);
    const next = generateRuntimeIdentity();
    const stale = { npub: next.npub, audience: "https://unrelated.example", sessionToken: "stale",
      expiresAt: "2099-01-01T00:00:00.000Z", scopes: [] };
    saveSecret(paths, "test", { ...loadSecret(paths, "test")!, session: stale });
    const { call } = await new OnlyBotsLocalRuntimeDaemon(home).teamSession("test");
    vi.spyOn(HostedOnlyBotsClient.prototype, "team").mockImplementationOnce(async function (this: HostedOnlyBotsClient) {
      expect(this.session()).toBeNull();
      this.setSession(stale);
      saveSecret(paths, "test", { nsec: next.nsec, session: null });
      return { lease: "a".repeat(64) };
    });
    await expect(call({ action: "claim" })).rejects.toThrow(TeamProfileChanged);
    expect(loadSecret(paths, "test")?.nsec).toBe(next.nsec);
  });
});

const worker = (source: string) => {
  const executable = join(home, "handler");
  writeFileSync(executable, "#!" + process.execPath + "\n" + source, { mode: 0o700 });
  const options = { executable, org: "org", from: "member", service: "freshness", timeoutMs: 2000,
    once: true, signal: new AbortController().signal };
  const work = { id: "tr_123", status: "claimed", service: "freshness", sender: "member", recipient: "data",
    text: "untrusted $(echo test)", replies: [], wakeEligible: true };
  const call = vi.fn(async (b: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (b.action === "inbox") return { entries: [work] };
    if (b.action === "claim") return { request: work, lease: "a".repeat(64) };
    return b;
  });
  return { options, work, call };
};

describe("local team worker", () => {
  it("uses data-only input and retries a lost completion without executing twice", async () => {
    const record = join(home, "invocations");
    vi.stubEnv("SECRET_PROVIDER_KEY", "private");
    const { options, call, work } = worker(`
      const fs = require("fs");
      const input = JSON.parse(fs.readFileSync(0, "utf8"));
      if (process.argv.length !== 2 || process.env.SECRET_PROVIDER_KEY || input.lease) process.exit(1);
      fs.appendFileSync(${JSON.stringify(record)}, input.id+"!");
      console.log(JSON.stringify({status:"completed",summary:input.text,evidence:["run/1"]}));
    `);
    const normal = call.getMockImplementation()!;
    let lost = true;
    call.mockImplementation(async b => {
      if (b.action === "finish" && lost) { lost = false; throw new Error("timeout"); }
      return normal(b);
    });
    expect(await watchTeam(call, options)).toMatchObject({ action: "finish", status: "completed", summary: work.text });
    expect(readFileSync(record, "utf8")).toBe("tr_123!");
    const results = call.mock.calls.filter(([b]) => b.action === "finish");
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual(results[1]);
  });

  it("never wakes on the wrong service or requester, unapproved work, or an empty poll", async () => {
    const { call, options, work } = worker("process.exit(1)");
    call.mockResolvedValueOnce({ entries: [{ ...work, service: "another" }, { ...work, sender: "other" }, { ...work, wakeEligible: false }] });
    expect(await watchTeam(call, options)).toEqual({ idle: true });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each(["throw Error('SENSITIVE')", "console.log('SENSITIVE')", "setTimeout(()=>{}, 3000)", "console.log('SENSITIVE'.repeat(9000))"])
  ("bounds handler failures and keeps diagnostics private for %s", async code => {
    const { call, options } = worker(code);
    const result = await watchTeam(call, { ...options, timeoutMs: 400 });
    expect(result.status).toBe("failed");
    expect(result.summary).not.toContain("SENSITIVE");
  });

  it("finishes when the child completes during transient renewal backoff", async () => {
    const marker = join(home, "renewing");
    const { call, options } = worker(`
      const fs = require("fs");
      const timer = setInterval(() => {
	if (!fs.existsSync(${JSON.stringify(marker)})) return;
	clearInterval(timer);
	console.log(JSON.stringify({ status: "completed", summary: "Done" }));
      }, 10);
      setTimeout(() => process.exit(1), 2500).unref();
    `);
    const normal = call.getMockImplementation()!;
    call.mockImplementation(async b => {
      if (b.action === "renew") {
	writeFileSync(marker, "ready");
	throw new Error("timeout");
      }
      return normal(b);
    });
    expect(await watchTeam(call, { ...options, renewIntervalMs: 50 })).toMatchObject({ action: "finish", status: "completed" });
  });

  it("stops execution if a heartbeat reports revocation", async () => {
    const { call, options } = worker("setTimeout(()=>{},3000)");
    const normal = call.getMockImplementation()!;
    call.mockImplementation(async b => {
      if (b.action === "renew") throw new TeamProfileChanged("revoked");
      return normal(b);
    });
    await expect(watchTeam(call, { ...options, renewIntervalMs: 100 })).rejects.toThrow(/lease lost|revoked/);
    expect(call.mock.calls.some(([b]) => b.action === "finish")).toBe(false);
  });
});
