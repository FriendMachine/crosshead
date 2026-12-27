import { existsSync, openSync, closeSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync } from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { ensureRuntimeHomeLayout, writeJsonFile, sanitizeLogValue, writeRuntimeLog } from "./runtime-persistence";
import { AUTO_UPDATE_CHECK_INTERVAL_MS, AUTO_UPDATE_FAILED_RETRY_MS, daemonRunsOrganizationalWorker, holdReleaseSwitch, hostHooksRunning, hostsQuiet, queueBlocksUpdate } from "./runtime-idle-update";
import { applyStagedRuntimeRelease, discardStagedRuntimeRelease, inspectInstalledRuntimeRelease, inspectPublishedRuntimeRelease, stageManagedRuntimeRelease } from "./local-runtime";
import { daemonOwnerIsLive, readDaemonOwnershipState } from "./daemon-ownership";
import { verifyGitHubReleaseAttestation } from "./release-attestation";
import semver from "semver";

export type RuntimeUpdatePolicy = { mode: "auto" | "manual"; releaseId: string | null };
const RELEASE_ID = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)-([a-f0-9]{12})$/;
const alive = (pid: number): boolean => {
	try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};
const read = (file: string): any => JSON.parse(readFileSync(file, "utf8"));

export const runtimeUpdatePolicy = (home?: string, mode?: string): RuntimeUpdatePolicy => {
	const paths = ensureRuntimeHomeLayout(home);
	const file = path.join(paths.config, "updates.json");
	if (mode !== undefined) {
		if (mode !== "auto" && mode !== "manual" && mode !== "pinned") throw new Error("Update policy must be auto or manual");
		const normalized = mode === "pinned" ? "manual" : mode;
		const releaseId = normalized === "manual" ? inspectInstalledRuntimeRelease(paths).releaseId : null;
		writeJsonFile(file, { mode: normalized, releaseId });
		if (normalized === "auto") rmSync(path.join(paths.state, "release-update.json"), { force: true });
	}
	if (!existsSync(file)) return { mode: "auto", releaseId: null };
	const policy = read(file);
	if (policy.mode === "pinned") return { mode: "manual", releaseId: typeof policy.releaseId === "string" ? policy.releaseId : null };
	if (policy.mode !== "auto" && policy.mode !== "manual") throw new Error("Invalid runtime update policy; automatic updates are disabled until repaired");
	return { mode: policy.mode, releaseId: typeof policy.releaseId === "string" ? policy.releaseId : null };
};

/** Hooks may never receive Stop after a cancelled turn. Keep their saved state,
 * but do not mistake it for a live process forever. This also protects legacy
 * hosts which started before launcher PID leases were installed. */
export const nativeHostProcessesRunning = (launcherPid: number, processTable = (): string => {
	if (!process.getuid) throw new Error("Process ownership unavailable");
	return execFileSync("/bin/ps", ["-u", String(process.getuid()), "-o", "pid=", "-o", "comm=", "-o", "args="], {
		encoding: "utf8", timeout: 2000, maxBuffer: 4 * 1024 * 1024,
	});
}): boolean => {
	try {
		return processTable().split("\n").some(line => {
			const fields = line.trim().match(/^(\d+)\s+(.+)$/);
			if (!fields || [launcherPid, process.pid].includes(Number(fields[1]))) return false;
			// Native binaries, older Node-based CLIs, and still-draining hooks.
			return /(^|[\s/])(?:codex|claude)(?:[\s./]|$)|\/@(?:openai\/codex|anthropic-ai\/claude-code)\/|\/dist\/runtime\/(?:codex|claude-code)-hook\.js(?:\s|$)/i.test(fields[2]);
		});
	} catch { return true; } // Unknown liveness must defer, never force an update.
};

