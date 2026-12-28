import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Runs the built client: real releases, daemon and hooks in a temporary home. Only the network and the clock are faked.
// TODO: Not covered yet:
// - A real older release. Both releases here share one build, so an incompatible change to saved state would pass.
// - The daemon's own timer starting an update in real time.
// - Going back when an adapter cannot be installed in either release (only mocked in runtime-auto-update.test.ts).
// - A failed update after the user turned a host plugin off, or while an operator starts the organizational worker.
// - A stale "running" daemon record after a reboot, and CROSSHEAD_HOOK_AUTOSTART=0 during a restart.
// - OMP giving up after 10 seconds, and older OMP extensions counting as activity.
const repo = path.resolve(__dirname, "../..");
const current = `0.8.1-${"a".repeat(12)}`;
const next = `0.8.2-${"b".repeat(12)}`;
let root: string, home: string, project: string, env: NodeJS.ProcessEnv;
const unpack = (directory: string, version: string) => {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	cpSync(path.join(repo, "dist"), path.join(directory, "dist"), { recursive: true });
	writeFileSync(path.join(directory, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")), version }));
	symlinkSync(path.join(repo, "node_modules"), path.join(directory, "node_modules"));
};
const cli = (...args: string[]) => execFileSync(path.join(home, "bin", "crosshead"), args, { env, cwd: project, encoding: "utf8" });
const launcher = () => readFileSync(path.join(home, "bin", "crosshead"), "utf8");
const daemon = () => JSON.parse(readFileSync(path.join(home, "state", "daemon.json"), "utf8"));
const command = (pid: number) => execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" });
const hook = (event: string, sessionId: string, payload: object) => new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
	const child = spawn(path.join(home, "bin", "crosshead-claude-code-hook"), [event], { env, cwd: project });
	let stdout = "", stderr = "";
	child.stdout.on("data", chunk => { stdout += chunk; });
	child.stderr.on("data", chunk => { stderr += chunk; });
	child.on("close", code => resolve({ code, stdout, stderr }));
	child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: sessionId, cwd: project, ...payload }));
});

beforeEach(() => {
	root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "crosshead-background-update-")));
	home = path.join(root, ".crosshead");
	project = path.join(root, "project");
	mkdirSync(project);
	mkdirSync(home, { mode: 0o700 });
	const claude = path.join(root, "claude"); // Setup looks for the host; nothing here runs it.
	writeFileSync(claude, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, CROSSHEAD_HOME: home, CLAUDE_CONFIG_DIR: path.join(root, ".claude") };
	unpack(path.join(home, "lib", "runtime", current), "0.8.1");
	execFileSync(process.execPath, [path.join(home, "lib", "runtime", current, "dist", "runtime", "cli.js"), "quickstart", "--home", home,
		"--adapter", "claude-code", "--api-base", "http://127.0.0.1:0", "--profile", "local", "--workspace-root", project, "--claude-bin", claude], { env, cwd: project });
});
afterEach(() => {
	try { cli("stop"); } catch { /* Not started. */ }
	rmSync(root, { recursive: true, force: true });
});

