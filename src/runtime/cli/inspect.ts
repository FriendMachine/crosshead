import path from "path";
import { parseArgs } from "../adapter-utils";
import { loadClaudeCodeAdapterConfig } from "../claude-code-adapter";
import { loadCodexAdapterConfig } from "../codex-adapter";
import { decisionControl, decisionPointers, readDecisions } from "../decisions";
import { HostRuntimeAdapterBase, type HostAdapterBaseConfig, type HostAdapterIdentity } from "../host-adapter-base";
import { isUnfinished, listHotCheckpoints, readProgressSummary, type HotContinuityCheckpoint } from "../hot-continuity";
import { getHotSyncManager, hotSyncEnabled } from "../hot-sync-manager";
import type { LocalRuntimeClient } from "../local-client";
import { isLocalOnlyRuntimeProfile, readLocalHotMemory } from "../local-hot-memory";
import { withQueuedHotWrites } from "../local-hot-queue";
import { lessonControl } from "../project-lessons";
import { resolveCrossheadProfile } from "../runtime-env";
import { loadProfile, loadSecret, resolveRuntimePaths } from "../runtime-persistence";
import { isRuntimeProfileForBinding } from "../runtime-profile-validation";
import { loadEffectiveContinuityGovernorState } from "../runtime-status";
import { workspaceDirectoryPath } from "../workspace-identity";
import { filterHotMemorySnapshotForWorkspace } from "../workspace-memory";
import { readWorkspaceHookPolicy } from "../workspace-hooks";
import { scopedHandoffBinding } from "./handoff";

export const inspectHelpLine = 'crosshead inspect [--prompt "<text>"] [--host claude-code|codex] [--workspace-root <dir>] [--profile <name>] [--home <path>] [--json]';
const help = [
	inspectHelpLine,
	"Shows this project's recent sessions, saved decisions, and the saved work its next session will receive.",
	"Reads saved memory and git status on this computer. It needs no account and changes no files.",
	"What a session receives depends on its first prompt. Pass --prompt to see it for a different one.",
].join("\n");

type Host = "claude-code" | "codex";
const HOSTS: readonly Host[] = ["claude-code", "codex"];
const NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", omp: "OMP", pi: "Pi", hermes: "Hermes", opencode: "OpenCode", agy: "Antigravity" };
const MAX_SESSIONS = 5;
const MAX_DECISIONS = 5;

type Session = { host: string; at: string; request: string; status: "finished" | "unfinished" | "saved note"; result: string };
export type Inspection = {
	project: string; profile: string; mode: string; storage: "this computer only" | "synced"; host: Host; prompt: string;
	sessions: Session[]; moreSessions: number;
	decisions: Array<{ id: string; date: string; choice: string; because: string; rejected?: string; status: string }>; moreDecisions: number; decisionsError?: string;
	nextSession: string; paused: boolean;
};

/** Renders a brief without installing, attaching or contacting anything. The real adapters set up a runtime home. */
class PreviewAdapter extends HostRuntimeAdapterBase {
	protected readonly client = undefined as unknown as LocalRuntimeClient;
	protected readonly identity: HostAdapterIdentity;
	constructor(host: Host, protected readonly config: HostAdapterBaseConfig) {
		super();
		this.identity = { runtimeId: host, wrapperVersionFallback: "inspect", requestLabel: NAMES[host]! };
	}
	protected async attachWorkspace(): Promise<void> { throw new Error("A preview never attaches a workspace"); }
}

// Saved text came from files, tools and other agents. It must not be able to drive the terminal.
const printable = (value: string): string => value.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
const line = (value: string, max: number): string => {
	const flat = printable(value).replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};