/** Call while holding the update lock, before changing files used by a host. */
export const assertNoLiveRuntimeHosts = (
	home: string,
	force = false,
	ownerAlive = alive,
	nativeHostsRunning = () => nativeHostProcessesRunning(process.pid)
): void => {
	if (force) return;
	const leases = path.join(ensureRuntimeHomeLayout(home).state, "host-processes");
	for (const file of existsSync(leases) ? readdirSync(leases) : []) {
		if (!/^\d+\.json$/.test(file)) continue;
		const pid = Number(file.slice(0, -5));
		if (ownerAlive(pid)) {
			throw new Error("A managed host is running; close it before updating, or use --force to update during its session");
		}
		rmSync(path.join(leases, file));
	}
	if (nativeHostsRunning()) {
		throw new Error("A Codex or Claude host is running; close it before updating, or use --force to update during its session");
	}
};

/** Serializes all release installs and update-policy writes across CLI processes. */
export const withRuntimeUpdateLock = async <T>(home: string | undefined, action: () => Promise<T> | T, ownerAlive = alive, lockName = "release-update.lock"): Promise<T> => {
	const paths = ensureRuntimeHomeLayout(home);
	const lock = path.join(paths.state, lockName);
	let fd: number | undefined;
	const waitStarted = Date.now();
	while (fd === undefined) {
		let created: number | undefined;
		try { created = openSync(lock, "wx", 0o600); writeFileSync(created, JSON.stringify({ pid: process.pid })); fd = created; }
		catch (error) {
			if (created !== undefined) { closeSync(created); rmSync(lock, { force: true }); }
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// Serialize dead-owner recovery too: two waiters must not unlink a
			// replacement lock acquired between their reads of the dead owner.
			let recovery: number | undefined;
			try {
				recovery = openSync(`${lock}.recovery`, "wx", 0o600);
				const owner = read(lock);
				if (Number.isInteger(owner.pid) && !ownerAlive(owner.pid)) rmSync(lock);
			} catch { /* Partial or unavailable locks require conservative waiting. */ }
			finally { if (recovery !== undefined) { closeSync(recovery); rmSync(`${lock}.recovery`, { force: true }); } }
			if (Date.now() - waitStarted > 180_000) throw new Error("Crosshead update is still running; retry launching after it finishes");
			await new Promise(resolve => setTimeout(resolve, 100));
		}
	}
	try { return await action(); }
	finally { closeSync(fd); rmSync(lock, { force: true }); }
};

type IdleUpdateDeps = {
	inspect: typeof inspectPublishedRuntimeRelease;
	verify: typeof verifyGitHubReleaseAttestation;
	stage: typeof stageManagedRuntimeRelease;
	update: typeof applyStagedRuntimeRelease;
	alive: (pid: number) => boolean;
	hooksRunning: (excludePid: number) => boolean;
	now: () => number;
};
const idleUpdateDeps = (): IdleUpdateDeps => ({
	inspect: inspectPublishedRuntimeRelease,
	verify: verifyGitHubReleaseAttestation,
	stage: stageManagedRuntimeRelease,
	update: applyStagedRuntimeRelease,
	alive,
	hooksRunning: hostHooksRunning,
	now: () => Date.now(),
});
type Paths = ReturnType<typeof ensureRuntimeHomeLayout>;

/** How long a switch waits for running hooks to finish before it is called off. */
const HOOK_DRAIN_MS = 5_000;
class HostBecameActive extends Error {}

const updateStateFile = (paths: Paths): string => path.join(paths.state, "release-update.json");
const readUpdateState = (paths: Paths): any => existsSync(updateStateFile(paths)) ? read(updateStateFile(paths)) : {};
const automaticUpdatesOff = (paths: Paths): boolean =>
	runtimeUpdatePolicy(paths.home).mode === "manual" || (process.env.CROSSHEAD_AUTO_UPDATE ?? process.env.ONLYBOTS_AUTO_UPDATE) === "0" || daemonRunsOrganizationalWorker(paths);
