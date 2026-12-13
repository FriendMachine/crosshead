import { workspaceHotScope } from "../../src/runtime/workspace-hot-memory";
import { shellQuote } from "../../src/runtime/adapter-utils";
import * as workspaceHooks from "../../src/runtime/workspace-hooks";
import { Interface } from "node:readline/promises";
import { scopedQuickstartFromCli, workspaceHooksFromCli } from "../../src/runtime/cli/workspace";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installCodexAdapter, loadCodexAdapterConfig } from "../../src/runtime/codex-adapter";
import { installClaudeCodeAdapter } from "../../src/runtime/claude-code-adapter";
import { generateRuntimeIdentity, installRuntimeCore, reapplyManagedRuntimeRelease, setupRuntimeProfile, stopDetachedRuntimeDaemon, updateRuntimeAdapterVersion } from "../../src/runtime/local-runtime";
import { readDaemonOwnershipState } from "../../src/runtime/daemon-ownership";
import { loadProfile, resolveRuntimePaths, saveProfile } from "../../src/runtime/runtime-persistence";
import { readLocalHotMemory, writeLocalHotMemory } from "../../src/runtime/local-hot-memory";
import { inspectWorkspaceHooks, refreshWorkspaceHooks, workspaceBindingStatus } from "../../src/runtime/workspace-hooks";
import { filterHotMemorySnapshotForWorkspace } from "../../src/runtime/host-adapter-base";
import { HostedOnlyBotsClient } from "../../src/runtime/hosted-client";
import { isRuntimeProfileName } from "../../src/runtime/runtime-env";
import { shouldGuideQuickstart } from "../../src/runtime/cli/quickstart";
import * as workspaceIdentity from "../../src/runtime/workspace-identity";
import { runOnlyBotsCodexHookCli } from "../../src/runtime/codex-hook";
import { runOnlyBotsClaudeCodeHookCli } from "../../src/runtime/claude-code-hook";

const repo = path.resolve(__dirname, "../..");
const cliFile = path.join(repo, "dist/runtime/cli.js");
const daemonFile = path.join(repo, "dist/runtime/daemon.js");
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fixture = () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "xhd-upgrade-"))); dirs.push(root);
  const home = path.join(root, "runtime"), project = path.join(root, "project");
  const codexHome = path.join(root, "codex"), claudeHome = path.join(root, "claude");
  for (const dir of [project, codexHome, claudeHome]) mkdirSync(dir, { recursive: true });
  const env = { PATH: process.env.PATH!, TMPDIR: tmpdir(), CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome, CROSSHEAD_PROFILE: "leftover", CROSSHEAD_HOOK_AUTOSTART: "0" };
  const run = (...args: string[]) => spawnSync(process.execPath, [cliFile, ...args, "--home", home], { cwd: project, env, encoding: "utf8", timeout: 12000 });
  const cli = (...args: string[]) => { const result = run(...args); expect(result.status, result.stderr || result.stdout).toBe(0); return result.stdout; };
  const hooks = (host: "codex" | "claude-code") => inspectWorkspaceHooks(home, project).bindings.find(binding => binding.host === host)!;
  const invoke = (host: "codex" | "claude-code", event: string, payload: object) => {
    const file = hooks(host).file;
    const command = JSON.parse(readFileSync(file, "utf8")).hooks[event].at(-1).hooks[0].command;
    const result = spawnSync("sh", ["-c", command], { cwd: project, env, input: JSON.stringify({ cwd: project, ...payload }), encoding: "utf8", timeout: 10000 });
    expect(result.status, result.stderr).toBe(0); expect(result.stderr).toBe(""); return result.stdout;
  };
  return { root, home, project, codexHome, claudeHome, cli, run, hooks, invoke, env };
};
const profile = async (home: string, name: string) => setupRuntimeProfile({ home, profileName: name, apiBase: "http://127.0.0.1:0", ...generateRuntimeIdentity(), makeDefault: false });

