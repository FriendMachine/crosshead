import { resolveWorkspaceHookDispatch } from "./workspace-hook-dispatch";
import { ensureHookRuntime, reportHookFailure } from "./hook-runtime";
import { existsSync, readFileSync } from "fs";
import path from "path";

import { CodexRuntimeAdapter, codexHooksFileHasLegacyHooks, codexLegacyHooksFile, loadCodexAdapterConfig, resolveCodexHome } from "./codex-adapter";
import { pluginSetupHint } from "./host-hook-spec";
import {
  codexLoadedHome,
  decideHookDispatch,
  isPluginHookInvocation,
  normalizeHostHookMode,
  recordPluginInvocation,
  resolvePluginHostHome,
  writePluginSetupNotice,
} from "./host-plugin-mode";
import { compactContinuitySummary } from "./summary-compaction";
import { captureHotFinding } from "./hot-continuity";
import { claimSessionStartContext, releaseSessionStartContext, resetSessionDelivery } from "./hook-session-context";
import { hotSyncEnabled } from "./hot-sync-manager";
import { hookTurnOwner } from "./hook-turn-owner";
import { readLastAssistantMessage } from "./hook-transcript";
import { recordTokenUsageHook, tokenUsagePhase } from "./token-usage";
import { loadProfile, writeJsonFile } from "./runtime-persistence";
import { matchingStopTurn, recordWorkspaceHookStart, workspaceHookStateFile } from "./workspace-hooks";
import { assertSecureNodeRuntimeVersion } from "./node-runtime-version";

type HookTurnState = {
  sessionId: string | null;
  turnId: string | null;
  prompt: string | null;
  packId: string | null;
  workspaceRoot: string;
  workspaceId: string;
  lastContextReadAt: string | null;
  updatedAt: string;
};

type HookState = HookTurnState & {
  activeTurns: Record<string, HookTurnState>;
};

const parseArgs = (args: string[]): { positionals: string[]; flags: Record<string, string | boolean> } => {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (!value.startsWith("--")) {
      positionals.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = args[index + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
      continue;
    }
    flags[key] = next;
    index += 1;
  }
  return { positionals, flags };
};

const nowIso = (): string => new Date().toISOString();

