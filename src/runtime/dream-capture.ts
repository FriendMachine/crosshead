import { encryptedHotSyncRequired } from "./hot-sync-privacy";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { archivePackId } from "./archive-recall";
import { assertManagedFilePath } from "./adapter-utils";
import type { ContinuityGovernorState } from "./continuity-governor";
import { buildRuntimeContinuityOutcome, type RuntimeContinuityOutcomeEvent } from "./continuity-outcomes";
import { automaticHotWritesEnabled } from "./continuity-policy";
import { hotSyncEnabled, type HotSyncManager } from "./hot-sync-manager";
import type { RuntimeLifecycleProfile } from "./lifecycle-engine";
import { isLocalOnlyRuntimeProfile } from "./local-hot-memory";
import { sanitizeLogValue, writeJsonFile } from "./runtime-persistence";

const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const captureScope = (profile: RuntimeLifecycleProfile, workspaceId: string) =>
  digest([profile.apiBase, profile.npub, profile.name, workspaceId]);

const preferenceFile = (stateDir: string, scope: string) => path.join(stateDir, "dream-capture", scope + ".json");

export function setDreamCapture(
  stateDir: string, profile: RuntimeLifecycleProfile, workspaceId: string, governor: ContinuityGovernorState, enabled: boolean
) {
  if (enabled) {
    if (!isLocalOnlyRuntimeProfile(profile) && encryptedHotSyncRequired(stateDir,profile))
      throw new Error("Encrypted hot sync disables automatic archive uploads.");
    const blocker = dreamCaptureBlocker(profile, governor);
    if (blocker) throw new Error(blocker);
    if (dreamCaptureDecision(stateDir, profile, workspaceId, governor).grant) return;
  }
  const scope = captureScope(profile, workspaceId);
  const file = preferenceFile(stateDir, scope);
  assertManagedFilePath(file, stateDir);
  // Revoking and then enabling must never revive work queued under the old consent.
  writeJsonFile(file, { scope, enabled, generation: randomUUID() });
}

export type DreamCaptureGrant = {
  scope: string;
  generation: string;
  mode: RuntimeLifecycleProfile["memoryMode"];
  explicit: boolean;
};

export function sameDreamCaptureGrant(left?: DreamCaptureGrant | null, right?: DreamCaptureGrant | null) {
  if (!left || !right) return left === right;
  return left.scope === right.scope && left.mode === right.mode &&
    left.generation === right.generation && left.explicit === right.explicit;
}

function dreamCaptureBlocker(profile: RuntimeLifecycleProfile, governor: ContinuityGovernorState, explicit = false) {
  if (!hotSyncEnabled()) return "The legacy hosted pack path is active.";
  if (isLocalOnlyRuntimeProfile(profile)) return "A hosted profile is required.";
  const mode = profile.memoryMode;
  if (mode !== "assist" && mode !== "auto") return "Memory mode " + mode + " disables automatic capture.";
  if (!profile.features.coldSync) return "Cold sync is disabled.";
  if (governor.invalidConfiguration) return "Invalid continuity policy or governor configuration.";
  if (governor.paused) return "Continuity is paused.";
  const policy = governor.effectivePolicy;
  if (!automaticHotWritesEnabled(policy) || !governor.memoryScope.includeHotMemory || !governor.memoryScope.includeWarmMemory || !governor.memoryScope.includeColdMemory)
    return "Continuity policy excludes hot, warm or cold memory.";
  if (!explicit && policy.memory.writeThreshold !== "auto") return "Continuity policy restricts automatic durable writes.";
  const budget = policy.governance.budgetCeilings;
  if (budget.maxColdItemsPerBatch <= 0 || budget.maxBudgetSats <= 0) return "Cold ingest budget is zero.";

  return null;
}

export function dreamCaptureDecision(
  stateDir: string, profile: RuntimeLifecycleProfile, workspaceId: string | null,
  governor: ContinuityGovernorState, explicit = false
): { grant: DreamCaptureGrant | null; reason: string; canEnable?: boolean } {
  const blocked = (reason: string, canEnable = false) => ({ grant: null, reason, canEnable });
  const mode = profile.memoryMode;
  if (!isLocalOnlyRuntimeProfile(profile) && encryptedHotSyncRequired(stateDir,profile))
    return blocked("Encrypted hot sync disables automatic archive uploads.");
  const reason = dreamCaptureBlocker(profile, governor, explicit);
  if (reason) return blocked(reason);
  if (!workspaceId) return blocked("A workspace is required.");
  const scope = captureScope(profile, workspaceId);
  const file = preferenceFile(stateDir, scope);
  let generation = "default";
  try {
    assertManagedFilePath(file, stateDir);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved?.scope !== scope || typeof saved.generation !== "string" || typeof saved.enabled !== "boolean")
      return blocked("Invalid local dream capture preference.");
    if (!saved.enabled) return blocked("Dream capture is disabled for this workspace and profile.", true);
    generation = saved.generation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return blocked("Cannot verify the local dream capture preference.");
    if (mode === "assist" && !explicit) return blocked("Assist requires approval for paid dream capture.", true);
  }
  return { grant: { scope, generation, mode, explicit }, reason: "Eligible turns can queue paid evidence for scheduled reflection." };
}

// Scheduled reflection accepts an external provenance reference, like handoffs.
// Never put this reference on the actual turn, send it to /context/reflect, or
// attribute cached recall to a hosted context pack that this turn did not use.
export function scheduledTurnOutcome(event: RuntimeContinuityOutcomeEvent, sync: Pick<HotSyncManager, "workspace" | "namespace">) {
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const goal = text(event.payload.goal) || text(event.payload.prompt);
  const summary = text(event.payload.summary) || text(event.payload.result);
  if ((event.type !== "turn.completed" && event.type !== "turn.failed") ||
      !event.workspaceId || !text(event.sessionId) || !text(event.turnId) || !goal || !summary ||
      /^(?:(?:Codex|Claude Code)\s+)?(?:session (?:started|ended)|(?:completed|failed) a hooked turn)[.!\s]/i.test(summary)) return null;
  const workspaceId = sync.workspace(event.workspaceId);
  const turn = "runtime-turn:" + digest([sync.namespace, workspaceId, event.runtime, event.sessionId, event.turnId]);
  const packId = archivePackId(sanitizeLogValue(text(event.payload.packId) || text(event.payload.pack_id))) ?? turn;
  // Allowlist fields. Approval for summaries never authorizes a transcript,
  // tool evidence, source excerpts or unbounded caller-provided signal lists.
  const outcome = buildRuntimeContinuityOutcome({
    ...event, profileName: sync.namespace, runtime: sanitizeLogValue(event.runtime).slice(0, 100),
    workspaceId, eventId: turn, turnId: turn,
    sessionId: digest([sync.namespace, workspaceId, event.runtime, event.sessionId]),
    payload: { packId, goal: sanitizeLogValue(goal).slice(0, 512), summary: sanitizeLogValue(summary).slice(0, 2000) },
  });
  return outcome && { ...outcome, dedupeKey: turn };
}