describe("workspace identity safeguards", () => {
  it("enrolls the exact workspace used by the installed Codex hook for paid dream capture", async () => {
    const f = fixture();
    const paths = resolveRuntimePaths(f.home);
    const nested = path.join(f.project, "src");
    mkdirSync(nested);
    await profile(f.home, "work");
    f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile", "work", "--source-excerpts", "off", "--no-start");
    // The hosted client can queue work offline. Never contact a real account.
    saveProfile(paths, { ...loadProfile(paths, "work")!, apiBase: "http://127.0.0.1:9" });
    const capture = (...args: string[]) => f.cli("context", "dreams", "capture", ...args, "--workspace-root", nested, "--profile", "work");
    try {
      f.cli("start", "--profile", "work", "--port", "0");
      const status = JSON.parse(capture("status"));
      expect(status.nextCommand).toContain("enable --confirm-paid --profile 'work'");
      const enrollment = JSON.parse(capture("enable", "--confirm-paid"));
      expect(JSON.parse(f.cli("context", "dreams", "capture", "status", "--workspace-root", nested)))
	.toMatchObject({ profile: "work", enabled: true });
      expect(enrollment).toMatchObject({ enabled: true, workspaceId: "repo:" + f.project });
      const turn = { session_id: "one", turn_id: "turn-1" };
      f.invoke("codex", "UserPromptSubmit", { ...turn, prompt: "Inspect the queue" });
      f.invoke("codex", "UserPromptSubmit", { session_id: "two", turn_id: "turn-2", prompt: "Check data freshness" });
      f.invoke("codex", "Stop", { session_id: "one", last_assistant_message: "The queue orders entries by their receipt ID." });
      f.invoke("codex", "Stop", { session_id: "one", last_assistant_message: "Duplicate stop." });
      f.invoke("codex", "Stop", { session_id: "two", last_assistant_message: "The partition is current." });
      const queue = JSON.parse(readFileSync(path.join(paths.state, "queue.json"), "utf8"));
      expect(queue.items).toHaveLength(2);
      expect(JSON.parse(queue.items[1].payload.items[0].content)).toMatchObject({
	goal: "Check data freshness", summary: "The partition is current.", transcript: [],
      });
      expect(queue.items[0]).toMatchObject({ kind: "cold_batch", workspaceId: enrollment.workspaceId, profileName: "work" });
      expect(queue.items[0].payload.items).toHaveLength(1);
      expect(JSON.parse(queue.items[0].payload.items[0].content)).toMatchObject({
	goal: "Inspect the queue", summary: "The queue orders entries by their receipt ID.", transcript: [],
      });
      await profile(f.home, "other");
      f.cli("workspace", "profile", "set", "--profile", "other");
      expect(f.hooks("codex").profile).toBe("other");
      expect(JSON.parse(capture("disable")).enabled).toBe(false);
      const mismatched = f.run("context", "dreams", "capture", "enable", "--confirm-paid", "--profile", "work");
      expect(mismatched.status).toBe(1);
      expect(mismatched.stderr).toContain("different profile");
    } finally { if (readDaemonOwnershipState(paths)) await stopDetachedRuntimeDaemon(f.home); }
  }, 30000);

  it("isolates in-flight turns when a workspace changes profiles in either host", async () => {
    const f = fixture();
    const paths = resolveRuntimePaths(f.home);
    for (const name of ["first", "second"]) {
      await profile(f.home, name);
      saveProfile(paths, { ...loadProfile(paths, name)!, apiBase: "http://127.0.0.1:9", memoryMode: "auto" });
    }
    const hosts = ["codex", "claude-code"] as const;
    f.cli("quickstart", "--scope", "project", "--adapter", "both", "--profile", "first", "--no-start");
    try {
      f.cli("start", "--profile", "first", "--port", "0");
      const session = { session_id: "switch" };
      for (const host of hosts) f.invoke(host, "UserPromptSubmit", { ...session, prompt: "private question" });
      f.cli("workspace", "profile", "set", "--profile", "second");
      for (const host of hosts) {
	expect(f.hooks(host).profile).toBe("second");
	f.invoke(host, "Stop", { ...session, last_assistant_message: "private response" });
	f.invoke(host, "UserPromptSubmit", { ...session, prompt: "private question in second" });
      }
      f.cli("workspace", "profile", "set", "--profile", "first");
      for (const host of hosts) {
	f.invoke(host, "Stop", { ...session, last_assistant_message: "private response from second" });
      }
      f.cli("workspace", "profile", "set", "--profile", "second");
      for (const host of hosts) {
	f.invoke(host, "UserPromptSubmit", { session_id: host, prompt: "new question" });
	f.invoke(host, "Stop", { session_id: host, last_assistant_message: "new response" });
      }
      const queue = JSON.parse(readFileSync(path.join(paths.state, "queue.json"), "utf8"));
      expect(JSON.stringify(queue)).not.toMatch(/private (question|response)/);
      expect(queue.items).toHaveLength(2);
      for (const item of queue.items) {
	expect(item).toMatchObject({ kind: "cold_batch", profileName: "second" });
	expect(JSON.parse(item.payload.items[0].content)).toMatchObject({ goal: "new question", summary: "new response" });
      }
    } finally { if (readDaemonOwnershipState(paths)) await stopDetachedRuntimeDaemon(f.home); }
  }, 30000);

  it("requires an explicit directory choice and reports conflicting shell and hook profiles", async () => {
    const f = fixture();
    await profile(f.home, "default");
    await profile(f.home, "crosshead");
    f.cli("quickstart", "--scope", "all", "--adapter", "both", "--profile", "default", "--no-start");
    f.cli("workspace", "profile", "set", "--profile=crosshead");
    const file = path.join(f.home, "config", "workspace-hooks.json");
    const before = readFileSync(file, "utf8");
    for (const canonical of ["default", ""]) {
      Object.assign(f.env, { CROSSHEAD_PROFILE: canonical, ONLYBOTS_PROFILE: "default" });
      const result = f.run("workspace", "profile", "set");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("--profile");
      expect(readFileSync(file, "utf8")).toBe(before);
    }
    expect(JSON.parse(f.cli("status", "--json")).profile.name).toBe("default");
    expect(f.cli("workspace", "check")).toContain("Profile mismatch");
    for (const b of JSON.parse(f.cli("workspace", "check", "--json")).bindings) {
      expect(b.profile).toBe("crosshead");
      expect(b.profileWarning).toContain("shell selects default");
    }
    expect(f.cli("doctor")).toContain("Profile mismatch");
    try {
      f.cli("start", "--port", "0");
      expect(f.invoke("codex", "UserPromptSubmit", { session_id: "one", prompt: "Continue" })).toContain("profile=crosshead");
    } finally { await stopDetachedRuntimeDaemon(f.home); }
    f.env.CROSSHEAD_PROFILE = "crosshead";
    expect(f.cli("workspace", "check")).not.toContain("Profile mismatch");
    f.cli("quickstart", "--scope", "all", "--adapter", "both", "--no-start");
    expect(readFileSync(file, "utf8")).toBe(before);
    f.cli("workspace", "profile", "set", "--profile", "default");
    expect(f.hooks("codex").profile).toBe("default");
  }, 20000);

  it("stops guided setup when a concurrent explicit selection replaces the displayed profile", async () => {
    const f = fixture();
    for (const name of ["old", "new"]) await profile(f.home, name);
    const setup = (name: string) => f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile", name, "--no-start");
    setup("old");
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(Interface.prototype, "question").mockImplementation(async prompt => {
      if (prompt.startsWith("Profile name")) setup("new");
      return "";
    });
    const flags = { home: f.home, "workspace-root": f.project, "codex-home": f.codexHome, "no-start": true };
    await expect(scopedQuickstartFromCli(flags, { cliScriptPath: cliFile, daemonScriptPath: daemonFile }, true))
      .rejects.toThrow("saved host profile changed");
    expect(f.hooks("codex").profile).toBe("new");
  }, 15000);

  it("keeps separate host profiles across repeat guided setup, onboarding and workspace add", async () => {
    const f = fixture();
    for (const name of ["team", "personal", "leftover"]) await profile(f.home, name);
    f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile", "team", "--source-excerpts", "off", "--no-start");
    f.cli("workspace", "add", "--adapter", "claude-code", "--profile", "personal");
    const file = path.join(f.home, "config", "workspace-hooks.json");
    const before = readFileSync(file, "utf8");
    f.cli("onboard", "--scope", "project", "--adapter", "both", "--no-start");
    f.cli("workspace", "add", "--adapter", "both");
    f.env.CROSSHEAD_PROFILE = "";
    f.cli("quickstart", "--scope", "project", "--adapter", "both", "--no-start");
    expect(readFileSync(file, "utf8")).toBe(before);

    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(Interface.prototype, "question").mockImplementation(async prompt => prompt.startsWith("Host (") ? "both" : "");
    const flags = { home: f.home, "workspace-root": f.project, "codex-home": f.codexHome, "claude-home": f.claudeHome, "dry-run": true, json: true };
    const preview = JSON.parse(await scopedQuickstartFromCli(flags, { cliScriptPath: cliFile, daemonScriptPath: daemonFile }, true));
    expect(preview.newProfiles).toEqual([]);
    expect(preview.bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ host: "codex", profile: "team", sourceExcerpts: false }),
      expect.objectContaining({ host: "claude-code", profile: "personal" }),
    ]));
    f.cli("workspace", "add", "--adapter", "codex", "--profile", "personal");
    expect(f.hooks("codex").profile).toBe("personal");
    expect(f.hooks("codex").sourceExcerpts).toBe(false);
  }, 20000);
});

