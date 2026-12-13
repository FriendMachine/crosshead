import path from "path";
import { parseArgs } from "./adapter-utils";
import { ensureHookRuntime } from "./hook-runtime";
import { recordHostActivity } from "./runtime-idle-update";
import { captureScope } from "./dream-capture";
import { hookTurnOwner } from "./hook-turn-owner";
import { loadProfile, resolveRuntimePaths } from "./runtime-persistence";
import { LocalRuntimeClient } from "./local-client";
import { loadNativeHostConfig, NativeHostRuntimeAdapter, type NativeHost, type NativeHostConfig } from "./native-host-adapter";

export const NATIVE_HOST_WARNING = "Crosshead continuity is unavailable for this turn. Do not assume saved memory was loaded or this turn was captured. Run crosshead doctor to diagnose.";
export type NativeHostTurn = { workspaceRoot: string; sessionId: string; turnId: string; prompt: string; profileName?: string; summary?: string; packId?: string | null };
export type NativeHostEvent = "prepare" | "complete" | "failed" | "compact-started" | "compact-completed";
export const dispatchNativeHostEvent = async (config: NativeHostConfig, event: NativeHostEvent, input: NativeHostTurn) => {
  if (!input || typeof input.workspaceRoot !== "string" || !path.isAbsolute(input.workspaceRoot) ||
    !input.sessionId || typeof input.sessionId !== "string" || input.sessionId.length > 512 ||
    !input.turnId || typeof input.turnId !== "string" || input.turnId.length > 512 || typeof input.prompt !== "string") throw new Error("Invalid host event");
  const paths = resolveRuntimePaths(config.runtimeHome);
  recordHostActivity(paths);
  // Antigravity tracks ownership in its conversation state. OpenCode and
  // Hermes reload the installed config on every event, even mid-turn.
  const owner = config.name === "agy" ? null : hookTurnOwner(paths, config.name, input.sessionId, input.turnId);
  if (event === "prepare") owner?.clear();
  await ensureHookRuntime(config.runtimeHome);
  const profileName = config.name === "agy" ? input.profileName ?? config.profileName : config.profileName;
  const status = await new LocalRuntimeClient({ home: config.runtimeHome, timeoutMs: 5_000 }).status(profileName);
  const mode = status.profile?.memoryMode;
  // A disabled or superseded turn is a terminal skip. Only transport
  // failures should keep OpenCode's delivery pending for the next idle event.
  if (mode === "off" || (config.name === "agy" && mode !== "auto" && mode !== "assist")) {
    owner?.clear();
    return { ok: true, skipped: true, contextText: "", packId: null };
  }
  const adapter = new NativeHostRuntimeAdapter(config);
  const base = { workspaceRoot: path.resolve(input.workspaceRoot), sessionId: input.sessionId, turnId: input.turnId, profileName };
  const profile = loadProfile(paths, profileName);
  if (!profile || profile.name !== profileName) throw new Error("Host profile is unavailable");
  const scope = captureScope(profile, base.workspaceRoot);
  if (event === "prepare") {
    const prepared = await adapter.prepareTurn({ ...base, prompt: input.prompt.slice(0, 8192) });
    owner?.begin(scope, input.turnId);
    return { ok: true, ...prepared };
  }
  if (owner && !owner.matches(scope, input.turnId)) return { ok: true, skipped: true };
  if (event === "compact-started" || event === "compact-completed") {
    await (event === "compact-started" ? adapter.compactStarted({ ...base, summary: "Host context compaction started" }) : adapter.compactCompleted({ ...base, summary: "Host context compaction completed" }));
  } else {
    const summary = typeof input.summary === "string" ? input.summary.slice(0, 16_384) : "";
    const request = { ...base, packId: input.packId, goal: input.prompt.slice(0, 8192), summary,
      transcript: [{ role: "user" as const, content: input.prompt.slice(0, 8192) }, { role: "assistant" as const, content: summary }] };
    if (event === "complete") {
      if (summary.trim()) await adapter.completeTurn({
	...request,
	eventId: config.name === "agy" ? `agy:${input.turnId}:completed` : undefined,
      });
    } else if (event === "failed") await adapter.failTurn(request);
    else throw new Error("Unknown host event");
    // Hermes can report a failed API call before a successful post_llm_call
    // for this turn. Retain the hash so only its original owner can recover.
    if (event !== "failed" || config.name !== "hermes") owner?.clear();
  }
  return { ok: true };
};

export const runNativeHostHook = async (): Promise<void> => {
  try {
    const { flags } = parseArgs(process.argv.slice(2));
    if (flags.host !== "hermes" && flags.host !== "opencode") throw new Error("Invalid host");
    const host: NativeHost = flags.host;
    const config = loadNativeHostConfig(host, typeof flags.home === "string" ? flags.home : undefined);
    let raw = "";
    for await (const chunk of process.stdin) { raw += chunk.toString(); if (Buffer.byteLength(raw) > 262_144) throw new Error("Host event too large"); }
    const { event, ...input } = JSON.parse(raw) as NativeHostTurn & { event: NativeHostEvent };
    process.stdout.write(JSON.stringify(await dispatchNativeHostEvent(config, event, input)) + "\n");
  } catch {
    // Do not echo provider errors, prompts, credentials, or memory to host logs.
    process.stderr.write("Crosshead plugin could not deliver a lifecycle event; run crosshead doctor.\n");
    process.stdout.write(JSON.stringify({ ok: false, contextText: NATIVE_HOST_WARNING }) + "\n");
    process.exitCode = 1;
  }
};
if (require.main === module) void runNativeHostHook();