const readJsonObject = (value: string): Record<string, unknown> | null => {
  if (value.trim().length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const readStdinJson = (override?: string): Record<string, unknown> | null => {
  if (typeof override === "string") {
    return readJsonObject(override);
  }
  if (process.stdin.isTTY) {
    return null;
  }
  try {
    return readJsonObject(readFileSync(0, "utf8"));
  } catch {
    return null;
  }
};

const defaultHookState = (workspaceRoot: string, workspaceId: string): HookState => ({
  sessionId: null,
  turnId: null,
  prompt: null,
  packId: null,
  workspaceRoot,
  workspaceId,
  lastContextReadAt: null,
  updatedAt: nowIso(),
  activeTurns: {},
});

const normalizeHookTurnState = (
  parsed: Partial<HookTurnState>,
  fallback: Pick<HookTurnState, "workspaceRoot" | "workspaceId" | "lastContextReadAt" | "updatedAt">
): HookTurnState => ({
  sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
  turnId: typeof parsed.turnId === "string" ? parsed.turnId : null,
  prompt: typeof parsed.prompt === "string" ? parsed.prompt : null,
  packId: typeof parsed.packId === "string" ? parsed.packId : null,
  workspaceRoot: typeof parsed.workspaceRoot === "string" ? parsed.workspaceRoot : fallback.workspaceRoot,
  workspaceId: typeof parsed.workspaceId === "string" ? parsed.workspaceId : fallback.workspaceId,
  lastContextReadAt:
    typeof parsed.lastContextReadAt === "string" ? parsed.lastContextReadAt : fallback.lastContextReadAt,
  updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : fallback.updatedAt,
});

const hookTurnKey = (sessionId: string | null, turnId: string | null): string | null =>
  sessionId || turnId ? `${sessionId ?? "-"}:${turnId ?? "-"}` : null;

const loadHookState = (filePath: string, workspaceRoot: string, workspaceId: string): HookState => {
  if (!existsSync(filePath)) {
    return defaultHookState(workspaceRoot, workspaceId);
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<HookState>;
    const parsedWorkspaceId = typeof parsed.workspaceId === "string" ? parsed.workspaceId : null;
    const topLevelMatchesWorkspace = parsedWorkspaceId === workspaceId;
    const fallback = {
      workspaceRoot,
      workspaceId,
      lastContextReadAt:
        topLevelMatchesWorkspace && typeof parsed.lastContextReadAt === "string" ? parsed.lastContextReadAt : null,
      updatedAt: topLevelMatchesWorkspace && typeof parsed.updatedAt === "string" ? parsed.updatedAt : nowIso(),
    };
    const base = topLevelMatchesWorkspace
      ? {
          ...normalizeHookTurnState(parsed, fallback),
          workspaceRoot,
          workspaceId,
        }
      : defaultHookState(workspaceRoot, workspaceId);
    const activeTurns: Record<string, HookTurnState> = {};
    const rawActiveTurns =
      parsed.activeTurns && typeof parsed.activeTurns === "object" && !Array.isArray(parsed.activeTurns)
        ? parsed.activeTurns
        : {};
    for (const [key, value] of Object.entries(rawActiveTurns)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        continue;
      }
      activeTurns[key] = normalizeHookTurnState(value as Partial<HookTurnState>, base);
    }
    return { ...base, activeTurns };
  } catch {
    return defaultHookState(workspaceRoot, workspaceId);
  }
};

const saveHookState = (stateFile: string, state: HookState): void => {
  writeJsonFile(stateFile, state);
};

const selectHookTurnState = (state: HookState, sessionId: string | null, turnId: string | null): HookTurnState => {
  const key = hookTurnKey(sessionId, turnId);
  const matchesWorkspace = (turn: HookTurnState): boolean => turn.workspaceId === state.workspaceId;
  if (key && state.activeTurns[key]) {
    return state.activeTurns[key];
  }
  const turns = Object.values(state.activeTurns);
  const sameWorkspaceTurns = turns.filter(matchesWorkspace);
  const matchByTurn =
    sameWorkspaceTurns.find((turn) => turn.turnId === turnId) ?? turns.find((turn) => turn.turnId === turnId);
  if (turnId && matchByTurn) {
    return matchByTurn;
  }
  const matchBySession =
    sameWorkspaceTurns.find((turn) => turn.sessionId === sessionId) ??
    turns.find((turn) => turn.sessionId === sessionId);
  if (sessionId && matchBySession) {
    return matchBySession;
  }
  const latestSameWorkspaceTurn = sameWorkspaceTurns
    .slice()
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    .at(-1);
  if (latestSameWorkspaceTurn) {
    return latestSameWorkspaceTurn;
  }
  return state;
};

const saveHookTurnState = (stateFile: string, state: HookState, turn: HookTurnState): void => {
  const activeTurns = { ...state.activeTurns };
  const key = hookTurnKey(turn.sessionId, turn.turnId);
  if (key) {
    activeTurns[key] = turn;
  }
  saveHookState(stateFile, { ...state, ...turn, activeTurns });
};

const clearHookTurnState = (
  stateFile: string,
  state: HookState,
  sessionId: string | null,
  turnId: string | null,
  fallback: Pick<HookTurnState, "workspaceRoot" | "workspaceId" | "lastContextReadAt">
): void => {
  const activeTurns = { ...state.activeTurns };
  const key = hookTurnKey(sessionId, turnId);
  if (key) {
    delete activeTurns[key];
  }
  const remaining = Object.values(activeTurns).sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
  const next = remaining.at(-1) ?? {
    sessionId: null,
    turnId: null,
    prompt: null,
    packId: null,
    workspaceRoot: fallback.workspaceRoot,
    workspaceId: fallback.workspaceId,
    lastContextReadAt: fallback.lastContextReadAt,
    updatedAt: nowIso(),
  };
  saveHookState(stateFile, { ...next, activeTurns });
};

const getNestedValue = (payload: Record<string, unknown> | null, dottedKey: string): unknown => {
  if (!payload) {
    return undefined;
  }
  let current: unknown = payload;
  for (const segment of dottedKey.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

const pickString = (payload: Record<string, unknown> | null, candidates: string[]): string | null => {
  for (const candidate of candidates) {
    const value = getNestedValue(payload, candidate);
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
};

const pickBoolean = (payload: Record<string, unknown> | null, candidates: string[]): boolean | null => {
  for (const candidate of candidates) {
    const value = getNestedValue(payload, candidate);
    if (typeof value === "boolean") {
      return value;
    }
  }
  return null;
};

const pickFlagString = (flags: Record<string, string | boolean>, candidates: string[]): string | null => {
  for (const candidate of candidates) {
    const value = flags[candidate];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
};

const pickEnvString = (candidates: string[]): string | null => {
  for (const candidate of candidates) {
    const canonical = candidate.replace(/^ONLYBOTS_/, "CROSSHEAD_");
    const value = process.env[canonical] ?? process.env[candidate];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
};

const resolvePathCandidate = (value: string): string => (path.isAbsolute(value) ? value : path.resolve(process.cwd(), value));

const resolveHookWorkspaceRoot = (
  payload: Record<string, unknown> | null,
  flags: Record<string, string | boolean>,
  useEnvironment = true
): string => {
  const candidate =
    pickFlagString(flags, ["workspace-root", "workspaceRoot"]) ??
    pickString(payload, [
      "workspace_root",
      "workspaceRoot",
      "workspace.root",
      "workspace.path",
      "cwd",
      "current_working_directory",
      "currentWorkingDirectory",
      "payload.workspace_root",
      "payload.workspaceRoot",
      "payload.cwd",
    ]) ??
    (useEnvironment ? pickEnvString(["ONLYBOTS_WORKSPACE_ROOT", "BENCH_WORKSPACE"]) : null);
  return candidate ? resolvePathCandidate(candidate) : process.cwd();
};

const resolveHookWorkspaceId = (
  payload: Record<string, unknown> | null,
  flags: Record<string, string | boolean>,
  workspaceRoot: string
): string => {
  return (
    pickFlagString(flags, ["workspace-id", "workspaceId"]) ??
    pickString(payload, [
      "workspace_id",
      "workspaceId",
      "workspace.id",
      "payload.workspace_id",
      "payload.workspaceId",
    ]) ??
    pickEnvString(["ONLYBOTS_WORKSPACE_ID"]) ??
    `repo:${workspaceRoot}`
  );
};

const pickCompactionTrigger = (payload: Record<string, unknown> | null): string | null =>
  pickString(payload, [
    "trigger",
    "compact_trigger",
    "compactTrigger",
    "compaction_trigger",
    "compactionTrigger",
    "source",
    "reason",
    "payload.trigger",
    "payload.source",
  ]);

const truncate = (value: string, maxLength: number): string =>
  value.length <= maxLength ? value : `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;

export const compactTurnSummary = compactContinuitySummary;

const buildTurnTranscript = (
	prompt: string | null,
	summary: string,
	failed: boolean
): Array<{ role: "user" | "assistant"; content: string }> => {
	if (prompt && !failed) {
		return [
			{ role: "user", content: prompt },
			{ role: "assistant", content: summary },
		];
	}
	if (prompt) {
		return [{ role: "user", content: prompt }];
	}
	if (failed) {
		return [];
	}
	return [{ role: "assistant", content: summary }];
};

const buildSyntheticSessionId = (): string => `codex-hook-session-${Date.now()}`;
const buildSyntheticTurnId = (): string => `codex-hook-turn-${Date.now()}`;

export const runOnlyBotsCodexHookCli = async (
  argv: string[] = process.argv.slice(2),
  stdinOverride?: string
): Promise<void> => {
	assertSecureNodeRuntimeVersion();
  const { positionals, flags } = parseArgs(argv);
  const eventName = positionals[0] ?? "help";
  const normalizedEventName = eventName.toLowerCase();
  const dispatch = resolveWorkspaceHookDispatch("codex", eventName, flags,
    () => readStdinJson(stdinOverride), payload => resolveHookWorkspaceRoot(payload, {}, false));
  if (!dispatch) return;
  const { paths, runtimeHome, payload, scoped, legacyUnscoped, isPostToolUse, isToolFailure } = dispatch;
  const viaPlugin = isPluginHookInvocation(flags);
  const hostHome = scoped?.binding.hostHome ??
    (typeof flags["codex-home"] === "string" ? flags["codex-home"] : viaPlugin ? resolvePluginHostHome("codex", runtimeHome) : undefined);
  const workspaceRoot = scoped?.root ?? resolveHookWorkspaceRoot(payload, flags);
  const workspaceId = scoped ? `repo:${workspaceRoot}` : resolveHookWorkspaceId(payload, flags, workspaceRoot);
  const allowEphemeralConfig =
    flags["allow-ephemeral-config"] === true ||
    flags["allow-ephemeral-config"] === "1" ||
    (process.env.CROSSHEAD_CODEX_ALLOW_EPHEMERAL_CONFIG ?? process.env.ONLYBOTS_CODEX_ALLOW_EPHEMERAL_CONFIG) === "1";
  let profileName = scoped?.binding.profile;
  let memoryOff = dispatch.memoryOff;
  const usagePhase = tokenUsagePhase(normalizedEventName);
  if (!scoped && eventName !== "help") {
    let installedConfig: ReturnType<typeof loadCodexAdapterConfig> | null = null;
    try {
      installedConfig = loadCodexAdapterConfig(runtimeHome, hostHome, { allowEphemeralConfig });
    } catch (error) {
      if (!viaPlugin) throw error;
    }
    if (!installedConfig) {
      // Plugin installed before setup: tell the user how to finish, never fail the session.
      if (normalizedEventName === "sessionstart" || normalizedEventName === "session_start") {
        writePluginSetupNotice(pluginSetupHint("codex"));
      }
      return;
    }
    profileName = installedConfig.profileName;
    memoryOff = loadProfile(paths, profileName)?.memoryMode === "off";
    if (memoryOff && !usagePhase) return;
    if (viaPlugin && !memoryOff) {
      // Proof that Codex runs (so the user trusted) the plugin hooks; migration waits for it.
      try {
        recordPluginInvocation(runtimeHome, "codex", typeof flags["plugin-version"] === "string" ? flags["plugin-version"] : null, codexLoadedHome(resolveCodexHome(hostHome)));
      } catch {
        // A receipt is diagnostic only; never fail the hook over it.
      }
    }
    // The hooks.json Codex loaded: an installer hook names it with --codex-home;
    // the plugin launcher passes the CODEX_HOME Codex ran with.
    const loadedHooksFile = codexLegacyHooksFile(
      viaPlugin ? codexLoadedHome(resolveCodexHome(hostHome)) : resolveCodexHome(hostHome)
    );
    const decision = decideHookDispatch({
      viaPlugin,
      mode: normalizeHostHookMode(installedConfig.hookMode),
      legacyHooksPresent: () => codexHooksFileHasLegacyHooks(loadedHooksFile, runtimeHome, {
        event: eventName,
        matcherValue: normalizedEventName.replace(/_/g, "") === "sessionstart" ? pickString(payload, ["source", "payload.source"]) ?? undefined : isPostToolUse ? pickString(payload, ["tool_name", "toolName"]) ?? undefined : pickCompactionTrigger(payload) ?? undefined,
      }),
    });
    if (decision === "skip-duplicate") return;
  }
  const payloadSession = pickString(payload, ["session_id", "sessionId", "session.id", "conversation_id", "conversationId"]);
  if (usagePhase === "start" && payloadSession) hookTurnOwner(paths, "codex", payloadSession).clear();
  if (usagePhase && profileName) {
    await recordTokenUsageHook({
      phase: usagePhase,
      paths, profileName, host: "codex", hostHome: resolveCodexHome(hostHome), workspace: workspaceId,
      session: pickString(payload, ["session_id", "sessionId", "session.id", "conversation_id", "conversationId"]),
      file: pickString(payload, ["transcript_path", "transcriptPath", "conversation_path", "conversationPath"]),
      prompt: pickString(payload, ["prompt", "goal", "user_prompt", "userPrompt"]),
    });
  }
  if (memoryOff) return;
  const adapter = scoped
    ? CodexRuntimeAdapter.forWorkspace(runtimeHome, scoped.binding.hostHome, scoped.binding.profile, scoped.binding.sourceExcerpts, legacyUnscoped, scoped.binding.legacyBefore)
    : CodexRuntimeAdapter.fromInstalled({
		home: runtimeHome,
		hostHome,
		allowEphemeralConfig,
      });

  if (eventName === "help") {
    process.stdout.write(
      "crosshead-codex-hook <SessionStart|PreCompact|PostCompact|UserPromptSubmit|PostToolUse|PostToolUseFailure|Stop> [--home <path>] [--codex-home <path>]\n"
    );
    return;
  }

  if (["sessionstart", "session_start", "precompact", "pre_compact", "postcompact", "post_compact", "userpromptsubmit", "user_prompt_submit", "stop"].includes(normalizedEventName)) {
    await ensureHookRuntime(runtimeHome);
  }

  const profile = profileName && loadProfile(paths, profileName);
  if (!profile || profile.name !== profileName) return;
  const stateFile = workspaceHookStateFile(paths, scoped?.binding, "codex", workspaceRoot, profile);
  const state = loadHookState(stateFile, workspaceRoot, workspaceId);

  const owns = (turn: HookTurnState) => !!turn.sessionId &&
    hookTurnOwner(paths, "codex", turn.sessionId).matches(stateFile, turn.turnId);
  if (isPostToolUse) {
    const sessionId = payloadSession ?? state.sessionId ?? null;
    const toolName = pickString(payload, ["tool_name", "toolName"]);
    if (!sessionId || !toolName) return;
    // The payload may carry no turn id. Attach to the session's most recently
    // started turn, never to an older one that a killed session left open.
    const requestedTurnId = pickString(payload, ["turn_id", "turnId"]) ?? null;
    const turnState = matchingStopTurn(state, sessionId, requestedTurnId);
    if (!turnState || !owns(turnState)) return;
    const record = payload as Record<string, unknown>;
    await ensureHookRuntime(runtimeHome);
    await adapter.recordToolEvidence({
      workspaceRoot: turnState.workspaceRoot,
      workspaceId: turnState.workspaceId,
      sessionId,
      turnId: turnState.turnId,
      goal: turnState.prompt,
      transcriptPath: pickString(payload, ["transcript_path", "transcriptPath", "conversation_path", "conversationPath"]),
      since: turnState.lastContextReadAt,
      toolName,
      toolInput: record.tool_input ?? record.toolInput,
      toolResponse: record.tool_response ?? record.toolResponse ?? record.tool_output ?? record.toolOutput ?? record.error,
      failed: isToolFailure,
    });
    if (!isToolFailure && /^(?:Bash|shell|shell_command|exec_command|Write|Edit|MultiEdit|apply_patch)$/.test(toolName)) {
      const warning = await adapter.reviewPatch(turnState.workspaceId);
      if (warning) process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PostToolUse",additionalContext:warning}}));
    }
    return;
  }

  if (normalizedEventName === "sessionstart" || normalizedEventName === "session_start") {
    const sessionId =
      pickString(payload, ["session_id", "sessionId", "session.id", "conversation_id", "conversationId"]) ??
      state.sessionId ??
      buildSyntheticSessionId();
    // A reused session id after a start or clear holds none of what it recorded (forks get a new
    // id). A resumed session does: the host replays its transcript, injected context included.
    if (pickString(payload, ["source", "payload.source"]) !== "resume") resetSessionDelivery(runtimeHome, "codex", { sessionId });
    await adapter.sessionStarted({
      workspaceRoot,
      workspaceId,
      sessionId,
      hostHome,
      hostVersion: pickString(payload, ["codex_version", "codexVersion", "client.version"]) ?? "codex-hook",
    });
    if (scoped) {
      try {
		recordWorkspaceHookStart(paths, scoped.binding, workspaceRoot, pickString(payload, ["source", "payload.source"]));
      } catch { /* Diagnostics must not interrupt the host session. */ }
    }
    saveHookState(stateFile, {
      ...state,
      sessionId,
      workspaceRoot,
      workspaceId,
      updatedAt: nowIso(),
    });
		process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
		return;
	}

	// A host can compact between turns. Emit only the lifecycle boundary,
	// never a prompt, transcript or tool evidence from an unmatched turn.
	const compactEvent = normalizedEventName.replace(/_/g, "");
	if ((compactEvent === "precompact" || compactEvent === "postcompact") && payloadSession &&
	    !pickString(payload, ["turn_id", "turnId"]) && !hookTurnOwner(paths, "codex", payloadSession).present()) {
		const boundary = { workspaceRoot, workspaceId, hostHome, sessionId: payloadSession };
		if (compactEvent === "precompact") {
			resetSessionDelivery(runtimeHome, "codex", { sessionId: payloadSession });
			await adapter.compactStarted({ ...boundary, summary: "Host context compaction started" });
		} else {
			releaseSessionStartContext(runtimeHome, "codex", workspaceId);
			await adapter.compactCompleted({ ...boundary, summary: "Host context compaction completed" });
		}
		return;
	}

	if (normalizedEventName === "precompact" || normalizedEventName === "pre_compact") {
		const turnState = matchingStopTurn(state, payloadSession, pickString(payload, ["turn_id", "turnId"]));
		if (!turnState || !turnState.sessionId || !owns(turnState)) return;
		const { sessionId, turnId } = turnState;
		resetSessionDelivery(runtimeHome, "codex", { sessionId });
    const turnWorkspaceRoot = turnState.workspaceRoot;
		const trigger = pickCompactionTrigger(payload);
		const prompt = turnState.prompt ?? pickString(payload, ["prompt", "goal", "user_prompt", "userPrompt"]);
		await adapter.compactStarted({
			workspaceRoot: turnWorkspaceRoot,
			workspaceId: turnState.workspaceId,
			sessionId,
			turnId,
			trigger,
			hostHome,
			hostVersion: pickString(payload, ["codex_version", "codexVersion", "client.version"]) ?? "codex-hook",
			summary: trigger ? `Codex pre-compact checkpoint (${trigger}).` : "Codex pre-compact checkpoint.",
			payload: {
				hookEventName: "PreCompact",
				goal: prompt,
				taskEvidence: await adapter.captureTaskEvidence(pickString(payload, ["transcript_path", "transcriptPath", "conversation_path", "conversationPath"]), sessionId, turnWorkspaceRoot, turnState.lastContextReadAt, prompt),
			},
		});
		saveHookTurnState(stateFile, state, {
			...turnState,
			sessionId,
			turnId,
			prompt,
			workspaceRoot: turnWorkspaceRoot,
			workspaceId: turnState.workspaceId,
			updatedAt: nowIso(),
		});
		process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
		return;
	}

	if (normalizedEventName === "postcompact" || normalizedEventName === "post_compact") {
		const turnState = matchingStopTurn(state, payloadSession, pickString(payload, ["turn_id", "turnId"]));
		if (!turnState || !turnState.sessionId || !owns(turnState)) return;
		const { sessionId, turnId } = turnState;
		releaseSessionStartContext(runtimeHome, "codex", workspaceId);
    const turnWorkspaceRoot = turnState.workspaceRoot;
		const trigger = pickCompactionTrigger(payload);
		const prompt = turnState.prompt ?? pickString(payload, ["prompt", "goal", "user_prompt", "userPrompt"]);
		await adapter.compactCompleted({
			workspaceRoot: turnWorkspaceRoot,
			workspaceId: turnState.workspaceId,
			sessionId,
			turnId,
			trigger,
			hostHome,
			hostVersion: pickString(payload, ["codex_version", "codexVersion", "client.version"]) ?? "codex-hook",
			summary: trigger ? `Codex post-compact sync (${trigger}).` : "Codex post-compact sync.",
			payload: {
				hookEventName: "PostCompact",
				goal: prompt,
			},
		});
		saveHookTurnState(stateFile, state, {
			...turnState,
			sessionId,
			turnId,
      prompt,
      workspaceRoot: turnWorkspaceRoot,
      workspaceId: turnState.workspaceId,
      updatedAt: nowIso(),
    });
    process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
    return;
  }

  if (normalizedEventName === "userpromptsubmit" || normalizedEventName === "user_prompt_submit") {
    const hookObservedAt = nowIso();
    const sessionId =
      pickString(payload, ["session_id", "sessionId", "session.id", "conversation_id", "conversationId"]) ??
      state.sessionId ??
      buildSyntheticSessionId();
    const prompt = pickString(payload, [
      "prompt",
      "text",
      "message",
      "user_prompt",
      "userPrompt",
      "input",
      "payload.prompt",
      "payload.text",
    ]);
    const turnId =
      pickString(payload, ["turn_id", "turnId", "event_id", "eventId", "id", "message_id", "messageId"]) ??
      buildSyntheticTurnId();
    const prior = selectHookTurnState(state, sessionId, turnId);
    const turnState = prior.workspaceId === workspaceId && prior.sessionId === sessionId
      ? prior : defaultHookState(workspaceRoot, workspaceId);
    const turnWorkspaceRoot = turnState.workspaceRoot;
    const rememberTurn = (packId: string | null) => saveHookTurnState(stateFile, loadHookState(stateFile, workspaceRoot, workspaceId), {
      sessionId, turnId, prompt, packId, workspaceRoot: turnWorkspaceRoot, workspaceId: turnState.workspaceId,
      lastContextReadAt: hookObservedAt, updatedAt: hookObservedAt,
    });
    const owner = hookTurnOwner(paths, "codex", sessionId);
    owner.begin(stateFile, turnId);
    // Legacy session startup reads hosted memory synchronously. An outage
    // must not orphan a prompt we actually observed before its Stop arrives.
    if (!hotSyncEnabled()) rememberTurn(null);
    if (!turnState.sessionId || turnState.sessionId !== sessionId) {
      await adapter.sessionStarted({
        workspaceRoot: turnWorkspaceRoot,
        workspaceId: turnState.workspaceId,
        sessionId,
		hostHome,
        hostVersion: pickString(payload, ["codex_version", "codexVersion", "client.version"]) ?? "codex-hook",
      });
    }
    const prepared = await adapter.prepareTurn({
      workspaceRoot: turnWorkspaceRoot,
      workspaceId: turnState.workspaceId,
      sessionId,
      turnId,
      prompt: prompt ?? "",
      hostHome,
      hostVersion: pickString(payload, ["codex_version", "codexVersion", "client.version"]) ?? "codex-hook",
      hookObservedAt,
      previousContextReadAt: turnState.lastContextReadAt,
      // A blank prompt gets no context, so it must not use up the session-start delivery.
      sessionStart: (prompt ?? "").trim() ? claimSessionStartContext(runtimeHome, "codex", turnState.workspaceId, sessionId) : false,
      transcript: prompt ? [{ role: "user", content: prompt }] : [],
    });
    if (owner.matches(stateFile, turnId) && (hotSyncEnabled() || prepared.packId)) rememberTurn(prepared.packId);
    process.stdout.write(
      `${JSON.stringify({
        continue: true,
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: prepared.contextText,
        },
      })}\n`
    );
    return;
  }

  if (normalizedEventName === "stop") {
    const requestedSessionId = pickString(payload, ["session_id", "sessionId", "session.id", "conversation_id", "conversationId"]);
    const requestedTurnId = pickString(payload, ["turn_id", "turnId"]);
    const turnState = matchingStopTurn(state, requestedSessionId, requestedTurnId);
    if (!turnState || !owns(turnState)) {
      process.stdout.write(JSON.stringify({ continue: true }) + "\n");
      return;
    }
    const sessionId = turnState.sessionId ?? requestedSessionId ?? buildSyntheticSessionId();
    const turnId = turnState.turnId ?? requestedTurnId ?? buildSyntheticTurnId();
    const turnWorkspaceRoot = turnState.workspaceRoot;
    const prompt = turnState.prompt ?? null;
    const packId = turnState.packId ?? null;
    // Stop is terminal. Consume the matched state before asynchronous delivery
    // so a failed request cannot expose this turn to compaction or a replay.
    hookTurnOwner(paths, "codex", sessionId).clear();
    clearHookTurnState(stateFile, loadHookState(stateFile, workspaceRoot, workspaceId), sessionId, turnId, {
      workspaceRoot,
      workspaceId: turnState.workspaceId,
      lastContextReadAt: turnState.lastContextReadAt,
    });
    const failed =
      pickBoolean(payload, ["failed", "failure", "error", "is_error", "isError"]) ??
      (() => {
        const success = pickBoolean(payload, ["success", "ok"]);
        return success === null ? false : !success;
      })();
    const explicitSummarySource =
      pickString(payload, [
        "summary",
        "error",
        "failure_reason",
        "failureReason",
        "last_assistant_message",
        "last_agent_message",
        "output_text",
        "outputText",
        "lastAssistantMessage",
        "lastAgentMessage",
        "assistant_response",
        "assistantResponse",
        "message",
        "result",
      ]) ??
      readLastAssistantMessage(
	pickString(payload, ["transcript_path", "transcriptPath", "conversation_path", "conversationPath"]), sessionId, turnState.lastContextReadAt
      ) ??
      "";
    const summary =
      explicitSummarySource.length > 0
	? captureHotFinding(explicitSummarySource)
        : prompt
          ? failed
            ? `Codex failed a hooked turn after: ${truncate(prompt, 180)}`
            : `Codex completed a hooked turn after: ${truncate(prompt, 180)}`
          : failed
            ? `Codex failed a hooked turn.`
            : `Codex completed a hooked turn.`;
    const taskEvidence = await adapter.captureTaskEvidence(
      pickString(payload, ["transcript_path", "transcriptPath", "conversation_path", "conversationPath"]),
      sessionId, turnWorkspaceRoot, turnState.lastContextReadAt, prompt
    );
    const transcript = buildTurnTranscript(prompt, summary, failed);
    const hostVersion = pickString(payload, ["codex_version", "codexVersion", "client.version"]) ?? "codex-hook";
    if (failed) {
      await adapter.failTurn({
        workspaceRoot: turnWorkspaceRoot,
        workspaceId: turnState.workspaceId,
        sessionId,
        turnId,
        packId,
        goal: prompt ?? undefined,
        summary,
		hostHome,
        hostVersion,
        transcript,
	taskEvidence,
      });
    } else {
      await adapter.completeTurn({
        workspaceRoot: turnWorkspaceRoot,
        workspaceId: turnState.workspaceId,
        sessionId,
        turnId,
        packId,
        goal: prompt ?? undefined,
        summary,
		hostHome,
        hostVersion,
        transcript,
	taskEvidence,
      });
    }
    const sessionSummary =
      pickString(payload, ["session_summary", "sessionSummary", "stop_reason", "stopReason"]) ??
      (explicitSummarySource.length > 0
        ? summary
        : prompt
        ? failed
          ? `Codex session ended after a failed turn for: ${truncate(prompt, 180)}`
          : `Codex session ended after: ${truncate(prompt, 180)}`
        : `Codex session ended.`);
    await adapter.sessionEnded({
      workspaceRoot: turnWorkspaceRoot,
      workspaceId: turnState.workspaceId,
      sessionId,
      turnId,
      packId,
      goal: prompt ?? undefined,
      summary: sessionSummary,
      hostHome,
      hostVersion,
      taskSucceeded: !failed,
      transcript,
      taskEvidence,
    });
    process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
    return;
  }

  throw new Error(`Unsupported crosshead-codex-hook event: ${eventName}`);
};

if (require.main === module) {
  runOnlyBotsCodexHookCli().catch((error) => {
    reportHookFailure("codex", process.argv[2], error);
    process.exit(0);
  });
}