describe("legacy onboarding upgrades", () => {
  it("retains flat checkpoints through scoped startup/search/update and fully uninstalls adapters", async () => {
    const f = fixture();
    const paths = resolveRuntimePaths(f.home);
    const identity = await profile(f.home, "work");
    await installRuntimeCore({ home: f.home, cliScriptPath: cliFile, daemonScriptPath: daemonFile });
    await installCodexAdapter({ home: f.home, hostHome: f.codexHome, profileName: "work", codexBinary: "/bin/true", bridgeScriptPath: path.join(repo, "dist/runtime/codex-bridge.js"), hookScriptPath: path.join(repo, "dist/runtime/codex-hook.js") });
    await installClaudeCodeAdapter({ home: f.home, hostHome: f.claudeHome, workspaceRoot: f.project, profileName: "work", claudeBinary: "/bin/true", bridgeScriptPath: path.join(repo, "dist/runtime/claude-code-bridge.js"), hookScriptPath: path.join(repo, "dist/runtime/claude-code-hook.js") });
    const requirement = "Existing invoice requirements use integer cents and round half up.";
    const legacy = JSON.stringify({ runtime: "codex", continuityCheckpoints: [{ runtime: "codex", workspaceId: null, sessionId: "old", turnId: "old", goal: "invoice requirements", summary: requirement, occurredAt: new Date().toISOString() }] });
    writeLocalHotMemory(paths.state, legacy, "codex");
    expect(loadCodexAdapterConfig(f.home, f.codexHome).profileName).toBe("work");
    expect(f.cli("memory", "hot", "--profile=work", "--json")).toContain(requirement);
    const dry = JSON.parse(f.cli("quickstart", "--adapter", "pi", "--profile", "work", "--dry-run", "--json"));
    expect(dry).toMatchObject({ applied: false, scope: "legacy", adapter: "pi" });
    f.cli("quickstart", "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome, "--codex-bin", "/bin/true", "--no-start", "--json");
    expect(existsSync(path.join(paths.config, "workspace-hooks.json"))).toBe(false);
    try {
      f.cli("quickstart", "--scope", "project", "--adapter", "both", "--profile", "work", "--workspace-root", f.project, "--codex-home", f.codexHome, "--claude-home", f.claudeHome, "--port", "0", "--json");
      f.invoke("codex", "SessionStart", { source: "startup", session_id: "new" });
      expect(f.invoke("codex", "UserPromptSubmit", { session_id: "new", prompt: "Continue invoice requirements" })).toContain(requirement);
      expect(f.cli("memory", "search", "invoice", "--profile", "work", "--json")).toContain(requirement);
      await profile(f.home, "other");
      expect(JSON.stringify(readLocalHotMemory(paths.state, "all", identity))).toContain(requirement);
      expect(f.cli("memory", "hot", "--profile", "other", "--json")).not.toContain(requirement);
      const before = f.hooks("codex");
      const settings = JSON.parse(readFileSync(before.file, "utf8"));
      for (const groups of Object.values(settings.hooks) as Array<Array<{ hooks: Array<{command:string}> }>>) {
	for (const group of groups) for (const handler of group.hooks) handler.command = handler.command.replace(/ --source-excerpts (on|off)$/, "");
      }
      writeFileSync(before.file, JSON.stringify(settings));
      const nextRelease = path.join(paths.libRuntime, "fixture-next");
      mkdirSync(nextRelease, { recursive: true });
      cpSync(path.join(repo, "dist"), path.join(nextRelease, "dist"), { recursive: true });
      symlinkSync(path.join(repo, "node_modules"), path.join(nextRelease, "node_modules"), "dir");
      const nextScript = (name: string) => path.join(nextRelease, "dist/runtime", name);
      const nextScoped = require(nextScript("workspace-hooks.js"));
      const refreshed = vi.spyOn(nextScoped, "refreshWorkspaceHooks");
      await reapplyManagedRuntimeRelease(paths, {
	baseUrl: "http://127.0.0.1:0", releaseId: "fixture", releaseUrl: "", releaseSha256: "",
	releaseRoot: nextRelease, cliScriptPath: nextScript("cli.js"), daemonScriptPath: nextScript("daemon.js"),
	localRuntimeModulePath: nextScript("local-runtime.js"), codexAdapterModulePath: nextScript("codex-adapter.js"), claudeCodeAdapterModulePath: nextScript("claude-code-adapter.js"), piAdapterModulePath: nextScript("pi-adapter.js"),
      }, [{ name: "codex", profileName: "work", hostHome: f.codexHome, codexBinary: "/bin/true" }, { name: "claude-code", profileName: "work", hostHome: f.claudeHome, workspaceRoot: f.project, claudeBinary: "/bin/true" }]);
      expect(refreshed).toHaveBeenCalledTimes(1);
      expect(readFileSync(path.join(paths.bin, "crosshead-codex"), "utf8")).toContain(nextScript("codex-bridge.js"));
      expect(readFileSync(path.join(paths.bin, "crosshead-claude-code"), "utf8")).toContain(nextScript("claude-code-bridge.js"));
      await updateRuntimeAdapterVersion(f.home, "codex", "0.3.0");
      expect(f.hooks("codex")).toMatchObject({ id: before.id, profile: "work", configured: true });
      expect(JSON.parse(readFileSync(before.file, "utf8")).hooks.SessionStart).toHaveLength(1);
      f.invoke("claude-code", "SessionStart", { source: "resume", session_id: "resumed" });
      expect(f.invoke("claude-code", "UserPromptSubmit", { session_id: "resumed", prompt: "Continue invoice requirements" })).toContain(requirement);
      expect(readFileSync(path.join(paths.state, "local-hot-memory/codex.json"), "utf8")).toBe(legacy);
      f.env.CODEX_HOME = "";
      f.env.CLAUDE_CONFIG_DIR = "";
      f.cli("uninstall", "codex");
      for (const file of ["onlybots/codex-adapter.json", "skills/crosshead-bootstrap/SKILL.md"]) expect(existsSync(path.join(f.codexHome, file))).toBe(false);
      expect(existsSync(path.join(paths.bin, "crosshead-codex-hook"))).toBe(false);
      expect(f.hooks("claude-code").configured).toBe(true);
      f.cli("uninstall", "claude-code");
      expect(existsSync(path.join(f.claudeHome, "onlybots/claude-code-adapter.json"))).toBe(false);
      expect(existsSync(path.join(paths.bin, "crosshead-claude-code-hook"))).toBe(false);
    } finally { if (readDaemonOwnershipState(paths)) await stopDetachedRuntimeDaemon(f.home); }
  }, 30000);

  it("maps symlinks and subdirectories only to their own repository", () => {
    const f = fixture();
    mkdirSync(path.join(f.project, ".git")); writeFileSync(path.join(f.project, ".git/HEAD"), "ref: refs/heads/main\n");
    mkdirSync(path.join(f.project, "src"));
    const alias = path.join(f.root, "alias"); symlinkSync(f.project, alias);
    const checkpoint = { runtime: "codex", workspaceId: `repo:${alias}/src`, summary: "Old path rule", goal: "requirements", occurredAt: new Date().toISOString() };
    const snapshot = { scopes: [{ scope: "codex", content: JSON.stringify({ workspaceId: checkpoint.workspaceId, continuityCheckpoints: [checkpoint] }) }] };
    const mapped = filterHotMemorySnapshotForWorkspace(snapshot, `repo:${f.project}`, true);
    expect(JSON.stringify(mapped)).toContain("Old path rule");
    expect(JSON.stringify(mapped)).not.toContain(alias);
    const unrelated = path.join(f.root, "unrelated"); mkdirSync(unrelated);
    expect(filterHotMemorySnapshotForWorkspace(snapshot, `repo:${unrelated}`, true)).toBeNull();
    expect(snapshot.scopes[0]!.content).toContain(alias);
  });

  it("keeps generated Codex settings local and preserves already tracked hooks", async () => {
    const f = fixture(); await profile(f.home, "work");
    expect(spawnSync("git", ["init", "-q", f.project]).status).toBe(0);
    f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome, "--no-start");
    const local = path.join(f.project, ".codex/hooks.json");
    expect(spawnSync("git", ["-C", f.project, "check-ignore", local]).status).toBe(0);
    f.cli("workspace", "remove", "--workspace-root", f.project);
    writeFileSync(local, JSON.stringify({ hooks: {}, description: "team-owned" }));
    expect(spawnSync("git", ["-C", f.project, "add", ".codex/hooks.json"]).status).toBe(0);
    f.cli("workspace", "add", "--workspace-root", f.project, "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome);
    expect(f.hooks("codex").file).toBe(path.join(f.codexHome, "hooks.json"));
    expect(JSON.parse(readFileSync(local, "utf8"))).toEqual({ hooks: {}, description: "team-owned" });
  });

  it("retains a shared Git exclude while another worktree remains configured", async () => {
    const f = fixture(); await profile(f.home, "work");
    expect(spawnSync("git", ["init", "-q", f.project]).status).toBe(0);
    expect(spawnSync("git", ["-C", f.project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base"]).status).toBe(0);
    const sibling = path.join(f.root, "sibling");
    expect(spawnSync("git", ["-C", f.project, "worktree", "add", "-qb", "sibling", sibling]).status).toBe(0);
    f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome, "--no-start");
    f.cli("workspace", "add", "--workspace-root", sibling, "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome);
    f.cli("workspace", "remove", "--workspace-root", f.project);
    expect(spawnSync("git", ["-C", sibling, "check-ignore", ".codex/hooks.json"]).status).toBe(0);
  });

  it("keeps ambiguous legacy stores quarantined after a profile changes endpoint", async () => {
    const f = fixture();
    const first = await profile(f.home, "first");
    const key = generateRuntimeIdentity();
    await setupRuntimeProfile({ home: f.home, profileName: "second", apiBase: "http://127.0.0.1:0", ...key });
    const paths = resolveRuntimePaths(f.home);
    writeLocalHotMemory(paths.state, "Unknown ownership", "codex");
    expect(JSON.stringify(readLocalHotMemory(paths.state, "all", first))).not.toContain("Unknown ownership");
    vi.spyOn(HostedOnlyBotsClient.prototype, "ensureSession").mockResolvedValue(null as never);
    await setupRuntimeProfile({ home: f.home, profileName: "second", apiBase: "https://example.invalid", ...key });
    expect(JSON.stringify(readLocalHotMemory(paths.state, "all", first))).not.toContain("Unknown ownership");
    expect(readFileSync(path.join(paths.state, "local-hot-memory/codex.json"), "utf8")).toBe("Unknown ownership");
  });

  it("does not transfer legacy adoption to another profile or future unscoped captures", async () => {
    const f = fixture(); await profile(f.home, "first"); await profile(f.home, "second");
    f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile", "first", "--codex-home", f.codexHome, "--no-start");
    expect(f.hooks("codex").legacyUnscoped).toBe(true);
    const unscoped = { scopes: [{ scope: "codex", updated_at: "2099-01-01T00:00:00Z", content: JSON.stringify({ summary: "Future unrelated note" }) }] };
    expect(filterHotMemorySnapshotForWorkspace(unscoped, `repo:${f.project}`, true, true, "2026-01-01T00:00:00Z")).toBeNull();
    f.cli("workspace", "add", "--workspace-root", f.project, "--adapter", "codex", "--profile", "second", "--codex-home", f.codexHome);
    expect(f.hooks("codex").legacyUnscoped).toBe(false);
  });

  it("uses the persistence grammar for existing profile names", async () => {
    const f = fixture(); await profile(f.home, "work+personal");
    f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile=work+personal", "--codex-home", f.codexHome, "--no-start");
    expect(f.hooks("codex").profile).toBe("work+personal");
    expect(isRuntimeProfileName("a".repeat(128))).toBe(true);
    expect(isRuntimeProfileName("a".repeat(129))).toBe(false);
  });

  it.each([runOnlyBotsCodexHookCli, runOnlyBotsClaudeCodeHookCli])("treats corrupt policy as paused hook work", async run => {
    const f = fixture(); mkdirSync(path.join(f.home, "config"), { recursive: true });
    writeFileSync(path.join(f.home, "config/workspace-hooks.json"), "{partial");
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run(["PostToolUse", "--home", "/missing", "--binding", "ignored", "--source-excerpts", "off"], "invalid stdin")).resolves.toBeUndefined();
    await expect(run(["PostToolUse", "--home", f.home, "--binding", "ignored"], "invalid stdin")).resolves.toBeUndefined();
    expect(warning).not.toHaveBeenCalled();
    await expect(run(["SessionStart", "--home", f.home, "--binding", "ignored"], "{}")).resolves.toBeUndefined();
    expect(warning).toHaveBeenCalledOnce();
  });

  it.each(["{partial", JSON.stringify({ version: 9, scope: "project", bindings: [] })])("repairs invalid policy through the CLI while preserving its exact bytes: %s", async damaged => {
    const f = fixture(); await profile(f.home, "work");
    f.cli("quickstart", "--scope", "project", "--adapter", "both", "--profile", "work", "--codex-home", f.codexHome, "--claude-home", f.claudeHome, "--no-start");
    const paths = resolveRuntimePaths(f.home), file = path.join(paths.config, "workspace-hooks.json");
    const settingsFile = f.hooks("codex").file;
    const oldSettings = readFileSync(settingsFile, "utf8");
    writeFileSync(file, damaged);
    for (const command of ["list", "check"]) expect(JSON.parse(f.cli("workspace", command, "--json")).error).toContain("workspace repair");
    const doctor = JSON.parse(f.cli("doctor", "--profile", "work", "--json"));
    expect(doctor.checks.find((check: { id: string }) => check.id === "workspace_hooks")).toMatchObject({ ok: false });
    expect(doctor.checks.length).toBeGreaterThan(1);
    expect(f.run("install", "codex", "--profile", "work", "--codex-home", f.codexHome, "--codex-bin", "/bin/true").stderr).toContain("workspace repair");
    expect(f.run("uninstall", "codex").stderr).toContain("workspace repair");
    const preview = JSON.parse(f.cli("workspace", "repair", "--dry-run", "--json"));
    expect(preview.applied).toBe(false); expect(existsSync(preview.backup)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(damaged);
    const repaired = JSON.parse(f.cli("workspace", "repair", "--json"));
    expect(repaired.applied).toBe(true); expect(readFileSync(repaired.backup, "utf8")).toBe(damaged);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, scope: "manual", bindings: [] });
    expect(readFileSync(settingsFile, "utf8")).toBe(oldSettings);
    f.cli("quickstart", "--scope", "project", "--adapter", "both", "--profile", "work", "--codex-home", f.codexHome, "--claude-home", f.claudeHome, "--no-start");
    expect(JSON.parse(readFileSync(settingsFile, "utf8")).hooks.SessionStart).toHaveLength(1);
    expect(f.hooks("codex").configured).toBe(true);
    f.cli("install", "codex", "--profile", "work", "--codex-home", f.codexHome, "--codex-bin", "/bin/true");
    f.cli("uninstall", "codex");
    expect(existsSync(path.join(f.codexHome, "onlybots/codex-adapter.json"))).toBe(false);
  }, 15000);

  it("requires explicit consent before workspace add changes legacy user-wide coverage", async () => {
    const f = fixture(); await profile(f.home, "work");
    await installRuntimeCore({ home: f.home, cliScriptPath: cliFile, daemonScriptPath: daemonFile });
    const global = path.join(f.codexHome, "hooks.json");
    const legacy = `'${f.home}/bin/onlybots-codex-hook' SessionStart --home '${f.home}' --codex-home '${f.codexHome}'`;
    const text = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: legacy }] }] } });
    writeFileSync(global, text);
    const args = ["workspace", "add", "--workspace-root", f.project, "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome];
    expect(JSON.parse(f.cli(...args, "--dry-run", "--json")).replacesUserHooksIn).toEqual([global]);
    const rejected = f.run(...args);
    expect(rejected.status).toBe(1); expect(rejected.stderr).toContain("--replace-user-hooks");
    expect(readFileSync(global, "utf8")).toBe(text);
    expect(existsSync(path.join(f.home, "config/workspace-hooks.json"))).toBe(false);
    f.cli(...args, "--replace-user-hooks");
    expect(f.hooks("codex").configured).toBe(true);
  });

  it("rechecks the selected profile identity before applying workspace add", async () => {
    const f = fixture(); await profile(f.home, "work");
    await installRuntimeCore({ home: f.home, cliScriptPath: cliFile, daemonScriptPath: daemonFile });
    const originalLock = workspaceHooks.withWorkspaceSetupLock;
    vi.spyOn(workspaceHooks, "withWorkspaceSetupLock").mockImplementation(async (paths, operation) => originalLock(paths, async () => {
      await profile(f.home, "work");
      return operation();
    }));
    await expect(workspaceHooksFromCli(["add", "--home", f.home, "--workspace-root", f.project, "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome, "--claude-home", f.claudeHome, "--replace-user-hooks"])).rejects.toThrow("Profile changed since preview");
    expect(existsSync(path.join(f.home, "config/workspace-hooks.json"))).toBe(false);
    expect(existsSync(path.join(f.project, ".codex/hooks.json"))).toBe(false);
  });

  it("rejects adoption when a still-running legacy writer changes the preview source", async () => {
    const f = fixture(); await profile(f.home, "work");
    const paths = resolveRuntimePaths(f.home);
    const original = JSON.stringify({ runtime: "codex", continuityCheckpoints: [{ summary: "Preview finding", occurredAt: "2026-01-01T00:00:00Z" }] });
    writeLocalHotMemory(paths.state, original, "codex");
    const plan = workspaceHooks.planWorkspaceHooks({ home: f.home, codexHome: f.codexHome, claudeHome: f.claudeHome, scope: "project", targets: [{ directory: f.project, hosts: ["codex"], profile: "work" }] });
    expect(plan.guards).toHaveLength(1);
    expect(plan.guards[0]!.before).toBe(original);
    const newer = original.replace("Preview finding", "Newer finding");
    writeLocalHotMemory(paths.state, newer, "codex");
    expect(() => workspaceHooks.applyWorkspaceHookPlan(plan)).toThrow("Settings changed since preview");
    expect(existsSync(path.join(paths.config, "workspace-hooks.json"))).toBe(false);
    expect(readFileSync(path.join(paths.state, "local-hot-memory/codex.json"), "utf8")).toBe(newer);
    for (const edit of plan.edits) expect(existsSync(edit.file)).toBe(false);
  });

  it("rejects adoption when a newer flat partition arrives after preview", async () => {
    const f = fixture(); await profile(f.home, "work");
    const paths = resolveRuntimePaths(f.home), workspaceId = `repo:${f.project}`;
    const snapshot = { runtime: "codex", workspaceId, updatedAt: "2026-01-01T00:00:00Z", continuityCheckpoints: [{ workspaceId, summary: "Preview finding", occurredAt: "2026-01-01T00:00:00Z" }] };
    writeLocalHotMemory(paths.state, JSON.stringify(snapshot), "codex");
    const plan = workspaceHooks.planWorkspaceHooks({ home: f.home, codexHome: f.codexHome, claudeHome: f.claudeHome, scope: "project", targets: [{ directory: f.project, hosts: ["codex"], profile: "work" }] });
    expect(plan.sourceSnapshots).toHaveLength(1);
    const newer = JSON.stringify({ ...snapshot, updatedAt: "2026-01-02T00:00:00Z" });
    const scope = workspaceHotScope("codex", workspaceId)!;
    writeLocalHotMemory(paths.state, newer, scope);
    expect(() => workspaceHooks.applyWorkspaceHookPlan(plan)).toThrow("Local memory changed since preview");
    for (const edit of plan.edits) expect(existsSync(edit.file)).toBe(false);
    expect(readLocalHotMemory(paths.state, scope).content).toBe(newer);
  });

  it("rejects an initially empty adoption preview when the first legacy checkpoint arrives", async () => {
    const f = fixture(); await profile(f.home, "work");
    mkdirSync(path.join(f.project, ".git"));
    writeFileSync(path.join(f.project, ".git/HEAD"), "ref: refs/heads/main\n");
    const subdirectory = path.join(f.project, "src"); mkdirSync(subdirectory);
    const paths = resolveRuntimePaths(f.home);
    const plan = workspaceHooks.planWorkspaceHooks({ home: f.home, codexHome: f.codexHome, claudeHome: f.claudeHome, scope: "project", targets: [{ directory: f.project, hosts: ["codex"], profile: "work" }] });
    expect(plan.guards).toEqual([]); expect(plan.sourceSnapshots).toHaveLength(1);
    const arriving = JSON.stringify({ runtime: "codex", workspaceId: `repo:${subdirectory}`, continuityCheckpoints: [{ workspaceId: `repo:${subdirectory}`, summary: "First arriving finding", occurredAt: new Date().toISOString() }] });
    writeLocalHotMemory(paths.state, arriving, "codex");
    expect(() => workspaceHooks.applyWorkspaceHookPlan(plan)).toThrow("Local memory changed since preview");
    for (const edit of plan.edits) expect(existsSync(edit.file)).toBe(false);
    expect(readLocalHotMemory(paths.state, "codex").content).toBe(arriving);
  });

  it("uses the new local scope after replacement without resurrecting its flat archive", async () => {
    const f = fixture(), identity = await profile(f.home, "work");
    const state = resolveRuntimePaths(f.home).state;
    writeLocalHotMemory(state, "obsolete flat checkpoint", "codex");
    expect(JSON.stringify(readLocalHotMemory(state, "all", identity))).toContain("obsolete flat checkpoint");
    writeLocalHotMemory(state, "current checkpoint", "codex", identity);
    expect(JSON.stringify(readLocalHotMemory(state, "all", identity))).toContain("current checkpoint");
    expect(JSON.stringify(readLocalHotMemory(state, "all", identity))).not.toContain("obsolete");
    writeLocalHotMemory(state, "", "codex", identity);
    expect(JSON.stringify(readLocalHotMemory(state, "all", identity))).not.toContain("obsolete");
    expect(readFileSync(path.join(state, "local-hot-memory/codex.json"), "utf8")).toBe("obsolete flat checkpoint");
  });

  it("retains daemon diagnostics when a requested or environment workspace is missing", async () => {
    const f = fixture(); await profile(f.home, "work");
    f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome, "--no-start");
    const missing = path.join(f.root, "deleted-project");
    for (const args of [["--workspace-root", missing], []]) {
      const result = spawnSync(process.execPath, [cliFile, "doctor", "--home", f.home, "--profile", "work", "--json", ...args], { env: { ...f.env, CLAUDE_PROJECT_DIR: missing }, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.checks.length).toBeGreaterThan(1);
      expect(report.workspaceHooks.workspaceError).toContain(missing);
      expect(report.checks.find((check: { id: string }) => check.id === "workspace_hooks").ok).toBe(false);
    }
    expect(JSON.parse(f.cli("workspace", "check", "--workspace-root", missing, "--json")).workspaceError).toContain(missing);
  });

  it("only guides a bare terminal quickstart, preserving argument-based legacy setup", () => {
    expect(shouldGuideQuickstart([], true)).toBe(true);
    expect(shouldGuideQuickstart([], false)).toBe(false);
    expect(shouldGuideQuickstart(["--api-base", "https://example.invalid", "--profile", "work"], true)).toBe(false);
    expect(shouldGuideQuickstart(["--profile=work"], true)).toBe(false);
  });

  it("defaults guided setup to excerpts and keeps each existing host's choice on Enter", async () => {
    const f = fixture(); await profile(f.home, "work");
    const flags = {
      home: f.home, "codex-home": f.codexHome, "claude-home": f.claudeHome,
      "workspace-root": f.project, profile: "work", "dry-run": true, json: true,
    };
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const question = vi.spyOn(Interface.prototype, "question");
    const preview = async (answer: string, choice = "1") => {
      question.mockImplementation(async prompt => {
	if (prompt.startsWith("Choose 1")) return choice;
	if (prompt.startsWith("Host (")) return "both";
	if (prompt.startsWith("Include source excerpts?")) return answer;
	return "";
      });
      const result = await scopedQuickstartFromCli(flags, { cliScriptPath: cliFile, daemonScriptPath: daemonFile }, true);
      return Object.fromEntries(JSON.parse(result).bindings.map((b: workspaceHooks.WorkspaceHookBinding) => [b.host, b.sourceExcerpts]));
    };
    expect(await preview("")).toEqual({ codex: true, "claude-code": true });
    expect(await preview("no")).toEqual({ codex: false, "claude-code": false });
    f.cli("quickstart", "--scope", "project", "--adapter", "codex", "--profile", "work", "--source-excerpts", "off", "--no-start");
    expect(await preview("")).toEqual({ codex: false, "claude-code": true });
    expect(await preview("yes")).toEqual({ codex: true, "claude-code": true });
    const mixed = { codex: false, "claude-code": true };
    expect(await preview("", "2")).toEqual(mixed);
    const setup = (scope:string, adapter:string, ...args:string[]) =>
      f.cli("quickstart", "--scope", scope, "--adapter", adapter, "--profile", "work", "--no-start", ...args);
    setup("all", "both");
    expect(await preview("")).toEqual(mixed);
    setup("manual", "both");
    setup("project", "claude-code");
    expect(await preview("")).toEqual(mixed);
    setup("all", "both", "--source-excerpts", "on");
    expect(await preview("")).toEqual({ codex:true, "claude-code":true });
  });

  it("omits disabled tool hooks and removes prior disabled registrations without touching custom hooks", async () => {
    const f = fixture(); await profile(f.home, "work");
    const args = ["workspace", "add", "--workspace-root", f.project, "--adapter", "both", "--profile", "work", "--codex-home", f.codexHome, "--claude-home", f.claudeHome];
    f.cli("quickstart", "--scope", "project", "--adapter", "both", "--profile", "work", "--codex-home", f.codexHome, "--claude-home", f.claudeHome, "--no-start", "--source-excerpts", "off");
    f.cli(...args); // Reapplying the default must preserve both opt-outs.
    for (const host of ["codex", "claude-code"] as const) {
      const file = f.hooks(host).file, data = JSON.parse(readFileSync(file, "utf8"));
      expect(data.hooks.PostToolUse).toBeUndefined(); expect(data.hooks.PostToolUseFailure).toBeUndefined();
      const old = structuredClone(data.hooks.SessionStart[0]);
      old.hooks[0].command = old.hooks[0].command.replace(" SessionStart ", " PostToolUse ");
      data.hooks.PostToolUse = [old, { hooks: [{ type: "command", command: "echo custom" }] }];
      writeFileSync(file, JSON.stringify(data));
    }
    await refreshWorkspaceHooks(f.home);
    for (const host of ["codex", "claude-code"] as const) expect(JSON.parse(readFileSync(f.hooks(host).file, "utf8")).hooks.PostToolUse).toEqual([{ hooks: [{ type: "command", command: "echo custom" }] }]);
    f.cli(...args, "--source-excerpts", "on");
    for (const host of ["codex", "claude-code"] as const) expect(JSON.parse(readFileSync(f.hooks(host).file, "utf8")).hooks.PostToolUse).toHaveLength(2);
    f.cli(...args, "--source-excerpts", "off");
    for (const host of ["codex", "claude-code"] as const) expect(JSON.parse(readFileSync(f.hooks(host).file, "utf8")).hooks.PostToolUse).toEqual([{ hooks: [{ type: "command", command: "echo custom" }] }]);
  });

  it("refreshes hooks through runtime-home aliases without duplicating registered work", async () => {
    const f = fixture(); await profile(f.home, "work");
    f.cli("quickstart", "--scope", "project", "--adapter", "both", "--profile", "work", "--codex-home", f.codexHome, "--claude-home", f.claudeHome, "--no-start");
    const alias = path.join(f.root, "runtime alias's link"); symlinkSync(f.home, alias);
    for (const host of ["codex", "claude-code"] as const) {
      const file = f.hooks(host).file;
      // Simulate older commands generated under a different spelling of home.
      const data = JSON.parse(readFileSync(file, "utf8"));
      for (const groups of Object.values(data.hooks) as Array<Array<{ hooks: Array<{command:string}> }>>) {
	for (const group of groups) for (const handler of group.hooks) {
	  handler.command = handler.command.split(shellQuote(f.home)).join(shellQuote(alias))
	    .split(shellQuote(path.join(f.home, "bin/crosshead"))).join(shellQuote(path.join(alias, "bin/crosshead")));
	}
      }
      writeFileSync(file, JSON.stringify(data));
    }
    await refreshWorkspaceHooks(f.home);
    await refreshWorkspaceHooks(alias);
    for (const host of ["codex", "claude-code"] as const) {
      expect(JSON.parse(readFileSync(f.hooks(host).file, "utf8")).hooks.SessionStart).toHaveLength(1);
      expect(f.hooks(host).configured).toBe(true);
      expect(inspectWorkspaceHooks(alias, f.project).bindings.find(binding => binding.host === host)!.configured).toBe(true);
    }
  });

  it("resolves each distinct legacy workspace once per prompt and does not cache across prompts", () => {
    const f = fixture(), alias = `repo:${path.join(f.root, "alias")}`, unrelated = `repo:${path.join(f.root, "elsewhere")}`;
    const resolve = vi.spyOn(workspaceIdentity, "workspaceProjectRoot").mockImplementation(root => root === alias.slice(5) ? f.project : "/other");
    const snapshot = { scopes: [{ scope: "codex", content: JSON.stringify({ runtime: "codex", workspaceId: alias, continuityCheckpoints: Array.from({ length: 100 }, (_, i) => ({ workspaceId: i % 2 ? alias : unrelated, summary: String(i) })) }) }] };
    const selected = filterHotMemorySnapshotForWorkspace(snapshot, `repo:${f.project}`, true);
    expect(JSON.parse((selected!.scopes as Array<{content:string}>)[0]!.content).continuityCheckpoints).toHaveLength(50);
    expect(resolve).toHaveBeenCalledTimes(2);
    filterHotMemorySnapshotForWorkspace(snapshot, `repo:${f.project}`, true);
    expect(resolve).toHaveBeenCalledTimes(4);
  });

  it("acquires and releases the setup lock without any external executable on PATH", () => {
    const f = fixture();
    const code = `const {withWorkspaceSetupLock}=require(${JSON.stringify(path.join(repo, "dist/runtime/workspace-hooks.js"))});const {resolveRuntimePaths}=require(${JSON.stringify(path.join(repo, "dist/runtime/runtime-persistence.js"))});withWorkspaceSetupLock(resolveRuntimePaths(process.argv[1]),async()=>console.log('locked without flock'));`;
    const result = spawnSync(process.execPath, ["-e", code, f.home], { env: { PATH: "" }, encoding: "utf8", timeout: 5000 });
    expect(result.status, result.stderr).toBe(0); expect(result.stdout).toContain("locked without flock");
  });

  it("uses one status ladder for unobserved all-project bindings", async () => {
    const f = fixture(); await profile(f.home, "work");
    f.cli("quickstart", "--scope", "all", "--adapter", "codex", "--profile", "work", "--codex-home", f.codexHome, "--no-start");
    const inspection = inspectWorkspaceHooks(f.home);
    expect(workspaceBindingStatus(inspection.bindings[0]!, null)).toBe("configured; check from a project");
  });
});

it("releases the setup lock after its owning process is killed", async () => {
  const f = fixture();
  const moduleFile = JSON.stringify(path.join(repo, "dist/runtime/workspace-hooks.js"));
  const pathsFile = JSON.stringify(path.join(repo, "dist/runtime/runtime-persistence.js"));
  const code = `
    const { withWorkspaceSetupLock } = require(${moduleFile});
    const { resolveRuntimePaths } = require(${pathsFile});
    withWorkspaceSetupLock(resolveRuntimePaths(process.argv[1]), async () => {
      console.log("locked");
      await new Promise(() => {});
    });
  `;
  const child = spawn(process.execPath, ["-e", code, f.home], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(new Error("lock startup timed out")), 4000); child.stdout.on("data", data => { if (String(data).includes("locked")) { clearTimeout(timer); resolve(); } }); child.once("exit", code => { clearTimeout(timer); reject(new Error(`lock owner exited ${code}`)); }); });
    const exited = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGKILL"); await exited;
    const retry = spawnSync(process.execPath, ["-e", `const {withWorkspaceSetupLock}=require(${JSON.stringify(path.join(repo,"dist/runtime/workspace-hooks.js"))});const {resolveRuntimePaths}=require(${JSON.stringify(path.join(repo,"dist/runtime/runtime-persistence.js"))});withWorkspaceSetupLock(resolveRuntimePaths(process.argv[1]),async()=>console.log('recovered'));`, f.home], { encoding: "utf8", timeout: 5000 });
    expect(retry.status, retry.stderr).toBe(0); expect(retry.stdout).toContain("recovered");
  } finally { if (child.exitCode === null && child.signalCode === null) { const exit = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGKILL"); await exit; } }
}, 12000);
