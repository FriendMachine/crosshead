import { importWorkspaceRoot, scopedHandoffBinding, scopedWorkspaceId } from "./handoff";
import { parseArgs } from "../local-runtime";
import { LocalRuntimeClient } from "../local-client";
import { listAdapterRecords, loadAdapterRecord, loadRuntimeConfig, resolveRuntimePaths } from "../runtime-persistence";
import { resolveClaudeCodeHostHome, resolveCodexHostHome, resolveCrossheadProfile } from "../runtime-env";
import { readWorkspaceHookPolicy } from "../workspace-hooks";
import type { RuntimeLifecycleEventResponse } from "../lifecycle-engine";

export const rememberHelpLine =
	'crosshead remember "<text>" [--type fact|commitment|correction|pattern] [--host claude-code|codex|none] [--workspace-root <path>] [--profile <name>] [--home <path>]';

const ENTRY_TYPES = ["fact", "commitment", "correction", "pattern"] as const;
type EntryType = (typeof ENTRY_TYPES)[number];

/**
 * The runtime id that an agent with no coding-host adapter saves under (quickstart --adapter none,
 * or --host none). Hot memory is partitioned by runtime and workspace, and every host's sessions in
 * the same project, runtime home and profile read all partitions, so a memory saved here reaches
 * Claude Code, Codex and the other hosts there as well.
 */
export const GENERIC_REMEMBER_RUNTIME = "generic";

type CodingHost = "claude-code" | "codex";
type RememberHost = CodingHost | typeof GENERIC_REMEMBER_RUNTIME;
const CODING_HOSTS: readonly CodingHost[] = ["claude-code", "codex"];
const HOST_LABEL: Record<CodingHost, string> = { "claude-code": "Claude Code", codex: "Codex" };

/** The runtime home and profile a host's installed adapter config records. */
type InstalledHostConfig = { runtimeHome: string; profileName: string | null };

/**
 * The adapter config Crosshead keeps in the host's own home (~/.claude or $CLAUDE_CONFIG_DIR,
 * ~/.codex or $CODEX_HOME). It records the runtime home the adapter was installed into, which may
 * differ from the one this process resolves: the `crosshead` on PATH can export another
 * CROSSHEAD_HOME. Only an explicit --home overrides it, as it does for the adapter itself.
 * `null` when it is not installed; `"unreadable"` when the file exists but cannot be used, so the
 * host still counts as set up and the adapter reports the problem if it is chosen.
 */
const loadInstalledHostConfig = async (host: CodingHost, homeFlag: string | undefined): Promise<InstalledHostConfig | "unreadable" | null> => {
	try {
		const config = host === "claude-code"
			? (await import("../claude-code-adapter")).loadClaudeCodeAdapterConfig(homeFlag)
			: (await import("../codex-adapter")).loadCodexAdapterConfig(homeFlag);
		return { runtimeHome: config.runtimeHome, profileName: config.profileName ?? null };
	} catch (error) {
		return error instanceof Error && /adapter is not installed/.test(error.message) ? null : "unreadable";
	}
};

type HostSetup = { host: CodingHost; configured: boolean; installed: InstalledHostConfig | null };

/**
 * Whether Crosshead manages a coding host for this command: its adapter config loads from the host's
 * home, or this runtime home has its adapter record or a workspace binding for it.
 */
const hostSetup = async (host: CodingHost, homeFlag: string | undefined): Promise<HostSetup> => {
	const installed = await loadInstalledHostConfig(host, homeFlag);
	if (installed) return { host, configured: true, installed: installed === "unreadable" ? null : installed };
	const paths = resolveRuntimePaths(homeFlag);
	if (loadAdapterRecord(paths, host)) return { host, configured: true, installed: null };
	try {
		return { host, configured: readWorkspaceHookPolicy(paths)?.bindings.some(binding => binding.host === host) ?? false, installed: null };
	} catch {
		return { host, configured: false, installed: null };
	}
};