const failed = (paths: Paths, error: unknown, now: number): string => {
	const message = sanitizeLogValue(error instanceof Error ? error.message : String(error));
	discardStagedRuntimeRelease(paths.home);
	writeJsonFile(updateStateFile(paths), { checkedAtMs: now, status: "failed", error: message });
	return `Crosshead automatic update failed: ${message}. Check with crosshead doctor; retry with crosshead update --sha256 <trusted-digest>.`;
};
const isNewer = (available: string, installed: string): boolean => {
	const candidate = available.match(RELEASE_ID), current = installed.match(RELEASE_ID);
	return Boolean(candidate && current && semver.valid(candidate[1]) && semver.valid(current[1]) && semver.gt(candidate[1]!, current[1]!));
};

/** Looks for a newer attested release and downloads it beside the installed
 * one. Hosts may be busy: nothing they use is touched. Every outcome that
 * reached the network is recorded in release-update.json. */
const stageWhenDue = async (paths: Paths, deps: IdleUpdateDeps, timeoutMs: number): Promise<string> => {
	if (automaticUpdatesOff(paths)) return "";
	const installed = inspectInstalledRuntimeRelease(paths).releaseId;
	if (!installed) return "Crosshead automatic update skipped: this install does not identify a managed release. Repair it with crosshead update --sha256 <trusted-digest>.";
	const state = readUpdateState(paths);
	if (deps.now() - (state.checkedAtMs ?? 0) < (state.status === "failed" ? AUTO_UPDATE_FAILED_RETRY_MS : AUTO_UPDATE_CHECK_INTERVAL_MS)) return "";
	let release: Awaited<ReturnType<typeof inspectPublishedRuntimeRelease>>;
	try { release = await deps.inspect(paths.home); }
	catch (error) {
		if (state.status !== "staged") return failed(paths, error, deps.now());
		// Being offline does not invalidate a release that was already verified.
		writeJsonFile(updateStateFile(paths), { ...state, checkedAtMs: deps.now() });
		return "";
	}
	try {
		if (release.available === installed) {
			discardStagedRuntimeRelease(paths.home);
			writeJsonFile(updateStateFile(paths), { checkedAtMs: deps.now(), ...release, status: "current" });
			return "";
		}
		if (!isNewer(release.available, installed) || !/^[a-f0-9]{64}$/.test(release.sha256) ||
			!release.available.endsWith(`-${release.sha256.slice(0, 12)}`)) {
			throw new Error("Published release metadata is invalid or is not newer than the installed release");
		}
		if (state.status !== "staged" || state.available !== release.available || state.sha256 !== release.sha256) {
			await deps.verify(release.available.match(RELEASE_ID)![1]!, release.sha256);
			await deps.stage(paths.home, { trustedSha256: release.sha256, expectedReleaseId: release.available, timeoutMs });
		}
		writeJsonFile(updateStateFile(paths), { checkedAtMs: deps.now(), installed, available: release.available, sha256: release.sha256, status: "staged" });
		return "";
	} catch (error) { return failed(paths, error, deps.now()); }
};

/** Switches to the downloaded release in a quiet moment. Call while holding
 * the update lock. A switch that is called off is retried at the next one. */