it("switches releases under an open turn, and undoes a switch whose daemon does not start", async () => {
	const { maintainRuntimeWhenIdle } = await import("../../src/runtime/runtime-auto-update");
	const { adoptUnpackedRuntimeRelease, applyStagedRuntimeRelease, stageDownloadedRuntimeRelease, stagedRuntimeReleaseExists } = await import("../../src/runtime/local-runtime");
	const marker = path.join(home, "state", "release-switch.json");
	const staged = path.join(home, "lib", "runtime", ".staged");
	const phase = () => { try { return JSON.parse(readFileSync(marker, "utf8")).phase; } catch { return null; } };
	let hookRunning = true, broken = true, ahead = 61_000;
	const deps = {
		inspect: async () => ({ installed: current, available: next, sha256: "b".repeat(64) }),
		verify: async () => {},
		download: vi.fn(async () => {
			const release = path.join(home, "lib", "runtime", ".downloaded", next);
			unpack(release, "0.8.2");
			if (broken) writeFileSync(path.join(release, "dist", "runtime", "daemon.js"), "process.exit(1);");
		}),
		stage: stageDownloadedRuntimeRelease,
		staged: stagedRuntimeReleaseExists,
		update: applyStagedRuntimeRelease,
		restore: adoptUnpackedRuntimeRelease,
		alive: (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } },
		// At first, a hook got in just before the marker that holds new ones back.
		hooksRunning: () => hookRunning && existsSync(marker),
		now: () => Date.now() + ahead,
	};
	// Like the daemon, try again while the prompt's own writes are still queued.
	const update = async () => {
		for (let attempt = 0; attempt < 50; attempt += 1) {
			const result = await maintainRuntimeWhenIdle(home, deps);
			if (result) return result;
			await new Promise(resolve => setTimeout(resolve, 200));
		}
		return "";
	};
	const before = daemon();
	expect(command(before.pid)).toContain(current);
	expect((await hook("UserPromptSubmit", "open", { prompt: "How many items does a batch hold?" })).code).toBe(0);

	expect(await update()).toContain("called off");
	expect(daemon().pid).toBe(before.pid);
	expect(launcher()).toContain(current);
	expect(existsSync(path.join(staged, next))).toBe(true);

	// The new daemon exits at once. Everything goes back, except what the user changed meanwhile.
	hookRunning = false;
	const settings = [path.join(project, ".claude", "settings.json"), path.join(project, ".claude", "settings.local.json"), path.join(root, ".claude", "settings.json")].filter(existsSync);
	expect(settings.length).toBeGreaterThan(0);
	const edit = setInterval(() => {
		if (phase() !== "restarting") return;
		clearInterval(edit);
		for (const file of settings) writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), userEdit: true }));
	}, 1);
	try { expect(await update()).toContain("automatic update failed"); }
	finally { clearInterval(edit); }
	for (const file of settings) expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ userEdit: true, hooks: expect.anything() });
	expect(launcher()).toContain(current);
	expect(JSON.parse(readFileSync(path.join(home, "state", "installed-release.json"), "utf8")).releaseId).toBe(current);
	expect(command(daemon().pid)).toContain(current);
	expect([existsSync(marker), existsSync(staged)]).toEqual([false, false]);

	broken = false;
	ahead += 31 * 60_000;
	const during: ReturnType<typeof hook>[] = [];
	const watch = setInterval(() => {
		if (during.length < 3 && phase()) during.push(hook("UserPromptSubmit", `during-${during.length}`, { prompt: "What is next?" }));
	}, 2);
	try { expect(await update()).toContain("automatically updated to 0.8.2"); }
	finally { clearInterval(watch); }
	expect(during.length).toBeGreaterThan(0);
	for (const result of await Promise.all(during)) {
		expect(result).toMatchObject({ code: 0, stderr: "" });
		expect(result.stdout).toContain("Crosshead attached");
	}
	expect(deps.download).toHaveBeenCalledTimes(2);
	expect(daemon().port).toBe(before.port);
	expect(command(daemon().pid)).toContain(next);
	expect([existsSync(marker), existsSync(staged)]).toEqual([false, false]);

	const transcript = path.join(root, "transcript.jsonl");
	writeFileSync(transcript, "");
	expect((await hook("Stop", "open", { last_assistant_message: "A batch holds exactly 37 items.", transcript_path: transcript, stop_hook_active: false })).code).toBe(0);
	await vi.waitFor(() => expect(cli("memory", "hot", "--profile", "local", "--json")).toContain("37 items"), { timeout: 5_000, interval: 250 });
}, 90_000);

