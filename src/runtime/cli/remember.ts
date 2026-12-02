import { importWorkspaceRoot, scopedHandoffBinding, scopedWorkspaceId } from "./handoff";
import { parseArgs } from "../local-runtime";
import { LocalRuntimeClient } from "../local-client";
import { loadAdapterRecord, resolveRuntimePaths } from "../runtime-persistence";
import { resolveCrossheadProfile } from "../runtime-env";
import { readWorkspaceHookPolicy } from "../workspace-hooks";
import type { RuntimeLifecycleEventResponse } from "../lifecycle-engine";

export const rememberHelpLine =
	'crosshead remember "<text>" [--type fact|commitment|correction|pattern] [--host claude-code|codex|none] [--workspace-root <path>] [--profile <name>] [--home <path>]';

const ENTRY_TYPES = ["fact", "commitment", "correction", "pattern"] as const;
type EntryType = (typeof ENTRY_TYPES)[number];

/**
 * The runtime id that an agent with no coding-host adapter saves under (quickstart --adapter none,
 * or --host none). Hot memory is partitioned by runtime and
 * workspace, and every host's sessions in the same project read all partitions, so a memory saved
 * here reaches Claude Code, Codex and the other hosts there as well.
 */
export const GENERIC_REMEMBER_RUNTIME = "generic";

type RememberHost = "claude-code" | "codex" | typeof GENERIC_REMEMBER_RUNTIME;
const CODING_HOSTS = ["claude-code", "codex"] as const;

/** Whether this runtime home has a Claude Code or Codex adapter, globally or for a project. */
const codingHostConfigured = (home: string | undefined, host: (typeof CODING_HOSTS)[number]): boolean => {
	const paths = resolveRuntimePaths(home);
	if (loadAdapterRecord(paths, host)) return true;
	try {
		return readWorkspaceHookPolicy(paths)?.bindings.some(binding => binding.host === host) ?? false;
	} catch {
		return false;
	}
};

/**
 * The host this command runs under: an explicit --host; else the Claude Code or Codex session that
 * runs it, when Crosshead manages that host here; else, when this home has no Claude Code or Codex
 * adapter, the generic runtime. An agent set up with --adapter none can be launched from a Claude Code
 * or Codex shell and inherit its environment, so a session variable alone does not pick a host that
 * Crosshead does not manage (its adapter could not load).
 */
const resolveHost = (flag: string | undefined, home: string | undefined): RememberHost => {
	if (flag === "claude-code" || flag === "codex") return flag;
	if (flag === "none" || flag === GENERIC_REMEMBER_RUNTIME) return GENERIC_REMEMBER_RUNTIME;
	if (flag) throw new Error("--host must be claude-code, codex or none");
	const configured = CODING_HOSTS.filter(host => codingHostConfigured(home, host));
	// CODEX_HOME is also set in shells that merely have Codex installed, so it is the weakest signal.
	const sessionHost = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDECODE ? "claude-code"
		: process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID || process.env.CODEX_HOME ? "codex"
		: null;
	if (sessionHost && configured.includes(sessionHost)) return sessionHost;
	if (configured.length === 0) return GENERIC_REMEMBER_RUNTIME;
	throw new Error(
		`Could not tell whether this is Claude Code or Codex; pass --host ${configured.join(" or --host ")}, or --host none to save it for an agent without a coding host`
	);
};

/**
 * A generic save follows the project's Claude Code or Codex binding when it has one, so the memory
 * lands in the profile and root those sessions read. Otherwise it uses the profile and directory given.
 */
const genericBinding = (home: string | undefined, workspaceRoot: string, profileName: string | undefined) => {
	const bindings = CODING_HOSTS.map(host => scopedHandoffBinding(home, host, workspaceRoot, profileName, undefined)).filter(
		(binding): binding is NonNullable<typeof binding> => binding !== null
	);
	if (bindings.some(binding => binding.profileName !== bindings[0]!.profileName || binding.root !== bindings[0]!.root)) {
		throw new Error("Claude Code and Codex use different profiles for this workspace; pass --host claude-code or --host codex");
	}
	return bindings[0] ?? null;
};

/** What the runtime did with the hot-memory write, from the event response's actions. */
const hotWriteOutcome = (response: RuntimeLifecycleEventResponse | void): { saved: boolean | null; reason?: string } => {
	const actions = Array.isArray(response?.actions) ? response!.actions : null;
	if (!actions) return { saved: null };
	const write = actions.find(action => action?.type === "hot_write" && action.status !== "skipped");
	if (write) return { saved: true };
	const skipped = actions.find(action => action?.status === "skipped" && typeof action.reason === "string");
	return { saved: false, ...(skipped ? { reason: String(skipped.reason) } : {}) };
};