const switchWhenQuiet = async (paths: Paths, excludePid: number, deps: IdleUpdateDeps): Promise<string> => {
	if (automaticUpdatesOff(paths)) return "";
	const state = readUpdateState(paths);
	if (state.status !== "staged") return "";
	const installed = inspectInstalledRuntimeRelease(paths).releaseId;
	if (!installed || !isNewer(state.available, installed)) {
		// An operator installed this release, or a newer one, in the meantime.
		discardStagedRuntimeRelease(paths.home);
		rmSync(updateStateFile(paths), { force: true });
		return "";
	}
	const busy = (): boolean => queueBlocksUpdate(paths, deps.now()) || !hostsQuiet(paths, deps.now()) || deps.hooksRunning(excludePid);
	const version = state.available.match(RELEASE_ID)![1];
	if (busy()) return "";
	let releaseHooks: (() => void) | undefined;
	try {
		const updated = await deps.update(paths.home, {
			expectedReleaseId: state.available,
			beforeApply: () => { if (busy()) throw new HostBecameActive(); },
			// A hook that started since then may be talking to the daemon. Let it
			// finish, then hold new ones back for the moment the daemon restarts.
			beforeRestart: async () => {
				const deadline = Date.now() + HOOK_DRAIN_MS;
				while (deps.hooksRunning(excludePid)) {
					if (Date.now() >= deadline) throw new HostBecameActive();
					await new Promise(resolve => setTimeout(resolve, 100));
				}
				releaseHooks = holdReleaseSwitch(paths);
			},
		});
		if (updated.releaseId !== state.available) throw new Error("Installed release did not match the verified release");
		writeJsonFile(updateStateFile(paths), { checkedAtMs: deps.now(), installed: state.available, available: state.available, previous: installed, status: "updated" });
		return `Crosshead automatically updated to ${version} (signed release verified).`;
	} catch (error) {
		if (error instanceof HostBecameActive) return `Crosshead ${version} is ready; the switch was called off because a host became active.`;
		return failed(paths, error, deps.now());
	} finally { releaseHooks?.(); }
};

const daemonMayBeRunning = (paths: Paths): boolean => {
	try { return daemonOwnerIsLive(readDaemonOwnershipState(paths)); }
	catch { return true; } // Unknown ownership must not slow down or stop a launch.
};
const STAGE_LOCK = "release-stage.lock";

/** A launcher holds its PID for its entire host lifetime (the shell uses exec).
 * Concurrent launchers serialize maintenance. The lease only guards manual
 * updates; an automatic update needs a quiet moment, not closed hosts. */
export const maintainRuntimeBeforeLaunch = async (home: string | undefined, hostPid: number, deps: IdleUpdateDeps = idleUpdateDeps()): Promise<string> => {
	if (!Number.isInteger(hostPid) || hostPid <= 1) throw new Error("A valid launcher PID is required");
	const paths = ensureRuntimeHomeLayout(home);
	const leases = path.join(paths.state, "host-processes");
	mkdirSync(leases, { recursive: true, mode: 0o700 });
	return withRuntimeUpdateLock(paths.home, async () => {
		try {
			for (const file of readdirSync(leases)) {
				if (!/^\d+\.json$/.test(file)) continue;
				if (!deps.alive(Number(file.slice(0, -5)))) rmSync(path.join(leases, file));
			}
			// A running daemon downloads in the background, so a launch never waits
			// for that. Without one, nothing else would fetch the release.
			const problem = daemonMayBeRunning(paths) ? ""
				: await withRuntimeUpdateLock(paths.home, () => stageWhenDue(paths, deps, 45_000), deps.alive, STAGE_LOCK);
			return problem || await switchWhenQuiet(paths, hostPid, deps);
		} finally {
			writeJsonFile(path.join(leases, `${hostPid}.json`), { pid: hostPid, startedAt: new Date().toISOString() });
		}
	}, deps.alive);
};

/** Entry point for the daemon's detached updater (`update --check-idle`). The
 * download has its own lock, so it never holds up a host launch. */
export const maintainRuntimeWhenIdle = async (home: string | undefined, deps: IdleUpdateDeps = idleUpdateDeps()): Promise<string> => {
	const paths = ensureRuntimeHomeLayout(home);
	const problem = await withRuntimeUpdateLock(paths.home, () => stageWhenDue(paths, deps, 120_000), deps.alive, STAGE_LOCK);
	const result = problem || await withRuntimeUpdateLock(paths.home, () => switchWhenQuiet(paths, process.pid, deps), deps.alive);
	if (result) writeRuntimeLog(paths, "update.auto", { result });
	return result;
};
