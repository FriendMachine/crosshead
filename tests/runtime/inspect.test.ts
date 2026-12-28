import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { formatInspection, inspectFromCli, inspectProject, type Inspection } from "../../src/runtime/cli/inspect";
import { applyContinuityGovernorPatch } from "../../src/runtime/continuity-governor";
import { buildDefaultContinuityPolicy } from "../../src/runtime/continuity-policy";
import { continuityGovernorFile, ensureRuntimeHomeLayout, loadProfile, saveProfile, saveSecret } from "../../src/runtime/runtime-persistence";
import { applyWorkspaceHookPlan, planWorkspaceHooks, planWorkspaceProfileOverride } from "../../src/runtime/workspace-hooks";
import { decisionControl } from "../../src/runtime/decisions";
import { captureScope } from "../../src/runtime/dream-capture";
import { stopHotSyncManagers } from "../../src/runtime/hot-sync-manager";
import { writeLocalHotMemory } from "../../src/runtime/local-hot-memory";
import { workspaceHotScope } from "../../src/runtime/workspace-hot-memory";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const setup = (memoryMode: "auto" | "off" = "auto", codexProfile = "demo") => {
	for (const name of ["CROSSHEAD_PROFILE", "ONLYBOTS_PROFILE", "CROSSHEAD_HOME", "ONLYBOTS_HOME", "ONLYBOTS_RUNTIME_HOME"]) vi.stubEnv(name, undefined);
	vi.stubGlobal("fetch", vi.fn(() => { throw new Error("inspect must not use the network"); }));
	const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "xhd-inspect-"))); roots.push(root);
	const home = path.join(root, "home"), project = path.join(root, "project"), other = path.join(root, "other");
	for (const dir of [home, project, other, path.join(root, "claude"), path.join(root, "codex")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
	const paths = ensureRuntimeHomeLayout(home), keys: Record<string, string> = {};
	for (const name of ["demo", "work"]) {
		const key = generateSecretKey();
		keys[name] = nip19.nsecEncode(key);
		saveProfile(paths, { name, apiBase: "http://127.0.0.1:0", npub: nip19.npubEncode(getPublicKey(key)), memoryMode, workspaceScope: "repo", features: { feedback: false, relay: false, coldSync: false, autoWarmPromotion: false, contextReflection: false },
			secureStoreMode: "file", createdAt: at(99), updatedAt: at(99) } as never);
		saveSecret(paths, name, { nsec: keys[name], session: null } as never);
	}
	applyWorkspaceHookPlan(planWorkspaceHooks({ home, claudeHome: path.join(root, "claude"), codexHome: path.join(root, "codex"), scope: "project",
		targets: codexProfile === "demo" ? [{ hosts: ["claude-code", "codex"], directory: project, profile: "demo", sourceExcerpts: true }]
			: [{ hosts: ["claude-code"], directory: project, profile: "demo", sourceExcerpts: true }, { hosts: ["codex"], directory: project, profile: codexProfile, sourceExcerpts: true }] } as never));
	const workspaceId = `repo:${project}`;
	const state = (runtime: string, entries: Array<Record<string, unknown>>) => ({ runtime, workspaceId, updatedAt: new Date().toISOString(), continuityCheckpoints: entries.map(entry => ({ runtime, workspaceId, ...entry })) });
	const save = (runtime: string, entries: Array<Record<string, unknown>>, profile = "demo") =>
		writeLocalHotMemory(paths.state, JSON.stringify(state(runtime, entries)), workspaceHotScope(runtime, workspaceId)!, loadProfile(paths, profile)!);
	const decide = async (root: string, choice: string) => {
		const profile = loadProfile(paths, "demo")!;
		decisionControl({ stateDir: paths.state, origin: profile.apiBase, npub: profile.npub, nsec: keys.demo!, profileName: "demo" }, `repo:${root}`,
			{ choice, because: "The vendor dropped events", rejected: "webhook", scope: ["retry"], origin: "user", approve: true });
		await stopHotSyncManagers(paths.state); // inspect runs in its own process, with nothing cached
	};
	return { paths, home, project, other, workspaceId, state, save, decide };
};
// Names, modes, times and contents: a directory made, touched or re-permissioned also counts as a change.
const tree = (dir: string): string[] => [".", ...readdirSync(dir, { recursive: true }) as string[]].map(name => {
	const file = path.join(dir, name), stat = lstatSync(file);
	return [name, stat.mode, stat.mtimeMs, stat.ctimeMs, stat.isFile() ? readFileSync(file, "utf8") : ""].join("|");
}).sort();
const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("crosshead inspect", () => {
	it("shows sessions from both tools, newest first, and what the next session gets, without writing or connecting", async () => {
		const { home, project, save } = setup();
		save("claude-code", [
			{ sessionId: "a", turnId: "1", goal: "Fix the retry bug", summary: "First pass.", occurredAt: at(90) },
			{ sessionId: "a", turnId: "2", goal: "Now add a test", summary: "**Added** a timeout test.", occurredAt: at(60) },
		]);
		save("codex", [{ sessionId: "b", turnId: "3", goal: "Review the queue", summary: "Turn in progress: no final response.\nThe agent's notes so far:\nThe queue drops retries.", occurredAt: at(5) }]);
		const before = tree(home);
		const view = await inspectProject(["--home", home, "--workspace-root", project, "--prompt", "review the queue"]);
		expect(view.sessions.map(s => [s.host, s.status, s.request])).toEqual([["codex", "unfinished", "Review the queue"], ["claude-code", "finished", "Now add a test"]]);
		expect(view.nextSession).toContain("Review the queue");
		const text = await inspectFromCli(["--home", home, "--workspace-root", project]);
		expect(text).toContain("5m ago · Codex · unfinished");
		expect(text).toContain("→ Added a timeout test.");
		expect(text).toContain("→ The queue drops retries.");
		expect(text).toContain("this computer only");
		expect(tree(home)).toEqual(before);
		expect(fetch).not.toHaveBeenCalled();
	});
	it.each(["claude-code", "codex"])("changes nothing on disk for %s, even with a missing folder and a decision saved in another project", async host => {
		const { paths, home, project, other, decide } = setup();
		await decide(other, "Keep polling");
		rmSync(paths.cache, { recursive: true, force: true });
		const before = tree(home);
		const view = await inspectProject(["--home", home, "--workspace-root", project, "--host", host]);
		expect(view.decisions).toEqual([]);
		expect(tree(home)).toEqual(before);
	});
	it("shows decisions the next session gets, and stops promising them while memory is paused", async () => {
		const { paths, home, project, decide } = setup();
		await decide(project, "Keep polling");
		const args = ["--home", home, "--workspace-root", project, "--prompt", "fix the retry"];
		expect((await inspectProject(args)).nextSession).toContain("Keep polling");
		const { state } = applyContinuityGovernorPatch(buildDefaultContinuityPolicy(), [], { patchType: "pause", actor: "operator:test", pause: { message: "Check drift" } });
		writeFileSync(continuityGovernorFile(paths), JSON.stringify(state.patchHistory));
		const view = await inspectProject(args);
		expect(view.decisions.map(d => d.choice)).toEqual(["Keep polling"]);
		expect(view.paused).toBe(true);
		expect(view.nextSession).not.toContain("Keep polling");
	});
	it("uses the profile a session opened in this folder would use", async () => {
		const { paths, home, project, save } = setup();
		execFileSync("git", ["init", "-q", project]);
		const client = path.join(project, "client");
		mkdirSync(client);
		applyWorkspaceHookPlan(planWorkspaceProfileOverride(paths, client, "work"));
		save("claude-code", [{ sessionId: "a", turnId: "1", goal: "PERSONAL", summary: "Personal finding.", occurredAt: at(3) }]);
		const args = ["--home", home, "--workspace-root"];
		expect((await inspectProject([...args, project])).profile).toBe("demo");
		const view = await inspectProject([...args, client]);
		expect(view.profile).toBe("work");
		expect(JSON.stringify(view)).not.toContain("PERSONAL");
	});
	it("finds the tool that uses the requested profile", async () => {
		const { home, project } = setup("auto", "work");
		const args = ["--home", home, "--workspace-root", project, "--profile"];
		expect((await inspectProject([...args, "work"])).host).toBe("codex");
		expect((await inspectProject([...args, "demo"])).host).toBe("claude-code");
	});
	it("includes a write still queued after a crash, but not one from an earlier identity", async () => {
		const { paths, home, project, workspaceId, state, save } = setup();
		save("codex", [{ sessionId: "a", turnId: "1", goal: "Stored", summary: "Done.", occurredAt: at(9) }]);
		const queue = (identityScope: string, goal: string) => writeFileSync(path.join(paths.state, "queue.json"), JSON.stringify({ items: [{ kind: "hot_write", profileName: "demo", workspaceId, identityScope,
			payload: { scope: "codex", hotState: { ...state("codex", [{ sessionId: "q", turnId: "2", goal, summary: "Turn in progress: x", occurredAt: at(1) }]), updatedAt: new Date(Date.now() + 1000).toISOString() } } }] }));
		queue(captureScope(loadProfile(paths, "demo") as never, workspaceId), "Queued");
		expect((await inspectProject(["--home", home, "--workspace-root", project])).sessions.map(s => s.request)).toContain("Queued");
		queue("someone-else", "Foreign");
		expect((await inspectProject(["--home", home, "--workspace-root", project])).sessions.map(s => s.request)).toEqual(["Stored"]);
	});
	it("explains an empty project, a folder that is not connected, and memory that is off", async () => {
		const empty = setup();
		expect(await inspectFromCli(["--home", empty.home, "--workspace-root", empty.project])).toContain("Nothing saved yet");
		await expect(inspectFromCli(["--home", empty.home, "--workspace-root", empty.other])).rejects.toThrow("isn't connected to Claude Code or Codex");
		const off = setup("off");
		off.save("codex", [{ sessionId: "b", turnId: "3", goal: "Review", summary: "Done.", occurredAt: at(5) }]);
		const text = await inspectFromCli(["--home", off.home, "--workspace-root", off.project]);
		expect(text).toContain("Memory is off for this profile");
		expect(text).toContain("Review");
	});
	it("accepts claude as a short name and rejects unknown options", async () => {
		const { home, project } = setup();
		expect((await inspectProject(["--home", home, "--workspace-root", project, "--host", "claude"])).host).toBe("claude-code");
		await expect(inspectProject(["--home", home, "--host", "vim"])).rejects.toThrow("Use --host");
		await expect(inspectProject(["--home", home, "--promt", "x"])).rejects.toThrow("Unknown option --promt");
	});
	it("never lets saved text control the terminal", () => {
		const evil = "ok\t\u001b[2J\u001b]0;title\u0007\u202e done";
		const view: Inspection = { paused: false, project: evil, profile: "demo", mode: "auto", storage: "synced", host: "codex", prompt: evil,
			sessions: [{ host: evil, at: at(1), request: evil, status: "finished", result: evil }], moreSessions: 0,
			decisions: [{ id: "1", date: at(1), choice: evil, because: evil, rejected: evil, status: "active" }], moreDecisions: 0, nextSession: evil };
		expect(formatInspection(view)).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
	});
});
