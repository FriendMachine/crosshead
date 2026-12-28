import { daemonOwnerIsLive, probeRuntimeDaemonHealth, readDaemonOwnershipState } from "./daemon-ownership";
import { startDetachedRuntimeDaemon } from "./local-runtime";
import { HOOK_SWITCH_WAIT_MS, recordHostActivity, releaseSwitchInProgress } from "./runtime-idle-update";
import { resolveRuntimePaths } from "./runtime-persistence";

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Recover before dispatch, never replay an HTTP mutation after an ambiguous error. */
export const ensureHookRuntime = async (home: string): Promise<void> => {
	const paths = resolveRuntimePaths(home);
	// Record first, then look: an updater that misses this hook has already
	// written its marker, and one that sees it calls the switch off.
	recordHostActivity(paths);
	const switchDeadline = Date.now() + HOOK_SWITCH_WAIT_MS;
	while (releaseSwitchInProgress(paths) && Date.now() < switchDeadline) await pause(50);
	// A daemon that is being replaced must not be used, nor raced by a second one.
	const restarting = () => releaseSwitchInProgress(paths) === "restarting";
	const state = readDaemonOwnershipState(paths);
	if (!restarting() && state && await probeRuntimeDaemonHealth(state)) return;
	// The updater starts the daemon itself once the files are complete.
	const switching = releaseSwitchInProgress(paths) !== null;
	if (!switching && (process.env.CROSSHEAD_HOOK_AUTOSTART ?? process.env.ONLYBOTS_HOOK_AUTOSTART) === "0") {
		throw new Error("Crosshead daemon is unavailable and hook autostart is disabled; run crosshead start");
	}
	if (!switching && !daemonOwnerIsLive(state)) {
		// A coding hook cannot authorize restarting a paid organizational worker,
		// nor silently replace it with a daemon lacking its worker configuration.
		if (state?.organizationalWorkerConfigPath) {
			throw new Error("Crosshead organizational worker needs an explicit operator restart");
		}
		try {
			await startDetachedRuntimeDaemon({ home });
			return;
		} catch {
			// Another hook may have won the daemon's exclusive ownership lock.
			// Check its health below; never signal or replace that winner.
		}
	}
	const deadline = Date.now() + 5_000;
	do {
		const current = readDaemonOwnershipState(paths);
		if (!restarting() && current && await probeRuntimeDaemonHealth(current, Math.min(500, Math.max(1, deadline - Date.now())))) return;
		await pause(100);
	} while (Date.now() < deadline);
	throw new Error("Crosshead daemon is unavailable; run crosshead doctor. Live owners are never killed by hooks");
};

/** Successful host continuation must not imply successful memory delivery. */
export const reportHookFailure = (host: "codex" | "claude-code", event: string | undefined, error: unknown): void => {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`onlybots-${host}-hook warning: ${message}`);
	if (["userpromptsubmit", "user_prompt_submit"].includes(event?.toLowerCase() ?? "")) {
		const warning = "Crosshead continuity is unavailable for this turn. Do not assume saved memory was loaded or this turn will be captured. Run crosshead doctor to diagnose.";
		process.stdout.write(host === "codex"
			? `${JSON.stringify({ continue: true, hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: warning } })}\n`
			: `${warning}\n`);
	}
};
