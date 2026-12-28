import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "fs";
import path from "path";
import { execFileSync, spawn } from "child_process";
import { loadProfile, writeJsonFile, type RuntimePaths } from "./runtime-persistence";
import { uploadAccountKey } from "./upload-retry";

/** A downloaded release is switched to once no host hook has run for this
 * long. Agents may be mid-turn: turn state is on disk, each hook is its own
 * process, and the next one runs the new release through the stable wrappers.
 * Only a hook that is running during the switch needs protection. */
export const AUTO_UPDATE_QUIET_MS = 60 * 1000;
/** An Antigravity turn without a finish stops matching after this long. */
export const HOST_TURN_MAX_MS = 2 * 60 * 60 * 1000;
export const AUTO_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
export const AUTO_UPDATE_FAILED_RETRY_MS = 30 * 60 * 1000;
const DAEMON_RESPAWN_MS = 30 * 60 * 1000;
const DAEMON_SWITCH_RESPAWN_MS = 60 * 1000;
const DAEMON_POLL_MS = 15 * 1000;
const SWITCH_MAX_MS = 60 * 1000;
/** Hosts stop some hooks after 15 seconds, so leave time for the hook's own work. */
export const HOOK_SWITCH_WAIT_MS = 6_000;

/** Scan identity-scoped state for global and workspace bindings, plus the
 * legacy unscoped files for turns started before upgrading. */
const hookStateFiles = (paths: RuntimePaths): string[] => {
	const files = ["codex-hook.json", "claude-code-hook.json"].map(name => path.join(paths.state, name));
	const scopedRoot = path.join(paths.state, "workspace-hooks");
	// A directory that vanished has no turns. Any other error propagates so the
	// caller defers: an unreadable binding may hold a turn in progress.
	const list = <T>(read: () => T[]): T[] => {
		try { return read(); } catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	};
	const agyRoot = path.join(paths.state, "agy-turns");
	for (const name of list(() => readdirSync(agyRoot))) {
		if (/^[a-f0-9]{64}\.json$/.test(name)) files.push(path.join(agyRoot, name));
	}
	for (const binding of list(() => readdirSync(scopedRoot, { withFileTypes: true }))) {
		if (!binding.isDirectory()) continue;
		for (const name of list(() => readdirSync(path.join(scopedRoot, binding.name)))) {
			// <hash>-startup.json and <hash>-resume.json are receipts, not turn state.
			if (/^[a-f0-9]{64}\.json$/.test(name)) files.push(path.join(scopedRoot, binding.name, name));
		}
	}
	return files;
};

const activityFile = (paths: RuntimePaths): string => path.join(paths.state, "host-activity.json");
const readJson = (file: string): any => JSON.parse(readFileSync(file, "utf8"));

/** Stamped at the start of every host hook invocation. Never throws:
 * a hook must not fail because the idle marker could not be written. */
export const recordHostActivity = (paths: RuntimePaths, now = Date.now()): void => {
	try { writeJsonFile(activityFile(paths), { at: now }); } catch { /* Best effort. */ }
};

/** Milliseconds timestamp of the newest hook activity, or 0 when none is known.
 * Hook state written by releases that predate the marker still counts. */
export const lastHostActivityMs = (paths: RuntimePaths): number => {
	let newest = 0;
	try {
		const at = readJson(activityFile(paths)).at;
		if (Number.isFinite(at)) newest = at;
	} catch { /* Missing or partial marker: fall back to hook state below. */ }
	for (const file of hookStateFiles(paths)) {
		try { newest = Math.max(newest, statSync(file).mtimeMs); } catch { /* Absent. */ }
	}
	return newest;
};

/** True while a Crosshead hook process is still executing for some host. */
export const hostHooksRunning = (excludePid: number, processTable = (): string => {
	if (!process.getuid) throw new Error("Process ownership unavailable");
	// Without -ww, ps cuts lines to the terminal width (79 columns on macOS) and hides hooks.
	return execFileSync("/bin/ps", ["-ww", "-u", String(process.getuid()), "-o", "pid=", "-o", "args="], {
		encoding: "utf8", timeout: 2000, maxBuffer: 4 * 1024 * 1024,
	});
}): boolean => {
	try {
		return processTable().split("\n").some(line => {
			const fields = line.trim().match(/^(\d+)\s+(.+)$/);
			if (!fields || [excludePid, process.pid].includes(Number(fields[1]))) return false;
			return /\/dist\/runtime\/(?:codex|claude-code|native-host|agy)-hook\.js(?:\s|$)|\/dist\/runtime\/cli\.js\s+host-hook\s+(?:codex|claude-code|agy)(?:\s|$)/.test(fields[2]!);
		});
	} catch { return true; } // Unknown liveness must defer, never force an update.
};

export const hostsQuiet = (paths: RuntimePaths, now: number, quietMs = AUTO_UPDATE_QUIET_MS): boolean => {
	try { return now - lastHostActivityMs(paths) >= quietMs; }
	catch { return false; } // Unknown activity must defer, never force an update.
};

const switchFile = (paths: RuntimePaths): string => path.join(paths.state, "release-switch.json");

export type ReleaseSwitchPhase = "installing" | "restarting";

/** Holds new hooks back while a release is installed and the daemon replaced.
 * Hooks record their activity before they look for this marker, and the updater
 * looks for activity after writing it, so one always notices the other. */