const firstLine = (value: string): string => value.split("\n").map(part => part.replace(/^[#>*\s-]+/, "").replace(/\*\*/g, "").trim()).find(Boolean) ?? "";

const ago = (at: string, now: number): string => {
	const minutes = Math.floor((now - Date.parse(at)) / 60_000);
	if (!Number.isFinite(minutes)) return "unknown";
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	return minutes < 48 * 60 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
};

const sessionsFrom = (checkpoints: HotContinuityCheckpoint[]): Session[] => {
	const seen = new Set<string>();
	return checkpoints.flatMap((entry, index): Session[] => {
		const saved = entry.origin === "remember";
		const key = saved || !entry.sessionId ? `#${index}` : `${entry.runtime}:${entry.sessionId}`;
		if (seen.has(key)) return [];
		seen.add(key);
		const unfinished = !saved && isUnfinished(entry);
		const progress = unfinished ? readProgressSummary(entry.summary) : { notes: [], files: [] };
		return [{ host: entry.runtime, at: entry.occurredAt, request: entry.goal, status: saved ? "saved note" : unfinished ? "unfinished" : "finished",
			result: !unfinished ? entry.summary : progress.notes.at(-1) ?? (progress.files.length ? `Edited ${progress.files.join(", ")}` : "") }];
	});
};

export const inspectProject = async (argv: string[]): Promise<Inspection> => {
	const { flags, positionals } = parseArgs(argv);
	const allowed = ["prompt", "host", "workspace-root", "profile", "home", "json"];
	for (const [key, value] of Object.entries(flags)) {
		if (!allowed.includes(key)) throw new Error(`Unknown option --${key}\n${help}`);
		if (key === "json" ? value !== true : typeof value !== "string" || !value.trim()) throw new Error(`Invalid value for --${key}`);
	}
	if (positionals.length) throw new Error(help);
	const value = (key: string): string | undefined => typeof flags[key] === "string" ? flags[key] as string : undefined;
	const requested = value("host") === "claude" ? "claude-code" : value("host");
	if (requested !== undefined && !HOSTS.includes(requested as Host)) throw new Error("Use --host claude-code or codex");
	const home = value("home"), paths = resolveRuntimePaths(home), prompt = value("prompt") ?? "continue";
	// Hooks choose the profile from the folder the session opened in, so a folder override applies here too.
	const asked = path.resolve(value("workspace-root") ?? process.cwd());
	let directory = asked;
	try { directory = workspaceDirectoryPath(asked); } catch { /* Reported below as not connected. */ }
	const profileFlag = value("profile") === undefined ? undefined : resolveCrossheadProfile(value("profile"));
	const legacy = !readWorkspaceHookPolicy(paths);
	let found: { host: Host; profile: string; root: string; config: HostAdapterBaseConfig; legacyNpub?: string } | undefined;
	let mismatch: unknown;
	for (const host of requested ? [requested as Host] : HOSTS) {
		if (legacy) {
			try {
				const config = host === "codex" ? loadCodexAdapterConfig(home) : loadClaudeCodeAdapterConfig(home);
				if (profileFlag !== undefined && profileFlag !== config.profileName) {
					mismatch ??= new Error(`${NAMES[host]} uses profile ${config.profileName}. Leave out --profile, or choose that one.`);
					continue;
				}
				// These older hooks use the folder the session opened in, not the repository root.
				found = { host, profile: config.profileName, root: directory, config: { ...config, runtimeHome: paths.home } };
			} catch { continue; }
		} else {
			let binding: ReturnType<typeof scopedHandoffBinding>;
			// The two tools can use different profiles, so one that does not match is not yet an error.
			try { binding = scopedHandoffBinding(home, host, directory, profileFlag, undefined); }
			catch (error) { mismatch ??= error; continue; }
			if (!binding) continue;
			found = { host, profile: binding.profileName, root: binding.root, legacyNpub: binding.legacyNpub, config: { runtimeHome: binding.home, hostHome: binding.hostHome, adapterVersion: "inspect",
				profileName: binding.profileName, sourceExcerpts: binding.sourceExcerpts, workspaceOnly: true, legacyUnscoped: binding.legacyUnscoped, legacyBefore: binding.legacyBefore } };
		}
		break;
	}
	if (!found && mismatch) throw mismatch;
	if (!found) throw new Error(`Crosshead isn't connected to ${requested ? NAMES[requested] : "Claude Code or Codex"} in ${line(directory, 300)}. To connect it, run crosshead quickstart there.`);
	const { root } = found;
	const profile = loadProfile(paths, found.profile);
	if (!isRuntimeProfileForBinding(profile, found.profile)) throw new Error(`Profile ${found.profile} is missing or invalid, so automatic memory is paused. Run crosshead workspace check.`);
	const local = isLocalOnlyRuntimeProfile(profile);
	if (!local && !hotSyncEnabled()) throw new Error("This profile keeps recent memory on the service because hot sync is turned off, so there is nothing local to inspect.");
	const secret = loadSecret(paths, found.profile);
	if (!secret?.nsec) throw new Error(`The key for profile ${found.profile} is missing. Run crosshead doctor.`);
	const config = { ...found.config, legacyUnscoped: legacy ? found.config.legacyUnscoped : found.config.legacyUnscoped === true && found.legacyNpub === profile.npub };
	const adapter = new PreviewAdapter(found.host, config);
	const workspaceId = `repo:${root}`;
	const sync = { stateDir: paths.state, origin: profile.apiBase, npub: profile.npub, nsec: secret.nsec, profileName: found.profile };
	const snapshot = local ? withQueuedHotWrites(readLocalHotMemory(paths.state, "all", profile), paths, profile) : getHotSyncManager(sync).read("all", false, workspaceId);
	const sessions = sessionsFrom(listHotCheckpoints(filterHotMemorySnapshotForWorkspace(snapshot, workspaceId, config.workspaceOnly, config.legacyUnscoped, config.legacyBefore), config.workspaceOnly ? workspaceId : undefined));
	const { governorState } = loadEffectiveContinuityGovernorState(paths);
	const notices = !governorState.paused && governorState.memoryScope.includeHotMemory && (profile.memoryMode === "assist" || profile.memoryMode === "auto");
	let decisions: Inspection["decisions"] = [], decisionNotices: string[] = [], lessonNotices: string[] = [], decisionsError: string | undefined;
	try {
		const listed = decisionControl(sync, workspaceId, { action: "list" }).decisions as Inspection["decisions"];
		decisions = listed.filter(entry => entry.status !== "superseded").map(({ id, date, choice, because, rejected, status }) => ({ id, date, choice, because, ...(rejected ? { rejected } : {}), status }));
		if (notices) decisionNotices = decisionPointers(readDecisions(sync, workspaceId), found.host, prompt, undefined, root);
	} catch (error) { decisionsError = error instanceof Error ? error.message : String(error); }
	if (notices) try {
		const { lines } = lessonControl(sync, workspaceId, { action: "pointers", prompt });
		if (Array.isArray(lines)) lessonNotices = lines as string[];
	} catch { /* A session skips lessons it cannot verify, too. */ }
	return {
		project: root, profile: found.profile, mode: profile.memoryMode, storage: local ? "this computer only" : "synced", host: found.host, prompt,
		sessions: sessions.slice(0, MAX_SESSIONS), moreSessions: Math.max(0, sessions.length - MAX_SESSIONS),
		decisions: decisions.slice(0, MAX_DECISIONS), moreDecisions: Math.max(0, decisions.length - MAX_DECISIONS), ...(decisionsError ? { decisionsError } : {}),
		nextSession: profile.memoryMode === "off" ? "" : adapter.previewFirstPrompt({ snapshot, prompt, workspaceRoot: root, workspaceId, lessonNotices, decisionNotices }),
		paused: governorState.paused,
	};
};

export const formatInspection = (view: Inspection, now = Date.now(), width = process.stdout.columns || 100): string => {
	const room = Math.max(40, Math.min(width, 120)) - 4;
	const out = [line(view.project, 300), `Profile ${view.profile} · memory ${view.mode}${view.paused ? " (paused)" : ""} · ${view.storage}`, "", "RECENT SESSIONS"];
	if (!view.sessions.length) out.push("  Nothing saved yet. Finish one request in Claude Code or Codex here, then run this again.");
	for (const session of view.sessions) {
		out.push(`  ${ago(session.at, now)} · ${NAMES[session.host] ?? line(session.host, 20)} · ${session.status}`);
		if (session.request) out.push(`    ${line(session.request, room)}`);
		const result = line(firstLine(session.result), room - 2);
		if (result) out.push(`    → ${result}`);
	}
	if (view.moreSessions) out.push(`  ${view.moreSessions} more: crosshead memory hot --profile ${view.profile}`);
	out.push("", "SAVED DECISIONS");
	if (view.decisionsError) out.push(`  Couldn't read them: ${line(view.decisionsError, room)}`);
	else if (!view.decisions.length) out.push("  None yet. To save one, see crosshead decide --help");
	for (const decision of view.decisions) {
		out.push(`  ${decision.date.slice(0, 10)} · ${line(decision.choice, room - 14)}${decision.status === "conflicting" ? " (conflicting versions)" : ""}`);
		out.push(`    because ${line(decision.because, room - 8)}`);
		if (decision.rejected) out.push(`    instead of ${line(decision.rejected, room - 11)}`);
	}
	if (view.moreDecisions) out.push(`  ${view.moreDecisions} more: crosshead decide list`);
	out.push("", "WHAT THE NEXT SESSION RECEIVES", `  If you open ${NAMES[view.host]} here and type: ${line(view.prompt, room - 30)}`, "");
	if (view.mode === "off") out.push("  Nothing. Memory is off for this profile.");
	else if (!view.nextSession) out.push("  No saved work yet.");
	else {
		out.push(...printable(view.nextSession).split("\n").map(text => `  │ ${text}`), "",
			"  Crosshead also adds its standard instructions, new message notices and any archive results you approved.");
	}
	return out.join("\n");
};

export const inspectFromCli = async (argv: string[]): Promise<string> => {
	const view = await inspectProject(argv);
	return parseArgs(argv).flags.json ? JSON.stringify(view, null, 2) : formatInspection(view);
};