/** "--host codex, or --host none" */
const hostChoices = (configured: CodingHost[]): string =>
	configured.length === 0 ? "--host none" : `${configured.map(host => `--host ${host}`).join(" or ")}, or --host none`;

/**
 * The host this command runs under, when no --host is given:
 *
 * - A Claude Code session (CLAUDE_CODE_SESSION_ID or CLAUDECODE) or Codex session (CODEX_THREAD_ID or
 *   CODEX_SESSION_ID) selects that host if Crosshead manages it. If it does not, the command stops
 *   and asks for --host: an agent set up with --adapter none can be launched from such a shell, but
 *   so can a host whose adapter lives elsewhere, and a silent generic save would land where that
 *   session never reads it.
 * - Both a Claude Code and a Codex session in the environment: one host was started from the other's
 *   shell, and each passes its variables to the other. The environment cannot show which one is
 *   running this command, so the command asks for --host rather than guessing.
 * - CODEX_HOME alone is where Codex keeps its config, set in any shell where Codex is installed. It
 *   selects Codex only where Codex is set up and no session variable is present; otherwise it is ignored.
 * - With no session: if a Claude Code or Codex adapter is set up, ask which. If another adapter
 *   (Pi, OMP, Hermes, OpenCode, agy) is set up, ask for an explicit --host none, because those
 *   adapters save under their own profile. Only when no adapter of any kind is set up is the
 *   generic runtime the default.
 */
const resolveHost = async (flag: string | undefined, homeFlag: string | undefined): Promise<{ host: RememberHost; setup?: HostSetup }> => {
	if (flag === "claude-code" || flag === "codex") return { host: flag, setup: await hostSetup(flag, homeFlag) };
	if (flag === "none" || flag === GENERIC_REMEMBER_RUNTIME) return { host: GENERIC_REMEMBER_RUNTIME };
	if (flag) throw new Error("--host must be claude-code, codex or none");
	const setups = await Promise.all(CODING_HOSTS.map(host => hostSetup(host, homeFlag)));
	const configured = setups.filter(setup => setup.configured).map(setup => setup.host);
	const setupOf = (host: CodingHost) => setups.find(setup => setup.host === host)!;
	const sessions = CODING_HOSTS.filter(host => host === "claude-code"
		? Boolean(process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDECODE)
		: Boolean(process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID));
	const runtimeHome = resolveRuntimePaths(homeFlag).home;
	if (sessions.length === 2) {
		throw new Error(
			`Both Claude Code and Codex session variables are set (one host was started from the other), so it is unclear which session this is; pass ${hostChoices(configured)}`
		);
	}
	if (sessions.length === 1) {
		const session = sessions[0]!;
		if (configured.includes(session)) return { host: session, setup: setupOf(session) };
		const hostHome = session === "claude-code" ? resolveClaudeCodeHostHome() : resolveCodexHostHome();
		throw new Error(
			`This is a ${HOST_LABEL[session]} session, but Crosshead does not manage ${HOST_LABEL[session]} here (no adapter config in ${hostHome}, and no adapter or workspace binding in runtime home ${runtimeHome}). ` +
			`Pass ${hostChoices(configured)}; --host none saves under the generic runtime in ${runtimeHome}, which that session does not read unless it uses the same runtime home and profile`
		);
	}
	if (process.env.CODEX_HOME && configured.includes("codex")) return { host: "codex", setup: setupOf("codex") };
	if (configured.length > 0) {
		throw new Error(`Could not tell whether this is Claude Code or Codex; pass ${hostChoices(configured)} to save it for an agent without a coding host`);
	}
	const others = listAdapterRecords(resolveRuntimePaths(homeFlag)).filter(record => record && !CODING_HOSTS.includes(record.name as CodingHost));
	if (others.length > 0) {
		const described = others.map(record => `${record.name} (profile ${record.profileName ?? "default"})`).join(", ");
		const profiles = [...new Set(others.map(record => record.profileName).filter((name): name is string => Boolean(name)))];
		throw new Error(
			`Runtime home ${runtimeHome} has the ${described} adapter${others.length > 1 ? "s" : ""}, which remember cannot save through. ` +
			`Pass --host none to save under the generic runtime${profiles.length > 0 ? `, with ${profiles.map(name => `--profile ${name}`).join(" or ")} to use that adapter's profile` : ""}`
		);
	}
	return { host: GENERIC_REMEMBER_RUNTIME };
};