it.each([
	["finishes an interrupted install", false, false],
	["finishes an install interrupted after the daemon was stopped", false, true],
	["goes back to the previous release when an interrupted install cannot be finished", true, false],
	["replaces the new release's daemon when it goes back", "adapter", true],
])("%s", async (_label, broken, stopped) => {
	const { maintainRuntimeWhenIdle } = await import("../../src/runtime/runtime-auto-update");
	const { adoptUnpackedRuntimeRelease, applyStagedRuntimeRelease, stageDownloadedRuntimeRelease, stagedRuntimeReleaseExists, startDetachedRuntimeDaemon } = await import("../../src/runtime/local-runtime");
	// Killed right after the core was installed: launchers and record name the new
	// release, while the adapters and the running daemon are still the old one.
	const before = daemon();
	const release = path.join(home, "lib", "runtime", next);
	unpack(release, "0.8.2");
	if (broken === true) writeFileSync(path.join(release, "dist", "runtime", "daemon.js"), "process.exit(1);");
	if (broken === "adapter") writeFileSync(path.join(release, "dist", "runtime", "claude-code-adapter.js"), 'exports.installClaudeCodeAdapter = async () => { throw new Error("adapter"); };');
	for (const file of ["bin/crosshead", "bin/xhd", "bin/onlybotsctl", "bin/crossheadd", "bin/onlybotsd", "state/installed-release.json"].map(name => path.join(home, name))) {
		writeFileSync(file, readFileSync(file, "utf8").replaceAll(current, next));
	}
	writeFileSync(path.join(home, "state", "release-update.json"), JSON.stringify({ checkedAtMs: Date.now(), installed: current, available: next, sha256: "b".repeat(64), daemon: { running: true, port: before.port }, status: "switching" }));
	expect(command(before.pid)).toContain(current);
	if (stopped) cli("stop");
	// A hook that ran after the interruption already started the new daemon.
	if (broken === "adapter") {
		await startDetachedRuntimeDaemon({ home, port: before.port, daemonScriptPath: path.join(release, "dist", "runtime", "daemon.js") });
		expect(command(daemon().pid)).toContain(next);
	}
	const unused = async () => { throw new Error("The network is not needed"); };
	const result = await maintainRuntimeWhenIdle(home, {
		inspect: unused, verify: unused, download: unused, stage: stageDownloadedRuntimeRelease, staged: stagedRuntimeReleaseExists,
		update: applyStagedRuntimeRelease, restore: adoptUnpackedRuntimeRelease, alive: () => true, hooksRunning: () => false, now: () => Date.now() + 61_000,
	});
	const expected = broken ? current : next;
	expect(result).toContain(broken ? "automatic update failed" : "automatically updated to 0.8.2");
	expect(launcher()).toContain(expected);
	expect(JSON.parse(readFileSync(path.join(home, "state", "installed-release.json"), "utf8")).releaseId).toBe(expected);
	// The daemon is back already, without a hook to start it.
	expect(command(daemon().pid)).toContain(expected);
	expect(daemon().port).toBe(before.port);
	expect(await hook("UserPromptSubmit", "after", { prompt: "Is anything saved?" })).toMatchObject({ code: 0, stderr: "" });
}, 60_000);

it("brings the daemon back when a settings folder is read-only", async () => {
	const { adoptUnpackedRuntimeRelease } = await import("../../src/runtime/local-runtime");
	cli("quickstart", "--scope", "project", "--adapter", "claude-code", "--api-base", "http://127.0.0.1:0", "--profile", "local", "--workspace-root", project);
	const release = path.join(home, "lib", "runtime", next);
	unpack(release, "0.8.2");
	writeFileSync(path.join(release, "dist", "runtime", "daemon.js"), "process.exit(1);");
	const settings = path.join(project, ".claude");
	chmodSync(settings, 0o555);
	try { await expect(adoptUnpackedRuntimeRelease(home, next)).rejects.toThrow(/^Detached daemon exited before becoming ready$/); }
	finally { chmodSync(settings, 0o755); }
	expect(launcher()).toContain(current);
	expect(command(daemon().pid)).toContain(current);
}, 60_000);

it.each([["another part is installed", null], ["a hook refresh fails", "fails"], ["a hook refresh succeeds without touching them", "succeeds"]])("keeps settings edited while %s", async (_label, refreshing) => {
	const { adoptUnpackedRuntimeRelease } = await import("../../src/runtime/local-runtime");
	if (refreshing) cli("quickstart", "--scope", "project", "--adapter", "claude-code", "--api-base", "http://127.0.0.1:0", "--profile", "local", "--workspace-root", project);
	const release = path.join(home, "lib", "runtime", next);
	unpack(release, "0.8.2");
	const settings = [path.join(project, ".claude", "settings.json"), path.join(project, ".claude", "settings.local.json"), path.join(root, ".claude", "settings.json")].filter(existsSync);
	const edit = settings.map(file => `fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ ...JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8")), userEdit: true }));`).join("");
	// Either the adapter then builds on that edit and the daemon fails to start,
	// or the refresh itself gives up because the settings changed under it.
	const [module, name] = refreshing ? ["workspace-hooks.js", "refreshWorkspaceHooks"] : ["local-runtime.js", "installRuntimeCore"];
	const failure = refreshing === "fails" ? 'throw new Error("Settings changed");' : "";
	const file = path.join(release, "dist", "runtime", module);
	writeFileSync(file, `${readFileSync(file, "utf8")}
const original = exports.${name};
Object.defineProperty(exports, "${name}", { value: async options => { ${failure ? "" : "const result = await original(options);"} const fs = require("fs"); ${edit} ${failure || "return result;"} } });
`);
	writeFileSync(path.join(release, "dist", "runtime", "daemon.js"), "process.exit(1);");
	await expect(adoptUnpackedRuntimeRelease(home, next)).rejects.toThrow(refreshing === "fails" ? "Settings changed" : "daemon");
	expect(settings.length).toBeGreaterThan(0);
	for (const file of settings) expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ userEdit: true });
	expect(launcher()).toContain(current);
	expect(command(daemon().pid)).toContain(current);
}, 60_000);