export const holdReleaseSwitch = (paths: RuntimePaths, phase: ReleaseSwitchPhase): void =>
	writeJsonFile(switchFile(paths), { pid: process.pid, at: Date.now(), phase });
export const endReleaseSwitch = (paths: RuntimePaths): void => rmSync(switchFile(paths), { force: true });

/** A dead or overdue updater never holds hooks back. */
export const releaseSwitchInProgress = (paths: RuntimePaths, now = Date.now()): ReleaseSwitchPhase | null => {
	try {
		const { pid, at, phase } = readJson(switchFile(paths));
		if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !Number.isFinite(at) || now - at > SWITCH_MAX_MS) return null;
		process.kill(pid, 0);
		return phase === "restarting" ? phase : "installing";
	} catch { return null; }
};

/** The organizational worker is restarted only by its operator, never by an
 * unattended update. */
export const daemonRunsOrganizationalWorker = (paths: RuntimePaths): boolean => {
	try { return Boolean(readJson(path.join(paths.state, "daemon.json")).organizationalWorkerConfigPath); } catch { return false; }
};

/** A durable billing pause may outlast many releases. Only a queue made
 * entirely of such paused writes is idle. Recheck before installing too. */
export const queueBlocksUpdate = (paths: RuntimePaths, now: number): boolean => {
	try {
		const file = path.join(paths.state, "queue.json");
		if (!existsSync(file)) return false;
		const { items, uploadPauses } = readJson(file);
		if (!Array.isArray(items)) return true;
		const paused = new Set<string>();
		for (const item of items) {
			if (!item?.identityScope || !item.profileName || !["cold_batch", "warm_commit"].includes(item.kind)) return true;
			if (paused.has(item.profileName)) continue;
			const profile = loadProfile(paths, item.profileName);
			if (!profile) return true;
			const pause = uploadPauses?.[uploadAccountKey(profile)];
			if (!["funding", "policy"].includes(pause?.reason) || !Number.isFinite(pause.until) || pause.until <= now) return true;
			paused.add(item.profileName);
		}
		return false;
	} catch { return true; } // Unreadable queue or profile: defer the update and let the host start.
};

/** An unreadable record only means that nothing is known about earlier checks. */
export const readReleaseUpdateState = (paths: RuntimePaths): any => {
	const file = path.join(paths.state, "release-update.json");
	try { return existsSync(file) ? readJson(file) ?? {} : {}; }
	catch (error) {
		if (error instanceof SyntaxError) return {};
		throw error;
	}
};

/** Cheap in-process gate for the daemon: no network, no child process. The
 * spawned updater repeats every check while holding the update lock.
 * "check" looks for and downloads a release, whatever the hosts are doing.
 * "switch" installs one already downloaded, and needs a quiet moment. */
export const automaticUpdateDue = (paths: RuntimePaths, now = Date.now()): "check" | "switch" | null => {
	if ((process.env.CROSSHEAD_AUTO_UPDATE ?? process.env.ONLYBOTS_AUTO_UPDATE) === "0") return null;
	try {
		const policyFile = path.join(paths.config, "updates.json");
		if (existsSync(policyFile) && readJson(policyFile).mode !== "auto") return null;
		if (daemonRunsOrganizationalWorker(paths)) return null;
		const state = readReleaseUpdateState(paths);
		if (["staged", "switching"].includes(state.status) && now >= (state.retryAtMs ?? 0) && hostsQuiet(paths, now) && !queueBlocksUpdate(paths, now)) return "switch";
		const wait = state.status === "failed" ? AUTO_UPDATE_FAILED_RETRY_MS : AUTO_UPDATE_CHECK_INTERVAL_MS;
		return now - (state.checkedAtMs ?? 0) >= wait ? "check" : null;
	} catch { return null; } // Unreadable policy or state: leave it to an explicit command.
};

/** Runs for the daemon's lifetime. The updater is a detached CLI process
 * because a successful update stops and replaces this daemon. */
export const startIdleUpdateTimer = (
	paths: RuntimePaths,
	cliScriptPath: () => string | null,
	pollMs = DAEMON_POLL_MS,
	respawnMs = { check: DAEMON_RESPAWN_MS, switch: DAEMON_SWITCH_RESPAWN_MS },
	launch = (cli: string): number | undefined => {
		// The daemon may have been started from a directory that no longer exists.
		const child = spawn(process.execPath, [cli, "update", "--check-idle", "--home", paths.home], { detached: true, stdio: "ignore", cwd: paths.home });
		child.on("error", () => undefined);
		child.unref();
		return child.pid;
	}
): NodeJS.Timeout => {
	let childPid: number | undefined;
	// The updater's exit is never observed, so bound how often one is started
	// even when it dies or defers before recording a check.
	const launchedAt = { check: -Infinity, switch: -Infinity };
	const childAlive = (): boolean => {
		if (!childPid) return false;
		try { process.kill(childPid, 0); return true; } catch { return false; }
	};
	const timer = setInterval(() => {
		try {
			if (childAlive()) return;
			const due = automaticUpdateDue(paths);
			if (!due || Date.now() - launchedAt[due] < respawnMs[due]) return;
			const cli = cliScriptPath();
			if (!cli) return;
			launchedAt[due] = Date.now();
			childPid = launch(cli);
		} catch { /* The next poll retries. */ }
	}, pollMs);
	timer.unref();
	return timer;
};