/**
 * A generic save follows the project's Claude Code or Codex binding when it has one, so the memory
 * lands in the profile and root those sessions read. Otherwise it uses the profile and directory given.
 */
export const genericBinding = (home: string | undefined, workspaceRoot: string, profileName: string | undefined) => {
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

/** The profile the daemon uses when the event names none: the runtime home's default. */
const effectiveProfile = (runtimeHome: string, profileName: string | null | undefined): string => {
	if (profileName) return profileName;
	try {
		return loadRuntimeConfig(resolveRuntimePaths(runtimeHome)).defaultProfile ?? "default";
	} catch {
		return "default";
	}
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
	const { host, setup } = await resolveHost(typeof flags.host === "string" ? flags.host : undefined, home);
	const workspaceRoot = importWorkspaceRoot(typeof flags["workspace-root"] === "string" ? flags["workspace-root"] : process.cwd());
	let response: RuntimeLifecycleEventResponse | void;
	let savedRoot: string;
	let runtimeHome: string;
	let profileName: string;
	if (host === GENERIC_REMEMBER_RUNTIME) {
		// The event goes over HTTP to the daemon, whose environment may differ: resolve the profile here.
		const requestedProfile = resolveCrossheadProfile(typeof flags.profile === "string" ? flags.profile : undefined);
		const scoped = genericBinding(home, workspaceRoot, requestedProfile);
		savedRoot = scoped?.root ?? workspaceRoot;
		runtimeHome = scoped?.home ?? resolveRuntimePaths(home).home;
		profileName = effectiveProfile(runtimeHome, scoped?.profileName ?? requestedProfile);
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
		const profileFlag = typeof flags.profile === "string" ? flags.profile : undefined;
		const sessionId = host === "claude-code"
			? process.env.CLAUDE_CODE_SESSION_ID
			: process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID;
		const scoped = scopedHandoffBinding(home, host, workspaceRoot, profileFlag, undefined);
		savedRoot = scoped?.root ?? workspaceRoot;
		// Without a project binding the installed adapter is used, with the runtime home and profile its
		// config records (an explicit --home or --profile still wins, as it does for the adapter).
		runtimeHome = scoped?.home ?? setup?.installed?.runtimeHome ?? resolveRuntimePaths(home).home;
		profileName = effectiveProfile(runtimeHome, scoped?.profileName ?? profileFlag ?? setup?.installed?.profileName);
		const request = {
			profileName: scoped?.profileName ?? profileFlag,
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
			remembered: outcome.saved !== false, host, runtime: host, runtimeHome, profileName, entryType: typeFlag, workspaceRoot: savedRoot,
			...(outcome.saved === false ? { notSavedReason: outcome.reason ?? null } : {}),
		}, null, 2);
	}
	if (outcome.saved === false) {
		return `Not saved to hot memory for ${savedRoot}: ${outcome.reason ?? "the runtime skipped the write"}.`;
	}
	const where = `runtime ${host}, profile ${profileName}, runtime home ${runtimeHome}`;
	return host === GENERIC_REMEMBER_RUNTIME
		? `Remembered for ${savedRoot} (${typeFlag}; ${where}). crosshead memory hot shows it, and new sessions in this project that use this runtime home and profile, in any host, will see it.`
		: `Remembered for ${savedRoot} (${typeFlag}; ${where}). New ${HOST_LABEL[host]} and other host sessions in this project that use this runtime home and profile will see it.`;
};