/**
 * Saves one explicit fact to hot continuity for the current project, so a later session (in any host) receives it.
 * Agents call this directly; it works out the host, project root, profile and session itself.
 */
export const rememberFromCli = async (argv: string[]): Promise<string> => {
	const { positionals, flags } = parseArgs(argv);
	const content = (typeof flags.content === "string" ? flags.content : positionals.join(" ")).trim();
	if (!content) throw new Error(`remember needs the text to save\n${rememberHelpLine}`);
	const typeFlag = typeof flags.type === "string" ? flags.type : typeof flags["entry-type"] === "string" ? flags["entry-type"] : "fact";
	if (!ENTRY_TYPES.includes(typeFlag as EntryType)) throw new Error(`--type must be one of ${ENTRY_TYPES.join(", ")}`);
	const home = typeof flags.home === "string" ? flags.home : undefined;
	const host = resolveHost(typeof flags.host === "string" ? flags.host : undefined, home);
	const workspaceRoot = importWorkspaceRoot(typeof flags["workspace-root"] === "string" ? flags["workspace-root"] : process.cwd());
	let response: RuntimeLifecycleEventResponse | void;
	let savedRoot: string;
	if (host === GENERIC_REMEMBER_RUNTIME) {
		// The event goes over HTTP to the daemon, whose environment may differ: resolve the profile here.
		const requestedProfile = resolveCrossheadProfile(typeof flags.profile === "string" ? flags.profile : undefined);
		const scoped = genericBinding(home, workspaceRoot, requestedProfile);
		savedRoot = scoped?.root ?? workspaceRoot;
		response = await new LocalRuntimeClient({ home }).emitEvent({
			runtime: GENERIC_REMEMBER_RUNTIME,
			profileName: scoped?.profileName ?? requestedProfile,
			workspaceId: scoped ? scopedWorkspaceId(scoped.root, undefined) : `repo:${savedRoot}`,
			sessionId: null,
			type: "operator.command",
			payload: { command: "remember", entryType: typeFlag, content, tags: [GENERIC_REMEMBER_RUNTIME, "explicit"] },
			metadata: { hostVersion: "crosshead-cli" },
		});
	} else {
		const profileName = typeof flags.profile === "string" ? flags.profile : undefined;
		const sessionId = host === "claude-code"
			? process.env.CLAUDE_CODE_SESSION_ID
			: process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID;
		const scoped = scopedHandoffBinding(home, host, workspaceRoot, profileName, undefined);
		savedRoot = scoped?.root ?? workspaceRoot;
		const request = {
			profileName: scoped?.profileName ?? profileName,
			workspaceRoot: savedRoot,
			workspaceId: scoped ? scopedWorkspaceId(scoped.root, undefined) : undefined,
			sessionId: sessionId || undefined,
			entryType: typeFlag as EntryType,
			content,
			tags: [host, "explicit"],
		};
		if (host === "claude-code") {
			const { ClaudeCodeRuntimeAdapter } = await import("../claude-code-adapter");
			const adapter = scoped
				? ClaudeCodeRuntimeAdapter.forWorkspace(scoped.home, scoped.hostHome, scoped.root, scoped.profileName, scoped.sourceExcerpts, scoped.legacyUnscoped, scoped.legacyBefore)
				: ClaudeCodeRuntimeAdapter.fromInstalled({ home });
			response = await adapter.remember(request);
		} else {
			const { CodexRuntimeAdapter } = await import("../codex-adapter");
			const adapter = scoped
				? CodexRuntimeAdapter.forWorkspace(scoped.home, scoped.hostHome, scoped.profileName, scoped.sourceExcerpts, scoped.legacyUnscoped, scoped.legacyBefore)
				: CodexRuntimeAdapter.fromInstalled({ home });
			response = await adapter.remember(request);
		}
	}
	const outcome = hotWriteOutcome(response);
	if (flags.json === true) {
		return JSON.stringify({
			remembered: outcome.saved !== false, host, entryType: typeFlag, workspaceRoot: savedRoot,
			...(outcome.saved === false ? { notSavedReason: outcome.reason ?? null } : {}),
		}, null, 2);
	}
	if (outcome.saved === false) {
		return `Not saved to hot memory for ${savedRoot}: ${outcome.reason ?? "the runtime skipped the write"}.`;
	}
	return host === GENERIC_REMEMBER_RUNTIME
		? `Remembered for ${savedRoot} (${typeFlag}). crosshead memory hot shows it, and new sessions in this project, in any host, will see it.`
		: `Remembered for ${savedRoot} (${typeFlag}). New ${host === "claude-code" ? "Claude Code" : "Codex"} and other host sessions in this project will see it.`;
};
