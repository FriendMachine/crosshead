import { existsSync, linkSync, openSync, closeSync, readFileSync, readdirSync, renameSync, rmSync, statSync, mkdirSync, writeFileSync } from "fs";
import { randomUUID } from "crypto";
import path from "path";
import { execFileSync } from "child_process";
import { ensureRuntimeHomeLayout, writeJsonFile, sanitizeLogValue, writeRuntimeLog } from "./runtime-persistence";
import { AUTO_UPDATE_CHECK_INTERVAL_MS, AUTO_UPDATE_FAILED_RETRY_MS, HOOK_SWITCH_WAIT_MS, daemonRunsOrganizationalWorker, endReleaseSwitch, holdReleaseSwitch, hostHooksRunning, hostsQuiet, queueBlocksUpdate, readReleaseUpdateState } from "./runtime-idle-update";
import { type InterruptedUpdate, adoptUnpackedRuntimeRelease, applyStagedRuntimeRelease, discardStagedRuntimeRelease, downloadManagedRuntimeRelease, inspectInstalledRuntimeRelease, inspectPublishedRuntimeRelease, stageDownloadedRuntimeRelease, stagedRuntimeReleaseExists } from "./local-runtime";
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
		// Check again now, but never forget an install that still has to be finished.
		if (normalized === "auto" && readReleaseUpdateState(paths).status !== "switching") rmSync(path.join(paths.state, "release-update.json"), { force: true });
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
	return execFileSync("/bin/ps", ["-ww", "-u", String(process.getuid()), "-o", "pid=", "-o", "comm=", "-o", "args="], {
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

const ORPHANED_LOCK_MS = 30_000;

/** Serializes all release installs and update-policy writes across CLI processes. */
export const withRuntimeUpdateLock = async <T>(home: string | undefined, action: () => Promise<T> | T, ownerAlive = alive, lockName = "release-update.lock"): Promise<T> => {
	const paths = ensureRuntimeHomeLayout(home);
	const lock = path.join(paths.state, lockName);
	let held = false;
	const waitStarted = Date.now();
	// The lock appears with its owner already in it, so a crash cannot leave one
	// that names nobody. Locks from older releases may, and expire below.
	const claim = `${lock}.${process.pid}.${randomUUID()}`;
	const expired = (file: string): boolean => {
		try { return Date.now() - statSync(file).mtimeMs > ORPHANED_LOCK_MS; } catch { return false; }
	};
	const ownerIsGone = (file: string): boolean => {
		try {
			const { pid } = read(file);
			if (Number.isInteger(pid)) return !ownerAlive(pid);
		} catch { /* No readable owner. */ }
		return expired(file);
	};
	// Move it aside and look again: the file may have changed hands since.
	// TODO: Close the remaining race. If a live lock was moved, another waiter can claim
	// the free path before it is linked back, and two updaters then run at once. It takes
	// a crashed owner and several waiters within about a millisecond. A lock owned by the
	// kernel would fix it, but the macOS one (daemon-kernel-lock.ts) uses a fixed port, and
	// a port that is already taken would then block launching a host.
	const removeIf = (file: string, abandoned: (file: string) => boolean): void => {
		if (!abandoned(file)) return;
		const moved = `${claim}.abandoned`;
		renameSync(file, moved);
		try { if (!abandoned(moved)) linkSync(moved, file); }
		finally { rmSync(moved, { force: true }); }
	};
	while (!held) {
		try {
			writeFileSync(claim, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
			linkSync(claim, lock);
			held = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// Serialize dead-owner recovery too: two waiters must not unlink a
			// replacement lock acquired between their reads of the dead owner.
			let recovery: number | undefined;
			try {
				recovery = openSync(`${lock}.recovery`, "wx", 0o600);
				removeIf(lock, ownerIsGone);
			} catch {
				// Recovery takes milliseconds: an old file means that its owner died.
				if (recovery === undefined) try { removeIf(`${lock}.recovery`, expired); } catch { /* Another waiter was first. */ }
			}
			finally { if (recovery !== undefined) { closeSync(recovery); rmSync(`${lock}.recovery`, { force: true }); } }
			if (Date.now() - waitStarted > 180_000) throw new Error("Crosshead update is still running; retry launching after it finishes");
			await new Promise(resolve => setTimeout(resolve, 100));
		} finally { rmSync(claim, { force: true }); }
	}
	try { return await action(); }
	finally {
		// If this lock was ever taken over, leave the new owner's alone.
		try { if (read(lock).pid === process.pid) rmSync(lock); } catch { /* Already gone. */ }
	}
};

type IdleUpdateDeps = {
	inspect: typeof inspectPublishedRuntimeRelease;
	verify: typeof verifyGitHubReleaseAttestation;
	download: typeof downloadManagedRuntimeRelease;
	stage: typeof stageDownloadedRuntimeRelease;
	staged: typeof stagedRuntimeReleaseExists;
	update: typeof applyStagedRuntimeRelease;
	restore: typeof adoptUnpackedRuntimeRelease;
	alive: (pid: number) => boolean;
	hooksRunning: (excludePid: number) => boolean;
	now: () => number;
};
const idleUpdateDeps = (): IdleUpdateDeps => ({
	inspect: inspectPublishedRuntimeRelease,
	verify: verifyGitHubReleaseAttestation,
	download: downloadManagedRuntimeRelease,
	stage: stageDownloadedRuntimeRelease,
	staged: stagedRuntimeReleaseExists,
	update: applyStagedRuntimeRelease,
	restore: adoptUnpackedRuntimeRelease,
	alive,
	hooksRunning: hostHooksRunning,
	now: () => Date.now(),
});
type Paths = ReturnType<typeof ensureRuntimeHomeLayout>;

/** If installing took longer than this, a hook may have stopped waiting and be
 * using, or have used, the daemon that is about to restart. */
const HOOKS_STILL_WAITING_MS = HOOK_SWITCH_WAIT_MS - 2_000;
class HostBecameActive extends Error {}

const updateStateFile = (paths: Paths): string => path.join(paths.state, "release-update.json");
const automaticUpdatesOff = (paths: Paths): boolean =>
	runtimeUpdatePolicy(paths.home).mode === "manual" || (process.env.CROSSHEAD_AUTO_UPDATE ?? process.env.ONLYBOTS_AUTO_UPDATE) === "0" || daemonRunsOrganizationalWorker(paths);
/** Discards the staged copy too: a fresh download also repairs a broken one. */
const failed = (paths: Paths, error: unknown, now: number): string => {
	const message = sanitizeLogValue(error instanceof Error ? error.message : String(error));
	discardStagedRuntimeRelease(paths.home);
	writeJsonFile(updateStateFile(paths), { checkedAtMs: now, status: "failed", error: message });
	return `Crosshead automatic update failed: ${message}. Check with crosshead doctor; retry with crosshead update --sha256 <trusted-digest>.`;
};
const isNewer = (available: unknown, installed: string): boolean => {
	const candidate = typeof available === "string" ? available.match(RELEASE_ID) : null, current = installed.match(RELEASE_ID);
	return Boolean(candidate && current && semver.valid(candidate[1]) && semver.valid(current[1]) && semver.gt(candidate[1]!, current[1]!));
};

/** Looks for a newer attested release and downloads it beside the installed
 * one. Hosts may be busy: nothing they use is touched. The slow work holds only
 * the download lock. The staged release and release-update.json belong to the
 * update lock, which is taken briefly to record the outcome. */
const stageWhenDue = async (paths: Paths, deps: IdleUpdateDeps, timeoutMs: number): Promise<string> => withRuntimeUpdateLock(paths.home, async () => {
	if (automaticUpdatesOff(paths)) return "";
	const installed = inspectInstalledRuntimeRelease(paths).releaseId;
	if (!installed) return "Crosshead automatic update skipped: this install does not identify a managed release. Repair it with crosshead update --sha256 <trusted-digest>.";
	const state = readReleaseUpdateState(paths);
	if (state.status === "switching") return ""; // Finish the interrupted install first.
	if (deps.now() - (state.checkedAtMs ?? 0) < (state.status === "failed" ? AUTO_UPDATE_FAILED_RETRY_MS : AUTO_UPDATE_CHECK_INTERVAL_MS)) return "";
	/** Records the outcome, unless an install or a policy change overtook it. */
	const record = (outcome: (current: any) => string): Promise<string> => withRuntimeUpdateLock(paths.home, () => {
		const current = readReleaseUpdateState(paths);
		if (automaticUpdatesOff(paths) || current.status === "switching" || inspectInstalledRuntimeRelease(paths).releaseId !== installed) return "";
		return outcome(current);
	}, deps.alive);
	let release: Awaited<ReturnType<typeof inspectPublishedRuntimeRelease>>;
	try { release = await deps.inspect(paths.home); }
	catch (error) {
		return record(current => {
			if (current.status !== "staged") return failed(paths, error, deps.now());
			// Being offline does not invalidate a release that was already verified.
			writeJsonFile(updateStateFile(paths), { ...current, checkedAtMs: deps.now() });
			return "";
		});
	}
	try {
		if (release.available === installed) {
			return await record(() => {
				discardStagedRuntimeRelease(paths.home);
				writeJsonFile(updateStateFile(paths), { checkedAtMs: deps.now(), ...release, status: "current" });
				return "";
			});
		}
		if (!isNewer(release.available, installed) || !/^[a-f0-9]{64}$/.test(release.sha256) ||
			!release.available.endsWith(`-${release.sha256.slice(0, 12)}`)) {
			throw new Error("Published release metadata is invalid or is not newer than the installed release");
		}
		const waiting = state.status === "staged" && state.available === release.available && state.sha256 === release.sha256 && deps.staged(paths.home, release.available);
		if (!waiting) {
			await deps.verify(release.available.match(RELEASE_ID)![1]!, release.sha256);
			await deps.download(paths.home, { trustedSha256: release.sha256, expectedReleaseId: release.available, timeoutMs });
		}
		return await record(current => {
			// An install that failed meanwhile has discarded the release that was waiting.
			if (waiting && (current.status !== "staged" || current.available !== release.available)) return "";
			if (!waiting) deps.stage(paths.home);
			writeJsonFile(updateStateFile(paths), { checkedAtMs: deps.now(), installed, available: release.available, sha256: release.sha256, status: "staged" });
			return "";
		});
	} catch (error) { return record(() => failed(paths, error, deps.now())); }
}, deps.alive, "release-stage.lock");

const runningDaemon = (paths: Paths): InterruptedUpdate["daemon"] => {
	const state = readDaemonOwnershipState(paths);
	return { running: daemonOwnerIsLive(state), port: state?.port ?? null };
};

/** Switches to the downloaded release in a quiet moment. Call while holding
 * the update lock. A switch that is called off is retried at the next one. */
const switchWhenQuiet = async (paths: Paths, excludePid: number, deps: IdleUpdateDeps): Promise<string> => {
	if (automaticUpdatesOff(paths)) return "";
	const state = readReleaseUpdateState(paths);
	if (state.status !== "staged" && state.status !== "switching") return "";
	const installed = inspectInstalledRuntimeRelease(paths).releaseId;
	// Killed after recording the release as installed, but before finishing.
	const recorded = state.status === "switching" && state.available === installed;
	if (!installed || (!recorded && !isNewer(state.available, installed))) {
		// An operator installed this release, or a newer one, in the meantime.
		discardStagedRuntimeRelease(paths.home);
		rmSync(updateStateFile(paths), { force: true });
		return "";
	}
	const busy = (): boolean => queueBlocksUpdate(paths, deps.now()) || !hostsQuiet(paths, deps.now()) || deps.hooksRunning(excludePid);
	if (deps.now() < (state.retryAtMs ?? 0)) return "";
	const interrupted: InterruptedUpdate | undefined = state.status === "switching" && typeof state.installed === "string"
		? { releaseId: state.installed, daemon: { running: state.daemon?.running === true, port: state.daemon?.port ?? null } } : undefined;
	const previous = interrupted?.releaseId ?? installed;
	const version = state.available.match(RELEASE_ID)![1];
	if (busy()) return "";
	let heldAt = 0;
	const assertStillQuiet = (): void => {
		const slow = Date.now() - heldAt > HOOKS_STILL_WAITING_MS;
		if (slow ? busy() : queueBlocksUpdate(paths, deps.now())) throw new HostBecameActive("A host became active");
	};
	try {
		const updated = await deps.update(paths.home, {
			expectedReleaseId: state.available,
			interrupted,
			// Hold new hooks back first, then look for any that got in before that.
			beforeApply: () => {
				heldAt = Date.now();
				holdReleaseSwitch(paths, "installing");
				if (busy()) throw new HostBecameActive();
				writeJsonFile(updateStateFile(paths), { ...state, installed: previous, daemon: interrupted?.daemon ?? runningDaemon(paths), status: "switching" });
			},
			beforeRestart: () => {
				holdReleaseSwitch(paths, "restarting");
				assertStillQuiet();
				if (daemonRunsOrganizationalWorker(paths)) throw new HostBecameActive();
			},
		});
		endReleaseSwitch(paths);
		if (updated.releaseId !== state.available) throw new Error("Installed release did not match the verified release");
		writeJsonFile(updateStateFile(paths), { checkedAtMs: deps.now(), installed: state.available, available: state.available, previous, status: "updated" });
		discardStagedRuntimeRelease(paths.home);
		return `Crosshead automatically updated to ${version} (signed release verified).`;
	} catch (error) {
		if (error instanceof HostBecameActive) {
			writeJsonFile(updateStateFile(paths), state);
			return `Crosshead ${version} is ready; the switch was called off because a host became active.`;
		}
		// The rollback of a resumed install only reaches the half-installed files
		// it found. The release from before the interruption is still unpacked.
		// Leave its daemon alone if it runs, and start it if the interruption stopped it.
		if (interrupted) {
			try {
				await deps.restore(paths.home, previous, { restart: false, interrupted, beforeRestart: () => {
					if (daemonRunsOrganizationalWorker(paths)) throw new Error("The organizational worker needs an explicit operator restart");
					holdReleaseSwitch(paths, "restarting");
					if (runningDaemon(paths).running) assertStillQuiet();
				} });
			} catch (restoreError) {
				const message = sanitizeLogValue(error instanceof Error ? error.message : String(error));
				writeJsonFile(updateStateFile(paths), { ...state, error: message, retryAtMs: deps.now() + AUTO_UPDATE_FAILED_RETRY_MS });
				writeRuntimeLog(paths, "update.restore_failed", { release: previous, error: sanitizeLogValue(String(restoreError)) });
				return `Crosshead could not finish an interrupted update: ${message}. It will try again; check with crosshead doctor.`;
			}
		}
		return failed(paths, error, deps.now());
	} finally { endReleaseSwitch(paths); }
};

const daemonMayBeRunning = (paths: Paths): boolean => {
	try { return daemonOwnerIsLive(readDaemonOwnershipState(paths)); }
	catch { return true; } // Unknown ownership must not slow down or stop a launch.
};

/** A launcher holds its PID for its entire host lifetime (the shell uses exec).
 * Concurrent launchers serialize maintenance. The lease only guards manual
 * updates; an automatic update needs a quiet moment, not closed hosts. */
export const maintainRuntimeBeforeLaunch = async (home: string | undefined, hostPid: number, deps: IdleUpdateDeps = idleUpdateDeps()): Promise<string> => {
	if (!Number.isInteger(hostPid) || hostPid <= 1) throw new Error("A valid launcher PID is required");
	const paths = ensureRuntimeHomeLayout(home);
	const leases = path.join(paths.state, "host-processes");
	mkdirSync(leases, { recursive: true, mode: 0o700 });
	// A running daemon downloads in the background, so a launch never waits
	// for that. Without one, nothing else would fetch the release.
	const problem = daemonMayBeRunning(paths) ? "" : await stageWhenDue(paths, deps, 45_000);
	return withRuntimeUpdateLock(paths.home, async () => {
		try {
			for (const file of readdirSync(leases)) {
				if (!/^\d+\.json$/.test(file)) continue;
				if (!deps.alive(Number(file.slice(0, -5)))) rmSync(path.join(leases, file));
			}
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
	const problem = await stageWhenDue(paths, deps, 120_000);
	const result = problem || await withRuntimeUpdateLock(paths.home, () => switchWhenQuiet(paths, process.pid, deps), deps.alive);
	if (result) writeRuntimeLog(paths, "update.auto", { result });
	return result;
};
