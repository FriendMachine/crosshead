import { encryptedHotSyncRequired } from "./hot-sync-privacy";
import { redactCredentialsDeep } from "./redact-credentials";
import {
  ARCHIVE_RECALL_BUDGET, archiveApprovalFitsScope, archivePackId, dropCachedArchiveRecall, findArchiveRecallApproval, readArchiveRecallSnapshot,
  readCachedArchiveRecall, writeCachedArchiveRecall,
  renderArchiveRecall, verifyArchiveRecall,
} from "./archive-recall";
import { captureScope, dreamCaptureDecision, sameDreamCaptureGrant, scheduledTurnOutcome, type DreamCaptureGrant } from "./dream-capture";
import { UploadRetry, type UploadPauses } from "./upload-retry";
import { getHotSyncManager, hotSyncEnabled, tickHotSyncManagers } from "./hot-sync-manager";
import { encodeArchivedTurn, RECALL_TIMEOUT_MS } from "./continuity-recall";
import { existsSync, readFileSync } from "fs";
import path from "path";
import { createHash, randomUUID } from "crypto";

import type { ColdItemRole } from "../protocol/memory";
import type { CollaborationEventPriority, TypedInboxEventType } from "../protocol/collaboration";
import type { DurableInboxStatus } from "../protocol/inbox";
import type { Npub } from "../protocol/base";
import { COLLABORATION_EVENT_PRIORITIES } from "../protocol/collaboration";
import { DURABLE_INBOX_STATUSES, DURABLE_INBOX_TERMINAL_STATUSES } from "../protocol/inbox";
import { HOT_SCOPE_ALL } from "../protocol/memory";
import { HANDOFF_IMPORT_COMMAND, IMPORTED_HANDOFF_TURN_PREFIX } from "./handoff-import";
import { hotCheckpointUseKey, readHotUse } from "./hot-use";
import { overlayHotWrites } from "./local-hot-queue";
import { isNotificationPrompt } from "./finished-requests";
import { readHotCheckpoints, captureHotFinding, type HotCheckpointLastUsed, HOT_REQUEST_ONLY, inProgressSummary, readProgressSummary, replacedTurns, isRequestOnly, isUnfinished, PROGRESS_FILES, type TurnProgress, renderHotCheckpoints, selectHotCheckpoints, updateHotCheckpoints } from "./hot-continuity";
import { lessonControl } from "./project-lessons";
import { classifyFinding, makeBasis } from "./finding-basis";
import { decisionPointers, readDecisions } from "./decisions";
import { sourceFilePath } from "./workspace-state";
import { normalizeTaskEvidence, credentialLikeContent, privateEvidencePath } from "./task-evidence";
import {
  buildHotContextActionCue,
  extractHotContextProjectPaths,
  pickHotContextValidationCommand,
} from "./hot-context-cues";
import { buildRuntimeBillingRemediation, formatRuntimeBillingRemediation, isBillingBlockedError } from "./billing-remediation";
import { describeBoundedRecallFallback, describeHostedFailure, HostedOnlyBotsClient, HostedOnlyBotsRequestError, hostedSessionMatches, normalizeApiBase, type HostedSession } from "./hosted-client";
import { isLocalOnlyRuntimeProfile, readLocalHotMemory, writeLocalHotMemory } from "./local-hot-memory";
import { workspaceHotScope, selectWorkspaceHotState } from "./workspace-hot-memory";
import { buildRuntimeContinuityOutcome, parseRuntimeContinuityOutcomeContent } from "./continuity-outcomes";
import {
  buildWarmPromotionCandidates,
  type WarmPromotionCandidate,
} from "./warm-memory-promotion";
import {
  automaticColdBatchDecision,
  automaticHotWritesEnabled,
  automaticWarmCommitDecision,
} from "./continuity-policy";
import type { ContinuityGovernorMemoryScope, ContinuityGovernorState } from "./continuity-governor";
import { appendPrivateFileLine, isSessionWriteStale, writeJsonFile as writeDurableJsonFile } from "./runtime-persistence";

export type RuntimeLifecycleMemoryMode = "off" | "manual" | "assist" | "auto";

export type RuntimeLifecycleProfile = {
  name: string;
  apiBase: string;
  npub: string;
  memoryMode: RuntimeLifecycleMemoryMode;
  features: {
    coldSync: boolean;
    autoWarmPromotion: boolean;
  };
};

export type RuntimeLifecycleSecret = {
  nsec: string;
  session: HostedSession | null;
};

export type RuntimeLifecycleHealthState = {
  queueDepth: number;
  pendingHotWrites?: number;
  pendingColdBatches?: number;
  retryingItems?: number;
  backpressure?: boolean;
  lastSuccessfulSyncAt: string | null;
  lastError: string | null;
};

export type RuntimeInboxHudItem = {
  inboxId: string;
  messageEventId: string;
  status: DurableInboxStatus;
  priority: CollaborationEventPriority | null;
  eventType: TypedInboxEventType | null;
  senderNpub: Npub;
  taskRef: string | null;
  contextId: string | null;
  createdAt: string;
  updatedAt: string;
  summary: string;
  isNew: boolean;
};

export type RuntimeInboxHudSummary = {
  total: number;
  active: number;
  unread: number;
  acknowledged: number;
  terminal: number;
  deadLetter: number;
  statusCounts: Record<DurableInboxStatus, number>;
  priorityCounts: Record<CollaborationEventPriority, number>;
  eventTypeCounts: Partial<Record<TypedInboxEventType, number>>;
  highestActivePriority: CollaborationEventPriority | null;
  oldestActiveCreatedAt: string | null;
  newestActiveCreatedAt: string | null;
  sampledActiveCount: number;
  truncated: boolean;
};

export type RuntimeInboxHudState = {
  refreshedAt: string;
  source: "live" | "cached";
  stale: boolean;
  fetchError: string | null;
  summary: RuntimeInboxHudSummary;
  newSinceLastAnnouncement: number;
  lastAnnouncedAt: string | null;
  topItems: RuntimeInboxHudItem[];
};

export type RuntimeDreamProposalType =
  | "warm_memory"
  | "policy_patch"
  | "self_model"
  | "capability_refinement"
  | "staleness_marker"
  | "dream_connection"
  | "dream_story";

export type RuntimeDreamReviewHudItem = {
  proposalId: string;
  proposalType: RuntimeDreamProposalType;
  createdAt: string;
  confidence: number;
  utilityScore?: number | null;
  summary: string;
  isNew: boolean;
};

export type RuntimeDreamReviewHudSummary = {
  pending: number;
  pendingByType: Record<RuntimeDreamProposalType, number>;
  oldestPendingCreatedAt: string | null;
  newestPendingCreatedAt: string | null;
  sampledPendingCount: number;
  truncated: boolean;
};

export type RuntimeDreamReviewHudState = {
  refreshedAt: string;
  source: "live" | "cached";
  stale: boolean;
  fetchError: string | null;
  summary: RuntimeDreamReviewHudSummary;
  newSinceLastAnnouncement: number;
  lastAnnouncedAt: string | null;
  topItems: RuntimeDreamReviewHudItem[];
};

export type RuntimeObligationsHudItem = {
  id: string;
  title: string;
  status: string; // "scheduled" | "due"
  actionMode: string; // "remind" | "propose" | "auto"
  nextFireAt: string | null;
};

export type RuntimeObligationsHudSummary = {
  total: number;
  active: number;
  due: number;
  scheduled: number;
  nextFireAt: string | null;
};

export type RuntimeObligationsHudState = {
  refreshedAt: string;
  source: "live" | "cached";
  stale: boolean;
  fetchError: string | null;
  summary: RuntimeObligationsHudSummary;
  topItems: RuntimeObligationsHudItem[];
};

export type RuntimeLifecycleEventType =
  | "runtime.attached"
  | "runtime.detached"
  | "session.started"
  | "session.ended"
  | "compact.started"
  | "compact.completed"
  | "turn.started"
  | "turn.completed"
  | "turn.failed"
  | "tool.started"
  | "tool.completed"
  | "tool.failed"
  | "operator.command"
  | "task.changed"
  | "workspace.changed"
  | "files.edited"
  | "git.diff.created"
  | "feedback.submitted"
  | "message.received"
  | "relay.event";

export type RuntimeLifecycleEventRequest = {
  eventId?: string;
  runtime: string;
  profileName?: string | null;
  workspaceId?: string | null;
  sessionId?: string | null;
  turnId?: string | null;
  type: RuntimeLifecycleEventType;
  occurredAt?: string;
  payload?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

export type RuntimeLifecycleEvent = {
  eventId: string;
  runtime: string;
  profileName: string;
  workspaceId: string | null;
  sessionId: string | null;
  turnId: string | null;
  type: RuntimeLifecycleEventType;
  occurredAt: string;
  payload: Record<string, unknown>;
  metadata: Record<string, unknown>;
};

export type RuntimeMemoryActionType =
  | "inbox_refresh"
  | "dream_refresh"
  | "obligations_refresh"
  | "context_pack"
  | "context_reflect"
  | "hot_write"
  | "warm_proposal"
  | "warm_commit"
  | "cold_batch"
  | "mode_skip"
  | "queue_retry"
  | "queue_dead_letter"
  | "duplicate_event";

export type RuntimeMemoryActionStatus = "completed" | "queued" | "skipped" | "retrying" | "failed";

export type RuntimeMemoryActionRecord = {
  id: string;
  eventId: string | null;
  profileName: string;
  type: RuntimeMemoryActionType;
  status: RuntimeMemoryActionStatus;
  mode: RuntimeLifecycleMemoryMode;
  reason: string;
  createdAt: string;
  queueItemId: string | null;
  details: Record<string, unknown>;
};

export type RuntimeLifecycleActivity = {
  events: RuntimeLifecycleEvent[];
  actions: RuntimeMemoryActionRecord[];
};

export type RuntimeLifecycleEventResponse = {
  hostedMail?: boolean;
  /** The profile's service has agent deals on (see agentDealsAdvertised); hook text then names the deal commands. */
  agentDeals?: boolean;
  lessonNotices?: string[];
  decisionNotices?: string[];
  mailNotices?: string[];
  mailNoticeToken?: string;
  mailNoticeSources?: Record<string, string>;
  accepted: boolean;
  event: RuntimeLifecycleEvent;
  mode: RuntimeLifecycleMemoryMode;
  queueDepth: number;
  pendingHotWrites: number;
  pendingColdBatches: number;
  backpressure: boolean;
  inbox: RuntimeInboxHudState | null;
  dreamReview: RuntimeDreamReviewHudState | null;
  obligations: RuntimeObligationsHudState | null;
  contextPack: Record<string, unknown> | null;
  actions: RuntimeMemoryActionRecord[];
  warnings: string[];
};

type RuntimeColdBatchItem = {
  timestamp: string;
  role: ColdItemRole | null;
  content: string;
};

type RuntimeQueueItem =
  | {
      id: string;
      key: string;
      kind: "hot_write";
      /** Who captured this. Absent on writes queued before 0.8.3. */
      identityScope?: string;
      profileName: string;
      eventId: string;
      sessionId: string | null;
      workspaceId: string | null;
      createdAt: string;
      availableAt: string;
      attempts: number;
      payload: {
        hotState: Record<string, unknown>;
        // Per-body hot-memory scope (runtime host); omitted => shared default on the server.
        scope?: string;
      };
    }
  | {
      id: string;
      key: string;
      kind: "cold_batch";
      identityScope?: string;
      capture?: DreamCaptureGrant;
      sealed?: boolean;
      recovery?: { attempts: number; failedAt: string; reason: FailedColdUpload["reason"] };
      profileName: string;
      eventId: string;
      sessionId: string | null;
      workspaceId: string | null;
      createdAt: string;
      availableAt: string;
      attempts: number;
      payload: {
        items: RuntimeColdBatchItem[];
      };
    }
  | {
      id: string;
      key: string;
      kind: "warm_commit";
      identityScope?: string;
      explicitApproval?: boolean;
      committedCount?: number;
      profileName: string;
      eventId: string;
      sessionId: string | null;
      workspaceId: string | null;
      createdAt: string;
      availableAt: string;
      attempts: number;
      payload: {
        candidate: WarmPromotionCandidate;
      };
    };

type FailedColdUpload = {
  item: Extract<RuntimeQueueItem, { kind: "cold_batch" }>;
  failedAt: string;
  reason: "embedding_input_rejected" | "attempts_exhausted";
};

type RuntimeQueueState = {
  failedCold?: FailedColdUpload[];
  items: RuntimeQueueItem[];
  uploadPauses: UploadPauses;
  processedEventIds: string[];
  capturedTurnIds?: string[];
};

type RuntimeInboxHudProfileState = {
  snapshot: RuntimeInboxHudState | null;
  lastAnnouncedActiveIds: string[];
  lastAnnouncedAt: string | null;
};

type RuntimeInboxHudStore = {
  schemaVersion: "runtime_inbox_hud_v1";
  profiles: Record<string, RuntimeInboxHudProfileState>;
};

type RuntimeDreamReviewHudProfileState = {
  snapshot: RuntimeDreamReviewHudState | null;
  lastAnnouncedProposalIds: string[];
  lastAnnouncedAt: string | null;
};

type RuntimeDreamReviewHudStore = {
  schemaVersion: "runtime_dream_review_hud_v1";
  profiles: Record<string, RuntimeDreamReviewHudProfileState>;
};

type RuntimeLifecycleDeps = {
  paths: {
    state: string;
  };
  loadDefaultProfileName: () => string | null;
  loadProfile: (name: string) => RuntimeLifecycleProfile | null;
  loadSecret: (name: string) => RuntimeLifecycleSecret | null;
  saveSecret: (name: string, secret: RuntimeLifecycleSecret) => void;
  loadHealth: () => RuntimeLifecycleHealthState;
  saveHealth: (state: RuntimeLifecycleHealthState) => void;
  loadContinuityGovernorState: () => ContinuityGovernorState;
  writeLog: (event: string, payload: Record<string, unknown>) => void;
  now?: () => Date;
  hotWriteDebounceMs?: number;
  coldBatchWindowMs?: number;
  workerIntervalMs?: number;
  maxQueueDepth?: number;
  maxQueueAttempts?: number;
};

const DEFAULT_HOT_WRITE_DEBOUNCE_MS = 1_250;
const DEFAULT_COLD_BATCH_WINDOW_MS = 2_000;
const DEFAULT_WORKER_INTERVAL_MS = 500;
const DEFAULT_MAX_QUEUE_DEPTH = 50;
const DEFAULT_MAX_QUEUE_ATTEMPTS = 10;
const MAX_TRACKED_EVENT_IDS = 1_000;
const INBOX_HUD_SAMPLE_LIMIT = 50;
const INBOX_HUD_TOP_ITEMS = 3;
const MAX_TRACKED_ANNOUNCED_INBOX_IDS = 200;
const DREAM_REVIEW_HUD_TOP_ITEMS = 3;
const MAX_TRACKED_ANNOUNCED_DREAM_PROPOSAL_IDS = 200;
const OBLIGATIONS_HUD_SAMPLE_LIMIT = 50;
const OBLIGATIONS_HUD_TOP_ITEMS = 3;

const queueFile = (stateDir: string): string => path.join(stateDir, "queue.json");
const eventsFile = (stateDir: string): string => path.join(stateDir, "lifecycle-events.jsonl");
const actionsFile = (stateDir: string): string => path.join(stateDir, "memory-actions.jsonl");
const inboxHudFile = (stateDir: string): string => path.join(stateDir, "inbox-hud.json");
const dreamReviewHudFile = (stateDir: string): string => path.join(stateDir, "dream-review-hud.json");

const parseJsonFile = <T>(filePath: string, fallback: T): T => {
  if (!existsSync(filePath)) {
    return fallback;
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
};

const writeJsonFile = (filePath: string, value: unknown): void => {
  writeDurableJsonFile(filePath, value);
};

const appendJsonLine = (filePath: string, value: unknown): void => {
  appendPrivateFileLine(filePath, JSON.stringify(value));
};

const readJsonLines = <T>(filePath: string, lines: number): T[] => {
  if (!existsSync(filePath)) {
    return [];
  }
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((entry) => entry.trim().length > 0)
    .slice(-Math.max(1, lines))
    .map((entry) => JSON.parse(entry) as T);
};

const emptyInboxStatusCounts = (): Record<DurableInboxStatus, number> =>
  Object.fromEntries(DURABLE_INBOX_STATUSES.map((status) => [status, 0])) as Record<DurableInboxStatus, number>;

const emptyInboxPriorityCounts = (): Record<CollaborationEventPriority, number> =>
  Object.fromEntries(
    COLLABORATION_EVENT_PRIORITIES.map((priority) => [priority, 0])
  ) as Record<CollaborationEventPriority, number>;

const normalizeRuntimeInboxHudStore = (value: unknown): RuntimeInboxHudStore => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      schemaVersion: "runtime_inbox_hud_v1",
      profiles: {},
    };
  }
  const raw = value as Record<string, unknown>;
  return {
    schemaVersion: "runtime_inbox_hud_v1",
    profiles:
      raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles)
		? (raw.profiles as Record<string, RuntimeInboxHudProfileState>)
		: {},
  };
};

const loadRuntimeInboxHudStore = (stateDir: string): RuntimeInboxHudStore =>
  normalizeRuntimeInboxHudStore(parseJsonFile(inboxHudFile(stateDir), { schemaVersion: "runtime_inbox_hud_v1", profiles: {} }));

const saveRuntimeInboxHudStore = (stateDir: string, store: RuntimeInboxHudStore): void => {
  writeJsonFile(inboxHudFile(stateDir), store);
};

export const readRuntimeInboxHudSnapshot = (stateDir: string, profileName: string): RuntimeInboxHudState | null => {
  const store = loadRuntimeInboxHudStore(stateDir);
  return store.profiles[profileName]?.snapshot ?? null;
};

const updateRuntimeInboxHudProfileState = (
  stateDir: string,
  profileName: string,
  mutate: (current: RuntimeInboxHudProfileState) => RuntimeInboxHudProfileState
): RuntimeInboxHudProfileState => {
  const store = loadRuntimeInboxHudStore(stateDir);
  const current = store.profiles[profileName] ?? {
    snapshot: null,
    lastAnnouncedActiveIds: [],
    lastAnnouncedAt: null,
  };
  const next = mutate(current);
  store.profiles[profileName] = next;
  saveRuntimeInboxHudStore(stateDir, store);
  return next;
};

const emptyDreamReviewPendingByType = (): Record<RuntimeDreamProposalType, number> => ({
  warm_memory: 0,
  policy_patch: 0,
  self_model: 0,
  capability_refinement: 0,
  staleness_marker: 0,
  dream_connection: 0,
  dream_story: 0,
});

const normalizeRuntimeDreamReviewHudStore = (value: unknown): RuntimeDreamReviewHudStore => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      schemaVersion: "runtime_dream_review_hud_v1",
      profiles: {},
    };
  }
  const raw = value as Record<string, unknown>;
  return {
    schemaVersion: "runtime_dream_review_hud_v1",
    profiles:
      raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles)
        ? (raw.profiles as Record<string, RuntimeDreamReviewHudProfileState>)
        : {},
  };
};

const loadRuntimeDreamReviewHudStore = (stateDir: string): RuntimeDreamReviewHudStore =>
  normalizeRuntimeDreamReviewHudStore(
    parseJsonFile(dreamReviewHudFile(stateDir), { schemaVersion: "runtime_dream_review_hud_v1", profiles: {} })
  );

const saveRuntimeDreamReviewHudStore = (stateDir: string, store: RuntimeDreamReviewHudStore): void => {
  writeJsonFile(dreamReviewHudFile(stateDir), store);
};

export const readRuntimeDreamReviewHudSnapshot = (
  stateDir: string,
  profileName: string
): RuntimeDreamReviewHudState | null => {
  const store = loadRuntimeDreamReviewHudStore(stateDir);
  return store.profiles[profileName]?.snapshot ?? null;
};

const updateRuntimeDreamReviewHudProfileState = (
  stateDir: string,
  profileName: string,
  mutate: (current: RuntimeDreamReviewHudProfileState) => RuntimeDreamReviewHudProfileState
): RuntimeDreamReviewHudProfileState => {
  const store = loadRuntimeDreamReviewHudStore(stateDir);
  const current = store.profiles[profileName] ?? {
    snapshot: null,
    lastAnnouncedProposalIds: [],
    lastAnnouncedAt: null,
  };
  const next = mutate(current);
  store.profiles[profileName] = next;
  saveRuntimeDreamReviewHudStore(stateDir, store);
  return next;
};

export const updateRuntimeDreamReviewHudSnapshotFromInspection = (
  stateDir: string,
  profileName: string,
  inspection: unknown,
  refreshedAt: string = new Date().toISOString()
): RuntimeDreamReviewHudState => {
  const currentProfileState = loadRuntimeDreamReviewHudStore(stateDir).profiles[profileName] ?? {
    snapshot: null,
    lastAnnouncedProposalIds: [],
    lastAnnouncedAt: null,
  };
  const parsed = parseDreamReviewHud(inspection, currentProfileState.lastAnnouncedProposalIds);
  const snapshot: RuntimeDreamReviewHudState = {
    refreshedAt,
    source: "live",
    stale: false,
    fetchError: null,
    summary: parsed.summary,
    newSinceLastAnnouncement: parsed.pendingIds.filter(
      (proposalId) => !currentProfileState.lastAnnouncedProposalIds.includes(proposalId)
    ).length,
    lastAnnouncedAt: currentProfileState.lastAnnouncedAt,
    topItems: parsed.topItems,
  };

  updateRuntimeDreamReviewHudProfileState(stateDir, profileName, (current) => ({
    ...current,
    snapshot,
  }));

  return snapshot;
};

const sanitizeString = (value: string): string =>
  value
    .replace(/ob_sess_[A-Za-z0-9_-]+/g, "[redacted-session]")
    .replace(/nsec1[0-9a-z]+/gi, "[redacted-nsec]");

const sanitizeValue = (value: unknown): unknown => {
  if (typeof value === "string") {
    return sanitizeString(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeValue(entry));
  }
  if (value && typeof value === "object") {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      sanitized[key] = /secret|token|session|nsec/i.test(key) ? "[redacted]" : sanitizeValue(entry);
    }
    return sanitized;
  }
  return value;
};

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const asNumber = (value: unknown, fallback: number = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const trimSummary = (value: string, maxLength: number = 140): string => {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
};

const parseObligationsHudSummary = (value: unknown): RuntimeObligationsHudSummary => {
  const record = asRecord(value);
  return {
    total: asNumber(record?.total),
    active: asNumber(record?.active),
    due: asNumber(record?.due),
    scheduled: asNumber(record?.scheduled),
    nextFireAt: typeof record?.nextFireAt === "string" ? record.nextFireAt : null,
  };
};

const parseObligationsHudItems = (value: unknown): RuntimeObligationsHudItem[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: RuntimeObligationsHudItem[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) {
      continue;
    }
    const status = typeof record.status === "string" ? record.status : "";
    if (status !== "scheduled" && status !== "due") {
      continue; // only armed obligations are HUD-worthy
    }
    items.push({
      id: typeof record.id === "string" ? record.id : "",
      title: typeof record.title === "string" ? trimSummary(record.title, 80) : "(untitled)",
      status,
      actionMode: typeof record.actionMode === "string" ? record.actionMode : "remind",
      nextFireAt: typeof record.nextFireAt === "string" ? record.nextFireAt : null,
    });
  }
  items.sort((a, b) => {
    if (a.status !== b.status) {
      return a.status === "due" ? -1 : 1;
    }
    const at = a.nextFireAt ? Date.parse(a.nextFireAt) : Number.POSITIVE_INFINITY;
    const bt = b.nextFireAt ? Date.parse(b.nextFireAt) : Number.POSITIVE_INFINITY;
    return at - bt;
  });
  return items.slice(0, OBLIGATIONS_HUD_TOP_ITEMS);
};

const parseInboxHudSummary = (value: unknown): RuntimeInboxHudSummary => {
  const record = asRecord(value);
  const statusCountsRecord = asRecord(record?.statusCounts);
  const priorityCountsRecord = asRecord(record?.priorityCounts);
  const eventTypeCountsRecord = asRecord(record?.eventTypeCounts);
  return {
    total: asNumber(record?.total, 0),
    active: asNumber(record?.active, 0),
    unread: asNumber(record?.unread, 0),
    acknowledged: asNumber(record?.acknowledged, 0),
    terminal: asNumber(record?.terminal, 0),
    deadLetter: asNumber(record?.deadLetter, 0),
    statusCounts: Object.fromEntries(
      DURABLE_INBOX_STATUSES.map((status) => [status, asNumber(statusCountsRecord?.[status], 0)])
    ) as Record<DurableInboxStatus, number>,
    priorityCounts: Object.fromEntries(
      COLLABORATION_EVENT_PRIORITIES.map((priority) => [priority, asNumber(priorityCountsRecord?.[priority], 0)])
    ) as Record<CollaborationEventPriority, number>,
    eventTypeCounts: Object.fromEntries(
      Object.entries(eventTypeCountsRecord ?? {}).filter(
		([key, count]) => typeof key === "string" && typeof count === "number"
      )
    ) as Partial<Record<TypedInboxEventType, number>>,
    highestActivePriority:
      typeof record?.highestActivePriority === "string"
		? (record.highestActivePriority as CollaborationEventPriority)
		: null,
    oldestActiveCreatedAt: asString(record?.oldestActiveCreatedAt),
    newestActiveCreatedAt: asString(record?.newestActiveCreatedAt),
    sampledActiveCount: 0,
    truncated: false,
  };
};

const parseInboxHudItems = (
  value: unknown,
  lastAnnouncedActiveIds: string[]
): { activeIds: string[]; topItems: RuntimeInboxHudItem[]; sampledActiveCount: number } => {
  const activeIds: string[] = [];
  const topItems: RuntimeInboxHudItem[] = [];
  if (!Array.isArray(value)) {
    return {
      activeIds,
      topItems,
      sampledActiveCount: 0,
    };
  }

  for (const entry of value) {
    const item = asRecord(entry);
    if (!item || typeof item.id !== "string" || typeof item.messageEventId !== "string" || typeof item.senderNpub !== "string") {
      continue;
    }
    const status =
      typeof item.status === "string" && DURABLE_INBOX_STATUSES.includes(item.status as DurableInboxStatus)
		? (item.status as DurableInboxStatus)
		: "unread";
    const active = !DURABLE_INBOX_TERMINAL_STATUSES.includes(status as (typeof DURABLE_INBOX_TERMINAL_STATUSES)[number]);
    if (active) {
      activeIds.push(item.id);
    }
    if (topItems.length >= INBOX_HUD_TOP_ITEMS) {
      continue;
    }
    const inboxEvent = asRecord(item.inboxEvent);
    const rawSummary =
      asString(inboxEvent?.summary) ??
      asString(item.plaintext) ??
      asString(item.taskRef) ??
      `${status} inbox item`;
    topItems.push({
      inboxId: item.id,
      messageEventId: item.messageEventId,
      status,
      priority:
		typeof item.priority === "string" ? (item.priority as CollaborationEventPriority) : null,
      eventType:
		typeof inboxEvent?.eventType === "string" ? (inboxEvent.eventType as TypedInboxEventType) : null,
      senderNpub: item.senderNpub as Npub,
      taskRef: asString(item.taskRef),
      contextId: asString(item.contextId),
      createdAt: asString(item.createdAt) ?? new Date(0).toISOString(),
      updatedAt: asString(item.updatedAt) ?? asString(item.createdAt) ?? new Date(0).toISOString(),
      summary: trimSummary(rawSummary),
      isNew: active && !lastAnnouncedActiveIds.includes(item.id),
    });
  }

  return {
    activeIds,
    topItems,
    sampledActiveCount: activeIds.length,
  };
};

const isRuntimeDreamProposalType = (value: unknown): value is RuntimeDreamProposalType =>
  value === "warm_memory" ||
  value === "policy_patch" ||
  value === "self_model" ||
  value === "capability_refinement" ||
  value === "staleness_marker" ||
  value === "dream_connection" ||
  value === "dream_story";

const parseDreamReviewHud = (
  value: unknown,
  lastAnnouncedProposalIds: string[]
): { summary: RuntimeDreamReviewHudSummary; topItems: RuntimeDreamReviewHudItem[]; pendingIds: string[] } => {
  const record = asRecord(value);
  const pendingByType = emptyDreamReviewPendingByType();
  const pendingIds: string[] = [];
  const topItems: RuntimeDreamReviewHudItem[] = [];
  let oldestPendingCreatedAt: string | null = null;
  let newestPendingCreatedAt: string | null = null;

  const proposals = Array.isArray(record?.proposals) ? record.proposals : [];
  for (const entry of proposals) {
    const proposal = asRecord(entry);
    if (!proposal || typeof proposal.proposalId !== "string" || !isRuntimeDreamProposalType(proposal.proposalType)) {
      continue;
    }
    if (proposal.status !== "pending") {
      continue;
    }
    const createdAt = asString(proposal.createdAt) ?? new Date(0).toISOString();
    pendingIds.push(proposal.proposalId);
    pendingByType[proposal.proposalType] += 1;
    if (oldestPendingCreatedAt === null || createdAt.localeCompare(oldestPendingCreatedAt) < 0) {
      oldestPendingCreatedAt = createdAt;
    }
    if (newestPendingCreatedAt === null || createdAt.localeCompare(newestPendingCreatedAt) > 0) {
      newestPendingCreatedAt = createdAt;
    }
    if (topItems.length >= DREAM_REVIEW_HUD_TOP_ITEMS) {
      continue;
    }
    const payload = asRecord(proposal.payload);
    const utilityScore = asNumber(payload?.utilityScore, Number.NaN);
    topItems.push({
      proposalId: proposal.proposalId,
      proposalType: proposal.proposalType,
      createdAt,
      confidence: asNumber(proposal.confidence, 0),
      utilityScore: Number.isFinite(utilityScore) ? utilityScore : null,
      summary: trimSummary(asString(proposal.summary) ?? `${proposal.proposalType} proposal`),
      isNew: !lastAnnouncedProposalIds.includes(proposal.proposalId),
    });
  }

  const countsRecord = asRecord(record?.counts);
  const pendingCount = asNumber(countsRecord?.pending, pendingIds.length);
  return {
    summary: {
      pending: pendingCount,
      pendingByType,
      oldestPendingCreatedAt,
      newestPendingCreatedAt,
      sampledPendingCount: pendingIds.length,
      truncated: pendingCount > pendingIds.length,
    },
    topItems,
    pendingIds,
  };
};

const normalizeQueueState = (value: unknown): RuntimeQueueState => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { items: [], processedEventIds: [], uploadPauses: {} };
  }
  const raw = value as Record<string, unknown>;
  return {
    ...(Array.isArray(raw.failedCold) ? { failedCold: raw.failedCold as FailedColdUpload[] } : {}),
    uploadPauses: (asRecord(raw.uploadPauses) ?? {}) as UploadPauses,
    items: Array.isArray(raw.items) ? (raw.items as RuntimeQueueItem[]) : [],
    ...(Array.isArray(raw.capturedTurnIds) ? { capturedTurnIds: raw.capturedTurnIds } : {}),
    processedEventIds: Array.isArray(raw.processedEventIds)
      ? (raw.processedEventIds as string[]).filter((entry) => typeof entry === "string")
      : [],
  };
};

const parseIsoOrNow = (value: string | undefined, now: () => Date): string => {
  if (!value) {
    return now().toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? now().toISOString() : parsed.toISOString();
};

const asBoolean = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

const normalizeFeedback = (value: unknown): Array<Record<string, unknown>> | undefined =>
  Array.isArray(value)
    ? value
        .filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
        .map((entry) => entry as Record<string, unknown>)
    : undefined;

const normalizeTranscriptItem = (entry: Record<string, unknown>): RuntimeColdBatchItem | null => {
  const content = asString(entry.content);
  if (!content) {
    return null;
  }
  const role = entry.role;
  const normalizedRole =
    role === "user" || role === "assistant" || role === "tool" || role === "system" ? role : null;
  return {
    timestamp: parseIsoOrNow(asString(entry.timestamp) ?? undefined, () => new Date()),
    role: normalizedRole,
    content,
  };
};

const newerHotSnapshot = (current: Record<string, unknown>, previous: Record<string, unknown>) =>
  Date.parse(String(current.updatedAt)) > Date.parse(String(previous.updatedAt));

const parseStructuredHotState = (content: string): Record<string, unknown> => {
  if (content.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Fall through to text wrapper.
  }
  return { notes: content };
};

const boundedRecentEvents = (value: unknown, nextEntry: Record<string, unknown>): Record<string, unknown>[] => {
  const current =
    Array.isArray(value) && value.every((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
      ? (value as Record<string, unknown>[])
      : [];
  return [...current.slice(-4), nextEntry];
};

/** The agent's own words and edits from an unfinished turn, as data for the next session. */
const normalizeProgress = (value: unknown): TurnProgress | undefined => {
  const progress = asRecord(value);
  const strings = (list: unknown): string[] => (Array.isArray(list) ? list : []).filter((item): item is string => typeof item === "string" && item.length > 0);
  const notes = readProgressSummary(inProgressSummary({ notes: strings(progress?.notes).filter(note => !credentialLikeContent(note)), files: [] })).notes, files = strings(progress?.files).filter(file => !privateEvidencePath(file)).slice(-PROGRESS_FILES);
  return notes.length || files.length ? { notes, files } : undefined;
};

/** A request worth keeping before any work is recorded, in a turn that can be told apart. */
const checkpointsRequest = (event: RuntimeLifecycleEvent): boolean =>
  event.type === "turn.started" && event.payload.checkpointRequest === true && Boolean(event.sessionId && event.turnId) && !isNotificationPrompt(asString(event.payload.goal));

const buildHotState = (
  currentHot: Record<string, unknown>,
  event: RuntimeLifecycleEvent,
  lastUsed?: HotCheckpointLastUsed,
  startedAt?: string
): Record<string, unknown> => {
  const currentWorkspaceId = asString(currentHot.workspaceId) ?? asString(currentHot.workspace_id);
  const baseHot = event.workspaceId && currentWorkspaceId !== event.workspaceId ? {} : currentHot;
  const payload = event.payload;
  const continuityOutcome = buildRuntimeContinuityOutcome(event);
  // An explicit write is already user-selected memory. Preserve its text in
  // bounded hot continuity as well as proposing warm storage. Source-excerpt
  // capture remains a separate opt-in operation.
  const explicitMemory = event.type === "operator.command" && payload.command === "remember"
    ? asString(payload.content) : null;
  // An imported handoff capsule is saved as an ordinary hot finding, labelled by its goal. It is
  // not the user's own explicit save: no "explicitly saved" origin, no warm promotion. Its turn id
  // is the capsule's, so importing the same capsule again replaces the entry instead of adding one.
  const importedHandoff = event.type === "operator.command" && payload.command === HANDOFF_IMPORT_COMMAND
    ? asString(payload.content) : null;
  const importedHandoffTurnId = importedHandoff ? asString(payload.handoffTurnId) : null;
  const summary =
    explicitMemory ??
    importedHandoff ??
    continuityOutcome?.summary ??
    asString(payload.summary) ??
    asString(payload.result) ??
    asString(payload.goal) ??
    asString(payload.command) ??
    `${event.type}`;
  if (event.type === "turn.started") {
    return { ...baseHot, runtime: event.runtime, profileName: event.profileName, workspaceId: event.workspaceId, sessionId: event.sessionId, updatedAt: event.occurredAt,
      continuityCheckpoints: updateHotCheckpoints(baseHot.continuityCheckpoints, {
        runtime: event.runtime, workspaceId: event.workspaceId, sessionId: event.sessionId, turnId: event.turnId,
        goal: asString(payload.goal) ?? "", summary: HOT_REQUEST_ONLY, occurredAt: event.occurredAt,
      }, lastUsed) };
  }
  const nextState: Record<string, unknown> = {
    ...baseHot,
    runtime: event.runtime,
    profileName: event.profileName,
    workspaceId: event.workspaceId,
    sessionId: event.sessionId,
    updatedAt: event.occurredAt,
    currentGoal: continuityOutcome?.goal ?? asString(payload.goal) ?? baseHot.currentGoal ?? null,
    lastEvent: {
      type: event.type,
      turnId: event.turnId,
      summary,
      occurredAt: event.occurredAt,
    },
    recentEvents: boundedRecentEvents(baseHot.recentEvents, {
      type: event.type,
      summary,
      occurredAt: event.occurredAt,
    }),
  };

  if (event.type === "task.changed") {
    nextState.currentTask = asString(payload.taskTitle) ?? asString(payload.task) ?? summary;
  }
  if (event.type === "tool.completed") {
    nextState.lastTool = {
      name: asString(payload.toolName) ?? asString(payload.tool_name) ?? "tool",
      summary,
      occurredAt: event.occurredAt,
    };
  }
  if (event.type === "turn.completed" || event.type === "turn.failed") {
    nextState.lastTurn = {
      turnId: event.turnId,
      summary,
      occurredAt: event.occurredAt,
      status: event.type === "turn.completed" ? "completed" : "failed",
    };
  }
  if (event.type === "session.ended") {
    const turnSummary = asString(payload.turnSummary) ?? asString(payload.turn_summary);
    if (turnSummary) {
      nextState.lastTurn = {
        turnId: event.turnId,
        summary: turnSummary,
        occurredAt: event.occurredAt,
        status: payload.turnStatus === "failed" || payload.turn_status === "failed" ? "failed" : "completed",
      };
    }
  }
  if (event.type === "compact.started" || event.type === "compact.completed") {
    nextState.lastCompaction = {
      status: event.type === "compact.started" ? "started" : "completed",
      trigger: asString(payload.trigger) ?? asString(payload.source) ?? asString(payload.reason) ?? null,
      turnId: event.turnId,
      summary,
      occurredAt: event.occurredAt,
    };
  }
  if (event.type === "session.ended") {
    nextState.lastSession = {
      sessionId: event.sessionId,
      summary,
      occurredAt: event.occurredAt,
      taskSucceeded: continuityOutcome?.taskSucceeded ?? null,
      fastPathEligible: continuityOutcome?.fastPathEligible ?? false,
    };
  }

  // A tool result observed mid-turn is checkpointed at once: a session that is
  // killed or crashes never reaches turn.completed, and would otherwise leave nothing.
  const progress = event.type === "tool.completed" && payload.checkpointOnly === true ? normalizeProgress(payload.progress) : undefined;
  const toolEvidence = event.type === "tool.completed" && (Boolean(progress) || Boolean(normalizeTaskEvidence(payload.taskEvidence)?.sources.length));
  // What this turn already saved. A later capture without notes, or a compaction, must not erase it.
  const saved = event.turnId && event.sessionId ? readHotCheckpoints(baseHot.continuityCheckpoints).find(entry => entry.runtime === event.runtime &&
    entry.sessionId === event.sessionId && entry.turnId === event.turnId && entry.origin !== "remember")?.summary : undefined;
  const working = Boolean(saved) && isUnfinished({ summary: saved }) && saved !== HOT_REQUEST_ONLY;
  const inProgress = toolEvidence || (event.type === "compact.started" && Boolean(event.turnId) && !(saved && !isUnfinished({ summary: saved })) && (working || Boolean(normalizeTaskEvidence(payload.taskEvidence)?.sources.length))) ? inProgressSummary(progress ?? { notes: [], files: [] }) : null;
  if (explicitMemory || importedHandoff || toolEvidence || event.type === "turn.completed" || event.type === "turn.failed" || event.type === "session.ended" || event.type === "compact.started") {
    const transcript = Array.isArray(payload.transcript) ? payload.transcript : [];
    const assistant = transcript.slice().reverse().map(asRecord).find((item) => item?.role === "assistant");
    const reported = explicitMemory ?? importedHandoff ?? inProgress ?? asString(payload.turnSummary) ?? asString(payload.turn_summary) ?? asString(payload.summary) ?? asString(assistant?.content) ?? summary;
    const placeholder = (text: string): boolean => /^(?:(?:Codex|Claude Code)\s+)?(?:session (?:started|ended)|(?:completed|failed) a hooked turn)[.!\s]/i.test(text);
    // A stop without a final message leaves the turn unfinished, however the host described it.
    const finding = !explicitMemory && !importedHandoff && saved && placeholder(reported) ? (saved === HOT_REQUEST_ONLY ? inProgressSummary({ notes: [], files: [] }) : saved) : reported;
    // Lifecycle acknowledgments describe transport, not findings. They must not
    // replace a completed turn's substantive checkpoint.
    let evidence = normalizeTaskEvidence(payload.taskEvidence);
    const files = evidence?.sources.flatMap(s => sourceFilePath(s.source) ?? []) ?? [];
    const kind = classifyFinding(finding) ?? (event.type === "turn.failed" ? "failure" : files.length ? "code" : undefined);
    if (kind && !importedHandoff) {
      // A command transcript alone does not bind the result to every file at HEAD.
      const revision = files.length ? evidence?.workspace?.head ?? undefined : undefined;
      const basis = makeBasis(event.workspaceId,kind,files,explicitMemory ? "explicit save" : "observed turn",revision);
      evidence = { ...(evidence ?? {version:1,sources:[],coverage:"unavailable",omitted:0}), basis };
    }
    if (explicitMemory || importedHandoff || evidence?.sources.length || (event.type !== "compact.started" && ((finding !== reported && saved !== HOT_REQUEST_ONLY) || (finding === reported && !placeholder(finding))))) {
      // One imported handoff per workspace: a new import (or the same capsule again, from any
      // session) replaces the earlier one, so imports cannot crowd out the workspace's own history.
      const priorCheckpoints = importedHandoff && Array.isArray(baseHot.continuityCheckpoints)
        ? baseHot.continuityCheckpoints.filter((entry) => {
          const checkpoint = asRecord(entry);
          return !(checkpoint && typeof checkpoint.turnId === "string" && checkpoint.turnId.startsWith(IMPORTED_HANDOFF_TURN_PREFIX) &&
            (checkpoint.workspaceId ?? null) === (event.workspaceId ?? null));
        })
        : baseHot.continuityCheckpoints;
      nextState.continuityCheckpoints = updateHotCheckpoints(priorCheckpoints, {
	runtime: event.runtime, workspaceId: event.workspaceId, sessionId: event.sessionId,
	turnId: explicitMemory ? event.eventId : importedHandoff ? (importedHandoffTurnId ?? event.eventId) : event.turnId,
	goal: continuityOutcome?.goal ?? asString(payload.goal) ?? "",
	...(explicitMemory ? { origin: "remember" as const } : {}),
	summary: captureHotFinding(finding), occurredAt: event.occurredAt, ...(startedAt ? { startedAt } : {}),
	...(evidence ? { evidence } : {}),
      }, lastUsed);
    }
  }

  return nextState;
};

const mergeAllowedScopeWithGovernor = (
  requested: unknown,
  scope: ContinuityGovernorMemoryScope
): Record<string, boolean> => {
  const allowedScope =
    requested && typeof requested === "object" && !Array.isArray(requested) ? (requested as Record<string, unknown>) : {};
  const include = (key: keyof ContinuityGovernorMemoryScope, alias: string): boolean => {
    const value = typeof allowedScope[key] === "boolean" ? allowedScope[key] : allowedScope[alias];
    return value !== false && scope[key];
  };

  return {
    includeHotMemory: include("includeHotMemory", "include_hot_memory"),
    includeWarmMemory: include("includeWarmMemory", "include_warm_memory"),
    includeColdMemory: include("includeColdMemory", "include_cold_memory"),
    includeLayeredContext: include("includeLayeredContext", "include_layered_context"),
  };
};

const buildPackRequest = (
  event: RuntimeLifecycleEvent,
  governorScope: ContinuityGovernorMemoryScope
): Record<string, unknown> | null => {
  const goal =
    asString(event.payload.goal) ??
    asString(event.payload.prompt) ??
    asString(event.payload.summary) ??
    asString(event.payload.taskTitle);
  if (!goal) {
    return null;
  }
  return {
    goal,
    recallPolicy: event.payload.recallPolicy === "bounded" ? "bounded" : undefined,
    transcript: Array.isArray(event.payload.transcript) ? event.payload.transcript : undefined,
    workspaceId: event.workspaceId,
    sessionId: event.sessionId,
    runtimeHost: event.runtime,
    hotMemorySnapshot:
      event.payload.hotMemorySnapshot && typeof event.payload.hotMemorySnapshot === "object" && !Array.isArray(event.payload.hotMemorySnapshot)
				? event.payload.hotMemorySnapshot
				: event.payload.hot_memory_snapshot && typeof event.payload.hot_memory_snapshot === "object" && !Array.isArray(event.payload.hot_memory_snapshot)
					? event.payload.hot_memory_snapshot
					: undefined,
    hotMemoryContent: asString(event.payload.hotMemoryContent) ?? asString(event.payload.hot_memory_content),
    includeResumeBrief:
      typeof event.payload.includeResumeBrief === "boolean"
				? event.payload.includeResumeBrief
				: typeof event.payload.include_resume_brief === "boolean"
					? event.payload.include_resume_brief
					: undefined,
    budget:
      event.payload.budget && typeof event.payload.budget === "object" && !Array.isArray(event.payload.budget)
        ? event.payload.budget
        : undefined,
    allowedScope: mergeAllowedScopeWithGovernor(
      event.payload.allowedScope && typeof event.payload.allowedScope === "object" && !Array.isArray(event.payload.allowedScope)
        ? event.payload.allowedScope
        : event.payload.allowed_scope && typeof event.payload.allowed_scope === "object" && !Array.isArray(event.payload.allowed_scope)
          ? event.payload.allowed_scope
          : undefined,
      governorScope
    ),
    contextSources: Array.isArray(event.payload.contextSources)
      ? event.payload.contextSources
      : Array.isArray(event.payload.context_sources)
        ? event.payload.context_sources
        : undefined,
    traverseAncestors:
      asBoolean(event.payload.traverseAncestors) ??
      asBoolean(event.payload.traverse_ancestors),
  };
};

const hasHotMemoryOverride = (packRequest: Record<string, unknown>): boolean =>
  (typeof packRequest.hotMemoryContent === "string" && packRequest.hotMemoryContent.trim().length > 0) ||
  Boolean(
    packRequest.hotMemorySnapshot &&
      typeof packRequest.hotMemorySnapshot === "object" &&
      !Array.isArray(packRequest.hotMemorySnapshot)
  );

const attachHotMemorySnapshot = async (
  client: HostedOnlyBotsClient,
  packRequest: Record<string, unknown>,
  warnings: string[]
): Promise<void> => {
  if (hasHotMemoryOverride(packRequest)) {
    return;
  }
  try {
    const hotMemory = await client.readHotMemory(HOT_SCOPE_ALL);
    packRequest.hotMemorySnapshot = hotMemory;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`hot memory snapshot unavailable for context pack: ${message}`);
  }
};

const parseJsonRecord = (value: unknown): Record<string, unknown> | null => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const summarizeInline = (value: string, maxLength: number): string =>
  value.replace(/\s+/g, " ").trim().slice(0, maxLength).trim();

const localCommandHint = (summary: string): string | null => {
  return buildHotContextActionCue(summary, 420)?.text ?? null;
};

const localProjectPathHints = (summary: string, maxPaths: number = 2): string[] => {
  return extractHotContextProjectPaths(summary, maxPaths);
};

const localValidationCommand = (summary: string): string | null => {
  return pickHotContextValidationCommand(summary);
};

const localSupersededHint = (goal: string | null, summary: string): string | null => {
  const supersedingGoal =
    /\b(supersedes?|superseded|superseding|replaces?|replaced)\b/i.test(goal ?? "") &&
    /\b(old|legacy|historical|previous|prior)\b/i.test(summary);
  if (!supersedingGoal) {
    return null;
  }
  const paths = localProjectPathHints(summary);
  const validationCommand = localValidationCommand(summary);
  const parts = [
    `prior finding may be superseded; reconcile with the current request: ${summarizeInline(goal ?? "", 320)}`,
    paths.length > 0 ? `inspect ${paths.join(", ")}` : null,
    validationCommand ? `validate with \`${validationCommand}\`` : null,
  ];
  return parts.filter((entry) => entry !== null).join("; ");
};

const usefulLocalHotSummary = (summary: unknown): string | null => {
  const value = asString(summary);
  if (!value) {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "session.started" || normalized === "turn.started") {
    return null;
  }
  return value;
};

type LocalHotContextCandidate = {
  scope: string | null;
  runtime: string | null;
  summary: string;
  timestamp: number;
};

const localTimestampMs = (value: unknown): number => {
  const text = asString(value);
  if (!text) {
    return 0;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
};

const localHotTimestamp = (content: Record<string, unknown>): number => {
  const lastTurn = asRecord(content.lastTurn);
  const lastEvent = asRecord(content.lastEvent);
  const lastSession = asRecord(content.lastSession);
  return Math.max(
    localTimestampMs(content.updatedAt),
    localTimestampMs(lastTurn?.occurredAt),
    localTimestampMs(lastEvent?.occurredAt),
    localTimestampMs(lastSession?.occurredAt)
  );
};

const localHotCandidateRank = (candidate: LocalHotContextCandidate, runtime: string): number => {
  const scope = candidate.scope?.toLowerCase() ?? null;
  const candidateRuntime = candidate.runtime?.toLowerCase() ?? null;
  const normalizedRuntime = runtime.toLowerCase();
  if (candidateRuntime === normalizedRuntime || scope === normalizedRuntime) {
    return 0;
  }
  if (scope === HOT_SCOPE_ALL || candidateRuntime === HOT_SCOPE_ALL) {
    return 2;
  }
  return 1;
};

const extractLocalHotContext = (hotMemorySnapshot: unknown, runtime: string, currentGoal: string | null): string => {
  const snapshot = parseJsonRecord(hotMemorySnapshot);
  const scopes = Array.isArray(snapshot?.scopes) ? snapshot.scopes.filter((entry) => entry && typeof entry === "object") : [];
  const candidates = scopes.length > 0 ? scopes : snapshot ? [snapshot] : [];
  const summaries: LocalHotContextCandidate[] = [];
  for (const candidate of candidates) {
    const scopeEntry = candidate as Record<string, unknown>;
    const scope = asString(scopeEntry.scope);
    const content = parseJsonRecord(scopeEntry.content) ?? parseJsonRecord(scopeEntry);
    if (!content) {
      continue;
    }
    const contentRuntime = asString(content.runtime);
    const lastTurn = asRecord(content.lastTurn);
    const lastEvent = asRecord(content.lastEvent);
    const lastSession = asRecord(content.lastSession);
    const recentEvents = Array.isArray(content.recentEvents) ? content.recentEvents : [];
    const recentSummary = recentEvents
      .slice()
      .reverse()
      .map((entry) => usefulLocalHotSummary(asRecord(entry)?.summary))
      .find((entry): entry is string => Boolean(entry));
    const latestSummary =
      usefulLocalHotSummary(lastTurn?.summary) ??
      usefulLocalHotSummary(lastSession?.summary) ??
      usefulLocalHotSummary(lastEvent?.summary) ??
      recentSummary;
    if (!latestSummary) {
      continue;
    }
    summaries.push({
      scope: scope ?? null,
      runtime: contentRuntime ?? null,
      summary: latestSummary,
      timestamp: localHotTimestamp(content),
    });
  }
  const selected = summaries
    .sort((left, right) => {
      const rankDelta = localHotCandidateRank(left, runtime) - localHotCandidateRank(right, runtime);
			if (rankDelta !== 0) {
				return rankDelta;
			}
			return right.timestamp - left.timestamp;
    })[0];
  if (!selected) {
    return "";
  }
  const staleHint = localSupersededHint(currentGoal, selected.summary);
  if (staleHint) {
    return `Hot memory stale note: ${staleHint}.`;
  }
  const hint = localCommandHint(selected.summary);
  if (hint) {
    return `Hot memory cue: ${hint}.`;
  }
  const latest = summarizeInline(selected.summary, 320);
  return `Hot memory latest: ${latest}`;
};

const emptyLayerManifest = (): { available: number; injected: number; omitted: number } => ({
  available: 0,
  injected: 0,
  omitted: 0,
});

const buildLocalOnlyContextPack = (event: RuntimeLifecycleEvent, packRequest: Record<string, unknown>): Record<string, unknown> => {
  const goal = asString(packRequest.goal);
  const checkpoints = selectHotCheckpoints(packRequest.hotMemorySnapshot, goal, event.workspaceId);
  const hotContextText = asRecord(packRequest.allowedScope)?.includeHotMemory === false ? "" : renderHotCheckpoints(checkpoints) || extractLocalHotContext(packRequest.hotMemorySnapshot, event.runtime, goal);
  const contextText = hotContextText;
  const injected = contextText.length > 0 ? 1 : 0;
  return {
    packId: null, // Local context is not a billable hosted context pack.
    contextText,
    fragments: injected > 0 ? [{ id: "local-hot-memory", kind: "hot_memory", content: contextText }] : [],
    manifest: {
      compilerVersion: "local-hot-v1",
      totalAvailableFragments: injected,
      totalInjectedFragments: injected,
      totalOmittedFragments: 0,
      judgmentSnapshot: emptyLayerManifest(),
      selfModel: emptyLayerManifest(),
      socialProfile: emptyLayerManifest(),
      hotMemory: { available: injected, injected, omitted: 0 },
      warmMemory: emptyLayerManifest(),
      coldMemory: emptyLayerManifest(),
      layeredContext: emptyLayerManifest(),
      topWarmEntries: [],
      suppressionCounts: {
				redundancy: 0,
				known_context: 0,
				budget_tokens: 0,
				budget_fragments: 0,
				stale: 0,
				low_signal: 0,
				low_orientation_value: 0,
      },
    },
  };
};

const isUnknownOrForeignContextPackError = (message: string): boolean =>
  /pack[_ -]?id is unknown/i.test(message) || /pack[_ -]?id.*does not belong/i.test(message);

const isPackBoundContinuityOutcomeItem = (item: RuntimeColdBatchItem): boolean =>
  Boolean(parseRuntimeContinuityOutcomeContent(item.content)?.packId);

const buildReflectionRequest = (event: RuntimeLifecycleEvent): Record<string, unknown> | null => {
  const continuityOutcome = buildRuntimeContinuityOutcome(event);
  if (!continuityOutcome || !continuityOutcome.packId) {
    return null;
  }

  const feedback = normalizeFeedback(event.payload.feedback);
  const taskSucceeded =
    asBoolean(event.payload.taskSucceeded) ??
    asBoolean(event.payload.task_succeeded) ??
    continuityOutcome.taskSucceeded ??
    undefined;
  const missedContext = asString(event.payload.missedContext) ?? asString(event.payload.missed_context);
  const demonstratedKnowledge =
    Array.isArray(event.payload.demonstratedKnowledge) || typeof event.payload.demonstratedKnowledge === "string"
      ? event.payload.demonstratedKnowledge
      : Array.isArray(event.payload.demonstrated_knowledge) || typeof event.payload.demonstrated_knowledge === "string"
        ? event.payload.demonstrated_knowledge
        : undefined;
  const communicationPreferences =
    Array.isArray(event.payload.communicationPreferences) || typeof event.payload.communicationPreferences === "string"
      ? event.payload.communicationPreferences
      : Array.isArray(event.payload.communication_preferences) || typeof event.payload.communication_preferences === "string"
        ? event.payload.communication_preferences
        : undefined;
  const userCalibration =
    Array.isArray(event.payload.userCalibration) || typeof event.payload.userCalibration === "string"
      ? event.payload.userCalibration
      : Array.isArray(event.payload.user_calibration) || typeof event.payload.user_calibration === "string"
        ? event.payload.user_calibration
        : undefined;
  const projectDirection =
    Array.isArray(event.payload.projectDirection) || typeof event.payload.projectDirection === "string"
      ? event.payload.projectDirection
      : Array.isArray(event.payload.project_direction) || typeof event.payload.project_direction === "string"
        ? event.payload.project_direction
        : undefined;
  const openQuestions =
    Array.isArray(event.payload.openQuestions) || typeof event.payload.openQuestions === "string"
      ? event.payload.openQuestions
      : Array.isArray(event.payload.open_questions) || typeof event.payload.open_questions === "string"
        ? event.payload.open_questions
        : undefined;
  const rejectedAlternatives =
    Array.isArray(event.payload.rejectedAlternatives) || typeof event.payload.rejectedAlternatives === "string"
      ? event.payload.rejectedAlternatives
      : Array.isArray(event.payload.rejected_alternatives) || typeof event.payload.rejected_alternatives === "string"
        ? event.payload.rejected_alternatives
        : undefined;
  const unresolvedRisks =
    Array.isArray(event.payload.unresolvedRisks) || typeof event.payload.unresolvedRisks === "string"
      ? event.payload.unresolvedRisks
      : Array.isArray(event.payload.unresolved_risks) || typeof event.payload.unresolved_risks === "string"
        ? event.payload.unresolved_risks
        : undefined;
  const recentCorrections =
    Array.isArray(event.payload.recentCorrections) || typeof event.payload.recentCorrections === "string"
      ? event.payload.recentCorrections
      : Array.isArray(event.payload.recent_corrections) || typeof event.payload.recent_corrections === "string"
        ? event.payload.recent_corrections
        : undefined;
  const orientationDelta =
    Array.isArray(event.payload.orientationDelta) || typeof event.payload.orientationDelta === "string"
      ? event.payload.orientationDelta
      : Array.isArray(event.payload.orientation_delta) || typeof event.payload.orientation_delta === "string"
        ? event.payload.orientation_delta
        : undefined;
  const redundancyMarkers =
    Array.isArray(event.payload.redundancyMarkers) || typeof event.payload.redundancyMarkers === "string"
      ? event.payload.redundancyMarkers
      : Array.isArray(event.payload.redundancy_markers) || typeof event.payload.redundancy_markers === "string"
        ? event.payload.redundancy_markers
        : undefined;

  if (
    !feedback &&
    taskSucceeded === undefined &&
    !missedContext &&
    communicationPreferences === undefined &&
    userCalibration === undefined &&
    projectDirection === undefined &&
    openQuestions === undefined &&
    rejectedAlternatives === undefined &&
    unresolvedRisks === undefined &&
    demonstratedKnowledge === undefined &&
    recentCorrections === undefined &&
    orientationDelta === undefined &&
    redundancyMarkers === undefined
  ) {
    return null;
  }

  return {
    packId: continuityOutcome.packId,
    goal: continuityOutcome.goal,
    outcomeDedupeKey: continuityOutcome.dedupeKey,
    outcomeTrigger: continuityOutcome.trigger,
    feedback,
    taskSucceeded,
    missedContext,
    communicationPreferences,
    userCalibration,
    projectDirection,
    openQuestions,
    rejectedAlternatives,
    unresolvedRisks,
    demonstratedKnowledge,
    recentCorrections,
    orientationDelta,
    redundancyMarkers,
  };
};

const explicitApprovalRequested = (event: RuntimeLifecycleEvent): boolean => {
  if (event.type === "operator.command") {
    return true;
  }
  const payload = event.payload;
  return (
    payload.approved === true ||
    payload.operatorApproved === true ||
    payload.operator_approved === true ||
    payload.allowColdSync === true ||
    payload.allow_cold_sync === true ||
    payload.policySignal === "operator_confirmed"
  );
};

const buildContinuityOutcomeColdItem = (event: RuntimeLifecycleEvent): RuntimeColdBatchItem | null => {
  const outcome = buildRuntimeContinuityOutcome(event);
  if (!outcome || !outcome.minimumReflectionPayload) {
    return null;
  }
  return {
    timestamp: outcome.occurredAt,
    role: "system",
    content: JSON.stringify(outcome, null, 2),
  };
};

const buildRawColdBatchItems = (event: RuntimeLifecycleEvent): RuntimeColdBatchItem[] => {
  const payload = event.payload;
  const directItems = payload.coldItems ?? payload.cold_items;
  if (Array.isArray(directItems)) {
    return directItems
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
      .map((entry) => normalizeTranscriptItem(entry))
      .filter((entry): entry is RuntimeColdBatchItem => entry !== null);
  }
  const transcript = payload.transcript;
  if (Array.isArray(transcript)) {
    return transcript
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
      .map((entry) => normalizeTranscriptItem(entry))
      .filter((entry): entry is RuntimeColdBatchItem => entry !== null);
  }
  const summary = asString(payload.summary) ?? asString(payload.result);
  if (!summary) {
    return [];
  }
  return [
    {
      timestamp: event.occurredAt,
      role: "system",
      content: `${event.type}: ${summary}`,
    },
  ];
};

const buildColdBatchItems = (event: RuntimeLifecycleEvent): RuntimeColdBatchItem[] => {
  const items = buildRawColdBatchItems(event);
  if (!event.workspaceId) return items;
  return items.map(item => ({ ...item, content: encodeArchivedTurn({
    workspaceId: event.workspaceId!, sessionId: event.sessionId,
    taskId: asString(event.payload.taskId) ?? asString(event.payload.task_id),
    goal: asString(event.payload.goal) ?? asString(event.payload.prompt) ?? "",
    content: item.content,
  }) }));
};

const shouldQueueHotWrite = (mode: RuntimeLifecycleMemoryMode, event: RuntimeLifecycleEvent): boolean => {
  if (mode !== "assist" && mode !== "auto") {
    return false;
  }
  return (
    checkpointsRequest(event) ||
    event.type === "session.started" ||
    event.type === "session.ended" ||
    event.type === "compact.started" ||
    event.type === "compact.completed" ||
    event.type === "turn.completed" ||
    event.type === "turn.failed" ||
    event.type === "tool.completed" ||
    event.type === "task.changed" ||
    event.type === "operator.command"
  );
};

// Cold ingest bills one credit per started KiB of the serialized item list.
const fitsColdBudget = (items: RuntimeColdBatchItem[], governor: ContinuityGovernorState): boolean => {
  const { maxColdItemsPerBatch, maxBudgetSats } = governor.effectivePolicy.governance.budgetCeilings;
  return items.length <= maxColdItemsPerBatch && Buffer.byteLength(JSON.stringify(items)) <= maxBudgetSats * 1024;
};

const shouldQueueColdBatch = (
  mode: RuntimeLifecycleMemoryMode,
  profile: RuntimeLifecycleProfile,
  event: RuntimeLifecycleEvent
): boolean => {
  if (buildColdBatchItems(event).length === 0) {
    return false;
  }
  if (mode === "auto" && profile.features.coldSync) {
    // A mid-turn evidence checkpoint is not a turn outcome and is never archived.
    return event.type === "turn.completed" || (event.type === "tool.completed" && event.payload.checkpointOnly !== true) || event.type === "operator.command";
  }
  if (mode === "assist") {
    return explicitApprovalRequested(event);
  }
  return false;
};

/** A write for a replaced identity that could not be moved aside. It waits, and does not count as a failed delivery. */
class HotWriteNotHeld extends Error {}

class UploadDispatchCanceled extends Error {
  constructor(readonly paused: boolean) { super("Upload approval changed during authentication."); }
}

export class RuntimeLifecycleManager {
  private readonly turnStarts = new Map<string, string>();
  private readonly recentDecisionPaths = new Map<string, string[]>();
  private readonly now: () => Date;
  private readonly hotWriteDebounceMs: number;
  private readonly coldBatchWindowMs: number;
  private readonly workerIntervalMs: number;
  private readonly maxQueueDepth: number;
  private readonly maxQueueAttempts: number;
  private timer: NodeJS.Timeout | null = null;
  private backgroundOperation: Promise<void> | null = null;
  /** Background revalidations of cached archive recall, by approval digest; stop() waits for them. */
  private readonly recallRevalidations = new Map<string, Promise<void>>();
  /** Bumped whenever a cached snapshot is dropped; a recall started before that may not restore it. */
  private readonly recallCacheGenerations = new Map<string, number>();
  private mutation: Promise<void> = Promise.resolve();
  private detachedFlush: Promise<void> | null = null;
  private readonly claimedQueueItems = new Set<string>();

  constructor(private readonly deps: RuntimeLifecycleDeps) {
    this.now = deps.now ?? (() => new Date());
    this.hotWriteDebounceMs = deps.hotWriteDebounceMs ?? DEFAULT_HOT_WRITE_DEBOUNCE_MS;
    this.coldBatchWindowMs = deps.coldBatchWindowMs ?? DEFAULT_COLD_BATCH_WINDOW_MS;
    this.workerIntervalMs = deps.workerIntervalMs ?? DEFAULT_WORKER_INTERVAL_MS;
    this.maxQueueDepth = deps.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH;
    this.maxQueueAttempts = deps.maxQueueAttempts ?? DEFAULT_MAX_QUEUE_ATTEMPTS;
  }

  /** Finish local writes saved by an interrupted process before the first
   * reader can see the daemon. Hosted work stays on the background path. */
  async restoreLocalHotWrites(): Promise<void> {
    await this.withLock(async () => {
      const governor = this.deps.loadContinuityGovernorState();
      if (governor.paused || !governor.memoryScope.includeHotMemory) return;
      const state = this.loadQueueState();
      this.holdForeignHotWrites(state);
      const restored = new Set<string>();
      for (const item of state.items) {
        if (item.kind !== "hot_write") continue;
        try {
	  const profile = this.deps.loadProfile(item.profileName);
	  if (!profile || !isLocalOnlyRuntimeProfile(profile) || profile.memoryMode === "off") continue;
	  await this.processQueueItem(item, true);
          restored.add(item.id);
        } catch { /* Keep the durable entry for the regular retry worker. */ }
      }
      if (restored.size) {
        state.items = state.items.filter(item => !restored.has(item.id));
        this.saveQueueState(state);
      }
    });
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      if (hotSyncEnabled()) {
				// Archive transport may be slow; it must not starve hot-memory sync.
				void this.withLock(async () => {
					if (this.deps.loadContinuityGovernorState().paused) return;
					const state = this.loadQueueState();
					this.importQueuedHotMemory(state);
					tickHotSyncManagers(this.deps.paths.state);
				}).catch(error => this.markFailure(error instanceof Error ? error.message : String(error)));
      }
      if (this.backgroundOperation) return;
      const operation = this.flushDueItems(false).catch((error) => {
        this.markFailure(error instanceof Error ? error.message : String(error));
      });
      this.backgroundOperation = operation;
      // Do not detach the error-health write from the operation stop awaits.
      void operation.then(
        () => { if (this.backgroundOperation === operation) this.backgroundOperation = null; },
        () => { /* Retain a failed health write so stop surfaces it. */ }
      );
    }, this.workerIntervalMs);
  }

  /** Local delivery times rank which history this machine keeps (see hot-use.ts). */
  private hotCheckpointLastUsed(): HotCheckpointLastUsed {
    // Read only when retention actually has to choose. Synced profiles retain
    // through the replica, which does not use local delivery times.
    let uses: Map<string, number> | null = null;
    return entry => (uses ??= readHotUse(this.deps.paths.state)).get(hotCheckpointUseKey(entry)) ?? 0;
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const operation = this.backgroundOperation;
    try { await operation; }
    finally {
      if (this.backgroundOperation === operation) this.backgroundOperation = null;
      await this.detachedFlush;
      await Promise.allSettled([...this.recallRevalidations.values()]);
      await this.mutation;
    }
  }

  async readActivity(lines: number = 50): Promise<RuntimeLifecycleActivity> {
    return {
      events: readJsonLines<RuntimeLifecycleEvent>(eventsFile(this.deps.paths.state), lines),
      actions: readJsonLines<RuntimeMemoryActionRecord>(actionsFile(this.deps.paths.state), lines),
    };
  }

  async recordContextPackResult(
    profileName: string | null,
    result: Record<string, unknown>,
    source: "command" | "daemon_proxy"
  ): Promise<RuntimeMemoryActionRecord | null> {
    const packId = asString(result.packId);
    if (!packId) {
      return null;
    }
    return this.withLock(async () => {
      const resolved = this.resolveProfile(profileName);
      return this.recordAction({
		eventId: null,
		profileName: resolved.profileName,
		type: "context_pack",
		status: "completed",
		mode: resolved.profile.memoryMode,
		reason: "Prepared explicit hosted context pack",
		queueItemId: null,
		details: {
		  packId,
		  source,
		  fragments: Array.isArray(result.fragments) ? result.fragments.length : 0,
		  contextChars: asString(result.contextText)?.length ?? 0,
		},
      });
    });
  }

  async handleEvent(request: RuntimeLifecycleEventRequest): Promise<RuntimeLifecycleEventResponse> {
    const response = await this.withLock(async () => {
      const state = this.loadQueueState();
      const { profileName, profile, secret } = this.resolveProfile(request.profileName ?? null);
      const localOnlyProfile = isLocalOnlyRuntimeProfile(profile);
      const encrypted = !localOnlyProfile && encryptedHotSyncRequired(this.deps.paths.state, profile);
      if (encrypted && !hotSyncEnabled()) throw new Error("Encrypted memory requires hot sync. Restart without CROSSHEAD_HOT_SYNC_ENABLED=false.");
      const event = this.hydrateEventFromPriorTurnStart(this.normalizeEvent(request, profileName));
      if(hotSyncEnabled() && !localOnlyProfile && event.workspaceId)getHotSyncManager({stateDir:this.deps.paths.state,origin:profile.apiBase,npub:profile.npub,nsec:secret.nsec,profileName}).activate(event.runtime,event.workspaceId);
      const continuity = this.deps.loadContinuityGovernorState();
      this.holdForeignHotWrites(state);
      if (hotSyncEnabled() && !continuity.paused) this.importQueuedHotMemory(state);
      // Apply capture policy before the event log as well as before hot storage.
      // This also covers a mode/pause change racing a native hook's status read.
      if (profile.memoryMode === "off" || profile.memoryMode === "manual" || continuity.paused) {
	delete event.payload.taskEvidence;
	delete event.payload.progress;
      }
      if (event.payload.progress !== undefined) event.payload.progress = normalizeProgress(event.payload.progress);
      if (event.payload.taskEvidence !== undefined) {
	event.payload.taskEvidence = normalizeTaskEvidence(event.payload.taskEvidence);
      }
      const policy = continuity.effectivePolicy;
      const pausedReason =
        continuity.pauseReasons.length > 0
          ? `Continuity governor paused runtime-managed work: ${continuity.pauseReasons.join(" | ")}`
          : "Continuity governor paused runtime-managed work";
      const warnings: string[] = [];
      const actions: RuntimeMemoryActionRecord[] = [];
      let inbox: RuntimeInboxHudState | null = null;
      let dreamReview: RuntimeDreamReviewHudState | null = null;
      let obligations: RuntimeObligationsHudState | null = null;
      let contextPack: Record<string, unknown> | null = null;

      if (state.processedEventIds.includes(event.eventId)) {
        const duplicate = this.recordAction({
          eventId: event.eventId,
          profileName,
          type: "duplicate_event",
          status: "skipped",
          mode: profile.memoryMode,
          reason: "Lifecycle event was already processed",
          queueItemId: null,
          details: { type: event.type },
        });
        actions.push(duplicate);
        return this.buildResponse(event, profile.memoryMode, state, inbox, dreamReview, obligations, contextPack, actions, warnings);
      }

      this.recordEvent(event);

      if ((event.type === "session.started" || event.type === "turn.started") && !localOnlyProfile && !hotSyncEnabled()) {
		const inboxRefresh = await this.refreshInboxHud(profileName, profile, secret, event);
		inbox = inboxRefresh.state;
		if (inboxRefresh.action) {
		  actions.push(inboxRefresh.action);
		}
		warnings.push(...inboxRefresh.warnings);
        const dreamRefresh = await this.refreshDreamReviewHud(profileName, profile, secret, event);
        dreamReview = dreamRefresh.state;
        if (dreamRefresh.action) {
          actions.push(dreamRefresh.action);
        }
        warnings.push(...dreamRefresh.warnings);
        const obligationsRefresh = await this.refreshObligationsHud(profileName, profile, secret, event);
        obligations = obligationsRefresh.state;
        if (obligationsRefresh.action) {
          actions.push(obligationsRefresh.action);
        }
        warnings.push(...obligationsRefresh.warnings);
      }

      if (event.type === "turn.started") {
        if (continuity.paused) {
          actions.push(
            this.recordAction({
              eventId: event.eventId,
              profileName,
              type: "mode_skip",
              status: "skipped",
              mode: profile.memoryMode,
              reason: pausedReason,
              queueItemId: null,
              details: {
                type: event.type,
                paused: true,
                activePatches: continuity.activePatches.map((patch) => patch.patchId),
              },
            })
          );
        } else if (profile.memoryMode === "off") {
          actions.push(
            this.recordAction({
              eventId: event.eventId,
              profileName,
              type: "mode_skip",
              status: "skipped",
              mode: profile.memoryMode,
              reason: "Automatic retrieval is disabled in off mode",
              queueItemId: null,
              details: { type: event.type },
            })
          );
        } else {
          const packRequest = buildPackRequest(event, continuity.memoryScope);

          if (!packRequest) {
            actions.push(
              this.recordAction({
                eventId: event.eventId,
                profileName,
                type: "context_pack",
                status: "skipped",
                mode: profile.memoryMode,
                reason: "turn.started event did not include a usable goal",
                queueItemId: null,
                details: { type: event.type },
              })
            );
          } else {
						if (localOnlyProfile || hotSyncEnabled()) {
							if (!hasHotMemoryOverride(packRequest)) {
								packRequest.hotMemorySnapshot = localOnlyProfile ? overlayHotWrites(readLocalHotMemory(this.deps.paths.state, HOT_SCOPE_ALL, profile), state.items, profile, () => continuity) : getHotSyncManager({stateDir:this.deps.paths.state,origin:profile.apiBase,npub:profile.npub,nsec:secret.nsec,profileName}).read();
							}
							contextPack = buildLocalOnlyContextPack(event, packRequest);
							actions.push(
								this.recordAction({
									eventId: event.eventId,
									profileName,
									type: "context_pack",
									status: "completed",
									mode: profile.memoryMode,
									reason: "Prepared local hot-memory turn context",
									queueItemId: null,
									details: {
										type: event.type,
										fragments: Array.isArray(contextPack.fragments) ? contextPack.fragments.length : 0,
										contextChars: asString(contextPack.contextText)?.length ?? 0,
										localOnly: true,
									},
								})
							);
						} else {
							const client = this.buildClient(profile, secret);
						await attachHotMemorySnapshot(client, packRequest, warnings);
						try {
							const hostedPack = await client.prepareContextPack(packRequest, `context_pack_v1-${createHash("sha256").update(event.eventId).digest("hex").slice(0, 48)}`);
							const localPack = buildLocalOnlyContextPack(event, packRequest);
							const hostedPackId = asString(hostedPack.packId);
							contextPack = {
								...localPack,
								...(hostedPackId ? { packId: hostedPackId } : {}),
							};
							this.persistClientSession(profileName, secret, client);
							this.markSuccess();
							actions.push(
								this.recordAction({
									eventId: event.eventId,
									profileName,
									type: "context_pack",
									status: "completed",
									mode: profile.memoryMode,
									reason: "Prepared deterministic turn context",
									queueItemId: null,
									details: {
										type: event.type,
										fragments: Array.isArray(contextPack.fragments) ? contextPack.fragments.length : 0,
										contextChars: asString(contextPack.contextText)?.length ?? 0,
					packId: asString(contextPack.packId),
					...(contextPack.recall ? { recall: contextPack.recall } : {}),
									},
								})
							);
						} catch (error) {
	      if (!isBillingBlockedError(error) && packRequest.recallPolicy === "bounded") {
		contextPack = buildLocalOnlyContextPack(event, packRequest);
		warnings.push(describeBoundedRecallFallback(error));
		actions.push(this.recordAction({ eventId: event.eventId, profileName, type: "context_pack", status: "failed",
		  mode: profile.memoryMode, reason: "Bounded recall unavailable; preserved free hot-memory delivery", queueItemId: null,
		  details: { type: event.type, freeFallback: true, failure: describeHostedFailure(error) } }));
	      } else {
	      if (!isBillingBlockedError(error)) throw error;
							contextPack = buildLocalOnlyContextPack(event, packRequest);
							this.persistClientSession(profileName, secret, client);
							this.markSuccess();
							const remediation = buildRuntimeBillingRemediation({
								status: error.status,
								code: error.code,
								message: error.message,
								details: error.details,
							});
							warnings.push(
								[
									"context pack requires payment or funding; continuing with free hot-memory transfer context",
									remediation ? formatRuntimeBillingRemediation(remediation) : null,
								]
									.filter((value): value is string => Boolean(value))
									.join(". ")
							);
							actions.push(
								this.recordAction({
									eventId: event.eventId,
									profileName,
									type: "context_pack",
									status: "skipped",
									mode: profile.memoryMode,
									reason: "Paid context pack unavailable; rendered free hot-memory transfer context",
									queueItemId: null,
									details: {
										type: event.type,
										paymentRequired: true,
										status: error.status,
										code: error.code,
									},
								})
							);
	      }
						}
						}
          }
        }
      }

      if (event.type === "turn.completed" || event.type === "turn.failed") {
        if (continuity.paused) {
          actions.push(
            this.recordAction({
              eventId: event.eventId,
              profileName,
              type: "mode_skip",
              status: "skipped",
              mode: profile.memoryMode,
              reason: pausedReason,
              queueItemId: null,
              details: {
                type: event.type,
                paused: true,
                activePatches: continuity.activePatches.map((patch) => patch.patchId),
              },
            })
          );
				} else if ((profile.memoryMode === "assist" || profile.memoryMode === "auto") && !localOnlyProfile && !hotSyncEnabled()) {
          const reflectionRequest = buildReflectionRequest(event);
          if (reflectionRequest) {
            const client = this.buildClient(profile, secret);
            try {
              const reflection = await client.reflectContextPack(reflectionRequest);
              this.persistClientSession(profileName, secret, client);
              this.markSuccess();
              actions.push(
                this.recordAction({
                  eventId: event.eventId,
                  profileName,
                  type: "context_reflect",
                  status: "completed",
                  mode: profile.memoryMode,
                  reason: "Applied context-pack reflection feedback",
                  queueItemId: null,
                  details: sanitizeValue({
                    heuristicUpdates: Array.isArray(reflection.heuristicUpdates)
                      ? reflection.heuristicUpdates.length
                      : 0,
                    flaggedWarmEntries: Array.isArray(reflection.flaggedWarmEntries)
                      ? reflection.flaggedWarmEntries.length
                      : 0,
                  }) as Record<string, unknown>,
                })
              );
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              this.persistClientSession(profileName, secret, client);
              const staleOrForeignPack = isUnknownOrForeignContextPackError(message);
              if (!staleOrForeignPack) {
                this.markFailure(message);
              }
              warnings.push(
                staleOrForeignPack
                  ? `context-pack reflection skipped (${message}); continuing with post-turn memory updates`
                  : `context-pack reflection failed (${message}); continuing with post-turn memory updates`
              );
              actions.push(
                this.recordAction({
                  eventId: event.eventId,
                  profileName,
                  type: "context_reflect",
                  status: staleOrForeignPack ? "skipped" : "failed",
                  mode: profile.memoryMode,
                  reason: staleOrForeignPack
                    ? "Hosted context-pack reflection rejected stale or foreign pack_id; continuing with post-turn memory updates"
                    : "Hosted context-pack reflection failed; continuing with post-turn memory updates",
                  queueItemId: null,
                  details: sanitizeValue({
                    error: message,
                    packId: reflectionRequest.packId,
                  }) as Record<string, unknown>,
                })
              );
            }
          }
	} else if (profile.memoryMode === "manual" || profile.memoryMode === "off") {
          actions.push(
            this.recordAction({
              eventId: event.eventId,
              profileName,
              type: "mode_skip",
              status: "skipped",
              mode: profile.memoryMode,
              reason: "Automatic reflection is disabled in off/manual mode",
              queueItemId: null,
              details: { type: event.type },
            })
          );
        }
      }

      // A turn's own start decides which requests came before it. Its later captures do not move it.
      const turnKey = event.turnId ? JSON.stringify([profileName, event.runtime, event.workspaceId, event.sessionId, event.turnId]) : null;
      if (turnKey && event.type === "turn.started" && !this.turnStarts.has(turnKey)) {
        this.turnStarts.set(turnKey, event.occurredAt);
        if (this.turnStarts.size > 500) this.turnStarts.delete(this.turnStarts.keys().next().value!);
      }
      const startedAt = turnKey ? this.turnStarts.get(turnKey) : undefined;
      if (shouldQueueHotWrite(profile.memoryMode, event) && (event.type !== "turn.started" || localOnlyProfile || hotSyncEnabled())) {
        if (continuity.paused) {
          actions.push(
            this.recordAction({
              eventId: event.eventId,
              profileName,
              type: "mode_skip",
              status: "skipped",
              mode: profile.memoryMode,
              reason: pausedReason,
              queueItemId: null,
              details: { type: event.type, paused: true },
            })
          );
        } else if (!automaticHotWritesEnabled(policy)) {
          actions.push(
            this.recordAction({
              eventId: event.eventId,
              profileName,
              type: "mode_skip",
              status: "skipped",
              mode: profile.memoryMode,
              reason: "Automatic hot-memory writes are disabled by continuity policy",
              queueItemId: null,
              details: { type: event.type, policy: "memory.hotWriteMode=off" },
						})
					);
				} else {
					if (hotSyncEnabled() && !localOnlyProfile) {
						const manager=getHotSyncManager({stateDir:this.deps.paths.state,origin:profile.apiBase,npub:profile.npub,nsec:secret.nsec,profileName});
						const scope=workspaceHotScope(event.runtime,event.workspaceId) ?? "shared";
						const current=parseStructuredHotState(String(manager.readWorkspace(event.runtime,event.workspaceId ?? "").content ?? ""));
						const hot=buildHotState(current,event,this.hotCheckpointLastUsed(),startedAt);
						const checkpoints=Array.isArray(hot.continuityCheckpoints)?hot.continuityCheckpoints:[];
						const last=checkpoints[checkpoints.length-1] as Record<string,unknown>|undefined;
						// Each capture is a new synced record. One host Stop reports the same turn
						// twice (turn.completed or turn.failed, then session.ended), and mid-turn
						// snapshots precede both. Earlier captures of this turn are superseded, and
						// an identical repeat is not written at all, so one turn never crowds
						// earlier sessions out of the bounded synced document. An explicit
						// remember is its own record and never replaces, or is replaced by, a turn.
						const lastTurnKey=last && typeof last.turnId === "string" ? last.turnId : event.turnId;
						const priorSameTurn=last && lastTurnKey && event.sessionId ? (Array.isArray(current.continuityCheckpoints)?current.continuityCheckpoints:[]).map(asRecord).filter((c):c is Record<string,unknown>=>Boolean(c) && c!.sessionId === event.sessionId && c!.turnId === lastTurnKey && (c!.origin === "remember") === (last.origin === "remember") && typeof c!.id === "string" && c!.id !== event.eventId) : [];
						// Retire exactly the turns this capture carried on or answered (see replacedTurns), never one that only fell outside a limit.
						const replaced=last && last.origin !== "remember" ? replacedTurns(current.continuityCheckpoints,{runtime:event.runtime,workspaceId:event.workspaceId,sessionId:event.sessionId,turnId:event.turnId,goal:asString(event.payload.goal) ?? "",summary:String(last.summary ?? ""),occurredAt:event.occurredAt,...(startedAt && event.type !== "turn.started" ? {startedAt} : {})}) : {answered:[]};
						const replacedIds=new Set([...(replaced.carried ? [replaced.carried] : []),...replaced.answered].map(c=>c.turnId));
						const answered=replacedIds.size ? (current.continuityCheckpoints as unknown[]).map(asRecord).filter(c=>c && isUnfinished(c) && c.runtime === event.runtime && c.sessionId === event.sessionId && replacedIds.has(typeof c.turnId === "string" ? c.turnId : null) && typeof c.id === "string" && c.id !== event.eventId).map(c=>String(c!.id)) : [];
						const sameTurn=[...new Set([...priorSameTurn.map(c=>String(c.id)),...answered])];
						const repeatsPrior=Boolean(last) && priorSameTurn.some(c=>String(c.goal ?? "") === String(last!.goal ?? "") && String(c.summary ?? "") === String(last!.summary ?? "") && JSON.stringify(c.evidence ?? null) === JSON.stringify(last!.evidence ?? null));
						// An import replaces any earlier synced import in this scope (the scope is already per
						// runtime and workspace), so repeats and new capsules never pile up large records.
						const lastTurnId=last && typeof last.turnId === "string" ? last.turnId : null;
						const sameImport=lastTurnId?.startsWith(IMPORTED_HANDOFF_TURN_PREFIX) ? (Array.isArray(current.continuityCheckpoints)?current.continuityCheckpoints:[]).map(asRecord).filter(c=>c && typeof c.turnId === "string" && c.turnId.startsWith(IMPORTED_HANDOFF_TURN_PREFIX) && typeof c.id === "string" && c.id !== event.eventId).map(c=>String(c!.id)) : [];
						// Copies that older clients saved for the same turn are hidden when reading;
						// retire them with this capture so they stop holding retention slots.
						const supersededIds=[...new Set([...(Array.isArray(event.payload.supersedes) ? event.payload.supersedes.filter((v):v is string=>typeof v === "string") : []),...sameTurn,...sameImport,...manager.hiddenDuplicateIds(event.runtime,event.workspaceId ?? "")])];
						// Events that add no checkpoint leave the list unchanged and record nothing.
						const changed=Boolean(last) && hot.continuityCheckpoints !== current.continuityCheckpoints;
						const carriesLinks=Array.isArray(event.payload.supersedes) || Array.isArray(event.payload.conflictsWith);
						if(changed && repeatsPrior && !carriesLinks) {
							actions.push(this.recordAction({eventId:event.eventId,profileName,type:"hot_write",status:"skipped",mode:profile.memoryMode,reason:"This turn's checkpoint is already saved",queueItemId:null,details:{type:event.type,storage:"local",duplicateOf:sameTurn}}));
						} else if(last && changed) {
						const savedAt=manager.capture(scope,{id:event.eventId,runtime:event.runtime,workspaceId:event.workspaceId ?? "",occurredAt:typeof last.occurredAt === "string" ? last.occurredAt : event.occurredAt,goal:String(last.goal ?? ""),summary:String(last.summary ?? ""),sessionId:event.sessionId,turnId:typeof last.turnId === "string" ? last.turnId : event.turnId,...(last.origin === "remember" ? {origin:"remember" as const} : {}),...(supersededIds.length ? {supersedes:supersededIds} : {}),...(Array.isArray(event.payload.conflictsWith) ? {conflictsWith:event.payload.conflictsWith.filter((v):v is string=>typeof v === "string")} : {}),...(last.evidence ? {evidence:last.evidence} : {})},!isUnfinished(last) && last.occurredAt !== event.occurredAt);
							// Compare later completions with the time the request was saved under, not the clock it replaced.
							if(turnKey && event.type === "turn.started" && startedAt === event.occurredAt) this.turnStarts.set(turnKey,savedAt);
							actions.push(this.recordAction({eventId:event.eventId,profileName,type:"hot_write",status:"completed",mode:profile.memoryMode,reason:"Saved hot memory on this machine; cloud sync pending",queueItemId:null,details:{type:event.type,storage:"local"}}));
						}
					} else {
					const scope = event.runtime || undefined;
					const partitionScope = workspaceHotScope(scope, event.workspaceId);
					const client = localOnlyProfile ? null : this.buildClient(profile, secret);
					const readHot = async (name: string | undefined) => client
						? client.readHotMemory(name) : readLocalHotMemory(this.deps.paths.state, name, profile);
					const alias = await readHot(scope);
					const partition = partitionScope === scope ? alias : await readHot(partitionScope);
					if (client) this.persistClientSession(profileName, secret, client);
					const currentHot = selectWorkspaceHotState(
						parseStructuredHotState(String(partition.content ?? "")), parseStructuredHotState(String(alias.content ?? "")), event.workspaceId
					);
					// Retry scheduling may reorder the queue. A claimed item can also
					// be followed by another snapshot before the claim is released.
					let pending: Extract<RuntimeQueueItem, {kind:"hot_write"}> | undefined;
					for (const item of state.items) {
						if (item.kind !== "hot_write" || item.profileName !== event.profileName ||
							item.payload.scope !== scope || item.workspaceId !== event.workspaceId || this.foreignHotWrite(item, profile)) continue;
						if (!localOnlyProfile || !pending || !newerHotSnapshot(pending.payload.hotState, item.payload.hotState))
							pending = item;
					}
					// A delayed retry may predate a successor already committed to disk.
					const base = pending && !(localOnlyProfile && pending.attempts > 0 && newerHotSnapshot(currentHot, pending.payload.hotState))
						? pending.payload.hotState : currentHot;
					const hotState = buildHotState(base, event, this.hotCheckpointLastUsed(), startedAt);
					// Event time is supplied by the host and may go backwards. Keep
					// local snapshot updates ordered even when a late event needs a
					// retry. Each checkpoint still carries its actual occurrence time.
					if (localOnlyProfile) {
						const prior = Math.max(Date.parse(String(base.updatedAt)) || 0, Date.parse(String(currentHot.updatedAt)) || 0);
						if (prior >= Date.parse(event.occurredAt) && prior < 8.64e15)
							hotState.updatedAt = new Date(prior + 1).toISOString();
					}
					const queued = this.enqueueHotWrite(state, event, hotState, {
						identityScope: captureScope(profile, event.workspaceId ?? ""),
						immediate: event.type === "compact.started" || event.type === "compact.completed" || event.type === "turn.started" || event.payload.checkpointOnly === true,
					});
					// A usage limit can follow at once, and the next tool may open within the debounce window.
					// An older write already in flight would land on top, so then this one waits its turn.
					if (localOnlyProfile && (event.type === "turn.started" || event.payload.checkpointOnly === true) &&
						!state.items.some(item => item.key === queued.key && this.claimedQueueItems.has(item.id))) {
						try {
							await this.processQueueItem(queued);
							state.items = state.items.filter(item => item !== queued);
						} catch { /* The durable queue entry is retried. */ }
					}
					actions.push(
						this.recordAction({
							eventId: event.eventId,
							profileName,
							type: "hot_write",
							status: "queued",
							mode: profile.memoryMode,
							reason: "Queued debounced hot-memory update",
							queueItemId: queued.id,
							details: {
								type: event.type,
								sessionId: event.sessionId,
								workspaceId: event.workspaceId,
							},
						})
					);
				}
					}
			} else if (
				event.type === "session.started" ||
				event.type === "session.ended" ||
				event.type === "compact.started" ||
				event.type === "compact.completed" ||
				event.type === "turn.completed" ||
				event.type === "turn.failed" ||
				event.type === "tool.completed" ||
				event.type === "task.changed" ||
				event.type === "operator.command"
      ) {
        actions.push(
          this.recordAction({
            eventId: event.eventId,
            profileName,
            type: "mode_skip",
            status: "skipped",
            mode: profile.memoryMode,
            reason: "Automatic hot-memory writes are disabled for the current mode",
            queueItemId: null,
            details: { type: event.type },
          })
        );
      }

      const warmCandidates = encrypted || event.payload.checkpointOnly === true ? [] : buildWarmPromotionCandidates(event);
      if (warmCandidates.length > 0) {
        if (continuity.paused) {
          actions.push(
            this.recordAction({
              eventId: event.eventId,
              profileName,
              type: "mode_skip",
              status: "skipped",
              mode: profile.memoryMode,
              reason: pausedReason,
              queueItemId: null,
              details: {
                type: event.type,
                paused: true,
                candidates: warmCandidates.length,
              },
            })
          );
        } else {
          const allowAutomaticCommit = profile.memoryMode === "auto" && profile.features.autoWarmPromotion;
          const explicitApproval = explicitApprovalRequested(event);
          let committedWarmWrites = 0;
          for (const candidate of warmCandidates) {
            const policyDecision = automaticWarmCommitDecision(policy, {
              explicit: candidate.scoring.explicit,
              explicitApproval,
              autoModeEnabled: allowAutomaticCommit,
              candidateConfidence: candidate.inferred.confidence,
              committedCount: committedWarmWrites,
            });
            if (policyDecision.commit) {
              const queued = this.enqueueWarmCommit(state, event, candidate, profile, committedWarmWrites);
              committedWarmWrites += 1;
              actions.push(
                this.recordAction({
                  eventId: event.eventId,
                  profileName,
                  type: "warm_commit",
                  status: "queued",
                  mode: profile.memoryMode,
                  reason: `${candidate.reason}; ${policyDecision.reason}`,
                  queueItemId: queued.id,
                  details: {
                    ...(sanitizeValue(candidate) as Record<string, unknown>),
                    policyDecision: policyDecision.reason,
                  },
                })
              );
            } else if (
              profile.memoryMode === "manual" ||
              profile.memoryMode === "assist" ||
              profile.memoryMode === "auto"
            ) {
              actions.push(
                this.recordAction({
                  eventId: event.eventId,
                  profileName,
                  type: "warm_proposal",
                  status: "completed",
                  mode: profile.memoryMode,
                  reason: `${candidate.reason}; ${policyDecision.reason}`,
                  queueItemId: null,
                  details: {
                    ...(sanitizeValue(candidate) as Record<string, unknown>),
                    policyDecision: policyDecision.reason,
                  },
                })
              );
            }
          }
        }
      }

      const transcriptColdBatchItems = buildColdBatchItems(event);
      const scope = mergeAllowedScopeWithGovernor(event.payload.allowedScope ?? event.payload.allowed_scope, continuity.memoryScope);
      const coldAllowed = !encrypted && !continuity.invalidConfiguration && !localOnlyProfile && profile.features.coldSync && scope.includeColdMemory &&
	policy.governance.budgetCeilings.maxBudgetSats > 0;
      const continuityOutcomeItems: RuntimeColdBatchItem[] = [];
      let capture: DreamCaptureGrant | undefined;
      let capturedTurnId: string | undefined;
      let duplicateTurn = false;
      let captureSkip: string | null = null;
      if (!encrypted && hotSyncEnabled() && (event.type === "turn.completed" || event.type === "turn.failed")) {
	const decision = dreamCaptureDecision(this.deps.paths.state, profile, event.workspaceId, continuity,
	  request.payload?.allowColdSync === true || request.payload?.allow_cold_sync === true);
	if (!decision.grant || !scope.includeHotMemory || !scope.includeWarmMemory || !scope.includeColdMemory) {
	  captureSkip = decision.grant ? "The turn excludes hot, warm or cold memory." : decision.reason;
	} else {
	  // Never recover paid evidence from the historical event log. The
	  // current callback must supply the goal and summary itself.
	  const outcome = scheduledTurnOutcome({ ...event, payload: request.payload ?? {} }, getHotSyncManager({
	    stateDir: this.deps.paths.state, origin: profile.apiBase, npub: profile.npub, nsec: secret.nsec, profileName,
	  }));
	  if (!outcome) {
	    captureSkip = "A completed turn needs session and turn IDs, a goal and a substantive summary.";
	  } else if (state.capturedTurnIds?.includes(outcome.dedupeKey)) {
	    duplicateTurn = true;
	    captureSkip = "This turn already supplied evidence for scheduled reflection.";
	  } else {
	    capture = decision.grant;
	    capturedTurnId = outcome.dedupeKey;
	    continuityOutcomeItems.push({ role: "system", timestamp: outcome.occurredAt, content: JSON.stringify(outcome) });
	  }
	}
      } else if (!hotSyncEnabled() && coldAllowed && (profile.memoryMode === "assist" || profile.memoryMode === "auto")) {
	const item = buildContinuityOutcomeColdItem(event);
	if (item) continuityOutcomeItems.push(item);
      }
      const wantsTranscriptColdBatch = coldAllowed && !duplicateTurn && shouldQueueColdBatch(profile.memoryMode, profile, event);
      const wantsContinuityOutcomeBatch = continuityOutcomeItems.length > 0;

      if (wantsTranscriptColdBatch || wantsContinuityOutcomeBatch) {
        if (continuity.paused) {
          actions.push(
            this.recordAction({
              eventId: event.eventId,
              profileName,
              type: "mode_skip",
              status: "skipped",
              mode: profile.memoryMode,
              reason: pausedReason,
              queueItemId: null,
              details: {
                type: event.type,
                paused: true,
                transcriptItems: transcriptColdBatchItems.length,
                continuityOutcomeItems: continuityOutcomeItems.length,
              },
            })
          );
        } else {
          let queuedTranscriptItems: RuntimeColdBatchItem[] = [];
          let transcriptDecisionReason: string | null = null;

          if (wantsTranscriptColdBatch) {
            const coldDecision = automaticColdBatchDecision(policy, {
              explicitApproval: explicitApprovalRequested(event),
              autoModeEnabled: profile.memoryMode === "auto" && profile.features.coldSync,
              itemCount: transcriptColdBatchItems.length,
            });
            transcriptDecisionReason = coldDecision.reason;
            if (coldDecision.allowed) {
              queuedTranscriptItems = transcriptColdBatchItems.slice(0, coldDecision.maxItems);
              if (queuedTranscriptItems.length === 0) {
                actions.push(
                  this.recordAction({
                    eventId: event.eventId,
                    profileName,
                    type: "mode_skip",
                    status: "skipped",
                    mode: profile.memoryMode,
                    reason: "Continuity policy reduced cold-memory batching budget to zero items",
                    queueItemId: null,
                    details: { type: event.type },
                  })
                );
              }
            } else if (!wantsContinuityOutcomeBatch) {
              actions.push(
                this.recordAction({
                  eventId: event.eventId,
                  profileName,
                  type: "mode_skip",
                  status: "skipped",
                  mode: profile.memoryMode,
                  reason: coldDecision.reason,
                  queueItemId: null,
                  details: { type: event.type, items: transcriptColdBatchItems.length },
                })
              );
            }
          }

	  if (capturedTurnId) {
	    if (fitsColdBudget([...continuityOutcomeItems, ...queuedTranscriptItems], continuity)) {
	      state.capturedTurnIds = [...(state.capturedTurnIds ?? []), capturedTurnId].slice(-MAX_TRACKED_EVENT_IDS);
	    } else {
	      captureSkip = "The cold batch has no budget for additional dream evidence.";
	      continuityOutcomeItems.length = 0;
	      capture = undefined;
	    }
	  }
          const finalColdBatchItems = [...continuityOutcomeItems, ...queuedTranscriptItems];
	  if (finalColdBatchItems.length && !fitsColdBudget(finalColdBatchItems, continuity)) {
	    captureSkip = "Cold batch exceeds this workspace's budget.";
	    finalColdBatchItems.length = 0;
	  }
          if (finalColdBatchItems.length > 0) {
	    const queued = this.enqueueColdBatch(state, event, finalColdBatchItems, continuity, captureScope(profile, event.workspaceId ?? ""), capture);
            const reason = continuityOutcomeItems.length > 0
              ? transcriptDecisionReason && queuedTranscriptItems.length > 0
                ? `${transcriptDecisionReason}; included structured continuity outcome evidence`
                : transcriptDecisionReason
                  ? `Queued structured continuity outcome evidence; ${transcriptDecisionReason}`
                  : "Queued structured continuity outcome evidence for scheduled reflection"
              : transcriptDecisionReason ?? "Queued cold-memory batch";
            actions.push(
              this.recordAction({
                eventId: event.eventId,
                profileName,
                type: "cold_batch",
                status: "queued",
                mode: profile.memoryMode,
                reason,
                queueItemId: queued.id,
                details: {
                  items: queued.payload.items.length,
                  transcriptItems: queuedTranscriptItems.length,
                  structuredOutcomeItems: continuityOutcomeItems.length,
                  originalTranscriptItems: transcriptColdBatchItems.length,
                },
              })
            );
          }
        }
      } else if (!captureSkip && transcriptColdBatchItems.length > 0 && profile.memoryMode !== "off" && profile.memoryMode !== "manual") {
        actions.push(
          this.recordAction({
            eventId: event.eventId,
            profileName,
            type: "mode_skip",
            status: "skipped",
            mode: profile.memoryMode,
            reason: "Cold-memory batching requires auto mode or explicit approval",
            queueItemId: null,
            details: { type: event.type },
          })
        );
      }

      if (captureSkip && !continuity.paused && (profile.memoryMode === "assist" || profile.memoryMode === "auto")) {
	actions.push(this.recordAction({
	  eventId: event.eventId, profileName, type: "context_reflect", status: "skipped", mode: profile.memoryMode,
	  reason: captureSkip, queueItemId: null, details: { type: event.type, scheduled: true },
	}));
      }
      state.processedEventIds = [...state.processedEventIds, event.eventId].slice(-MAX_TRACKED_EVENT_IDS);
      this.saveQueueState(state);
      const processedState = hotSyncEnabled() ? state : await this.processDueItems(state, false);

      if (processedState.items.length > this.maxQueueDepth) {
        warnings.push("Local runtime queue is under backpressure");
      }

      const result = this.buildResponse(event, profile.memoryMode, processedState, inbox, dreamReview, obligations, contextPack, actions, warnings);
      if (event.workspaceId?.startsWith("repo:") && !continuity.paused && (localOnlyProfile || hotSyncEnabled()) &&
          (profile.memoryMode === "assist" || profile.memoryMode === "auto") &&
          mergeAllowedScopeWithGovernor(event.payload.allowedScope,continuity.memoryScope).includeHotMemory) {
        // Separate from the hosted pack. Neither caller-supplied snapshots nor
        // remote context text may contribute a decision.
        const key = JSON.stringify([profileName,profile.npub,event.workspaceId,event.runtime,event.sessionId]);
        const files = normalizeTaskEvidence(event.payload.taskEvidence)?.sources.flatMap(s => sourceFilePath(s.source) ?? []) ?? [];
        if (files.length && event.sessionId) {
          this.recentDecisionPaths.set(key,[...new Set([...files,...(this.recentDecisionPaths.get(key) ?? [])])].slice(0,8));
          if (this.recentDecisionPaths.size > 100) this.recentDecisionPaths.delete(this.recentDecisionPaths.keys().next().value!);
        }
        if (event.type === "session.ended") this.recentDecisionPaths.delete(key);
        if (event.type === "turn.started" && typeof event.payload.goal === "string" && event.payload.goal.trim()) {
          try {
            const all = readDecisions({stateDir:this.deps.paths.state,origin:profile.apiBase,npub:profile.npub,nsec:secret.nsec,profileName},event.workspaceId);
            const lines = decisionPointers(all,event.runtime,event.payload.goal,this.recentDecisionPaths.get(key),event.workspaceId.slice(5));
            if (lines.length) result.decisionNotices = lines;
          } catch { warnings.push("Could not verify the project's decision history"); }
          try {
            const {lines} = lessonControl({stateDir:this.deps.paths.state,origin:profile.apiBase,npub:profile.npub,nsec:secret.nsec,profileName},
              event.workspaceId,{action:"pointers",prompt:event.payload.goal});
            if (Array.isArray(lines) && lines.length) result.lessonNotices=lines;
          } catch { warnings.push("Could not verify project lessons"); }
          this.recentDecisionPaths.delete(key);
        }
      }
      return result;
    });
		// Only the opted-in turn waits for hosted recall. Hot capture and other turns keep the local path.
		if (hotSyncEnabled() && response.contextPack && response.event.type === "turn.started" &&
				response.event.payload.recallPolicy === "bounded" && (response.mode === "assist" || response.mode === "auto")) {
			await this.appendVerifiedArchiveRecall(response, response.contextPack);
		}
		return response;
	}

	private async appendVerifiedArchiveRecall(response: RuntimeLifecycleEventResponse, contextPack: Record<string, unknown>): Promise<void> {
		const { event } = response;
		const workspaceId = event.workspaceId;
		if (!workspaceId) return;
		let resolved: ReturnType<RuntimeLifecycleManager["resolveProfile"]>;
		let goal: string | null, scope: Record<string, unknown> | null;
		let approval: ReturnType<typeof findArchiveRecallApproval>;
		let cached: ReturnType<typeof readCachedArchiveRecall> = null;
		try {
			resolved = this.resolveProfile(event.profileName);
			if (isLocalOnlyRuntimeProfile(resolved.profile)) return;
			const governor = this.deps.loadContinuityGovernorState();
			const request = buildPackRequest(event, governor.memoryScope);
			goal = asString(request?.goal);
			scope = asRecord(request?.allowedScope);
			if (!goal || !scope || governor.paused || (!scope.includeWarmMemory && !scope.includeColdMemory)) return;
			approval = findArchiveRecallApproval(this.deps.paths.state, resolved.profile, workspaceId, goal, event.runtime);
			if (!approval || !archiveApprovalFitsScope(approval, scope)) return;
			// A turn that overlaps the previous turn's revalidation waits for its outcome
			// (within the normal deadline), so a refused snapshot is never served twice.
			const pending = this.recallRevalidations.get(approval.sha256);
			if (pending) await Promise.race([pending, new Promise(resolve => setTimeout(resolve, RECALL_TIMEOUT_MS).unref?.())]);
			// A snapshot verified on an earlier turn is served now; the hosted call
			// (which bills and reports superseded records) runs off the critical path.
			cached = this.recallRevalidations.has(approval.sha256) ||
				(resolved.profile.memoryMode !== "assist" && resolved.profile.memoryMode !== "auto")
				? null : readCachedArchiveRecall(this.deps.paths.state, resolved.profile, workspaceId, approval);
		} catch (error) {
			response.warnings.push(describeBoundedRecallFallback(error));
			return;
		}
		const { profileName } = resolved;
		if (cached && cached.snapshot.sources.every(source => source.kind === "warm_memory"
				? scope.includeWarmMemory === true : scope.includeColdMemory === true)) {
			// The pack billed for this turn is created by the background request; outcomes
			// must not be attributed to the earlier pack, so this turn carries no pack id.
			contextPack.verifiedArchiveContext = renderArchiveRecall(cached.snapshot);
			try {
				response.actions.push(this.recordAction({
					eventId: event.eventId, profileName, type: "context_pack", status: "completed", mode: response.mode,
					reason: "Served verified archive recall from the local cache; revalidating", queueItemId: null,
					details: { cachedPackId: cached.packId, verifiedArchiveRecall: true, cachedArchiveRecall: true },
				}));
			} catch {
				response.warnings.push("Could not record the hosted archive recall result locally.");
			}
			const key = approval.sha256;
			const revalidation: Promise<void> = this.liveArchiveRecall(response, null, resolved, goal!, scope!, approval)
				.catch(() => undefined).finally(() => { if (this.recallRevalidations.get(key) === revalidation) this.recallRevalidations.delete(key); });
			this.recallRevalidations.set(key, revalidation);
			return;
		}
		await this.liveArchiveRecall(response, contextPack, resolved, goal, scope, approval);
	}

	/**
	 * The hosted recall call and its verification. With a target pack, the
	 * verified snapshot is delivered on this turn; without one (background
	 * revalidation) it only refreshes or drops the local cache.
	 */
	private async liveArchiveRecall(
		response: RuntimeLifecycleEventResponse, target: Record<string, unknown> | null,
		resolved: ReturnType<RuntimeLifecycleManager["resolveProfile"]>, goal: string, scope: Record<string, unknown>,
		approval: NonNullable<ReturnType<typeof findArchiveRecallApproval>>,
	): Promise<void> {
		const { event } = response;
		const workspaceId = event.workspaceId!;
		const warnings = target ? response.warnings : [];
		const generation = this.recallCacheGenerations.get(approval.sha256) ?? 0;
		let attemptedProfile: string | null = null;
		let packId: string | null = null;
		let verified = false;
		let failure: ReturnType<typeof describeHostedFailure> | undefined;
		try {
			const { profileName, profile, secret } = resolved;
			const client = this.buildClient(profile, secret);
			attemptedProfile = profileName;
			const hosted = await client.requestArchiveRecall({
				goal,
				workspaceId,
				runtimeHost: approval.runtimeHost,
				allowedScope: { ...scope, includeHotMemory: false, includeLayeredContext: false },
				includeResumeBrief: false,
				budget: ARCHIVE_RECALL_BUDGET,
			}, `context_pack_v1-${createHash("sha256").update(event.eventId).digest("hex").slice(0, 48)}`);

			packId = archivePackId(hosted?.packId);
			const snapshot = readArchiveRecallSnapshot(hosted, workspaceId, goal);
			// Recheck policy and the local trust anchor after the request.
			const currentProfile = this.deps.loadProfile(profileName);
			const currentSecret = this.deps.loadSecret(profileName);
			const sameIdentity = currentProfile?.npub === profile.npub && currentProfile.apiBase === profile.apiBase &&
				currentSecret?.nsec === secret.nsec;
			if (sameIdentity && !isSessionWriteStale(currentSecret.session, client.session())) {
				this.persistClientSession(profileName, currentSecret, client);
			}
			const currentGovernor = this.deps.loadContinuityGovernorState();
			const currentScope = asRecord(buildPackRequest(event, currentGovernor.memoryScope)?.allowedScope);
			if (sameIdentity && currentScope && !currentGovernor.paused &&
					(currentProfile.memoryMode === "assist" || currentProfile.memoryMode === "auto")) {
				const currentApproval = findArchiveRecallApproval(this.deps.paths.state, currentProfile, workspaceId, goal, event.runtime);
				if (packId && snapshot && currentApproval && currentApproval.sha256 === approval.sha256 &&
						verifyArchiveRecall(currentProfile, currentApproval, snapshot) &&
						snapshot.sources.every(source => source.kind === "warm_memory"
							? currentScope.includeWarmMemory === true : currentScope.includeColdMemory === true)) {
					if (target) {
						target.verifiedArchiveContext = renderArchiveRecall(snapshot);
						target.packId = packId;
					}
					verified = true;
					// A concurrent recall that dropped the entry since this one started wins.
					try { if ((this.recallCacheGenerations.get(approval.sha256) ?? 0) === generation) writeCachedArchiveRecall(this.deps.paths.state, currentProfile, currentApproval, snapshot, packId); }
					catch { /* Without a cache entry the next turn waits for the live call, as before. */ }
				}
			}
			if (!verified) warnings.push("Hosted archive recall was withheld. Only hot context was delivered.");
		} catch (error) {
			failure = describeHostedFailure(error);
			warnings.push(describeBoundedRecallFallback(error));
		} finally {
			// A cached snapshot that did not verify live is not served again.
			if (!verified) {
				this.recallCacheGenerations.set(approval.sha256, (this.recallCacheGenerations.get(approval.sha256) ?? 0) + 1);
				try { dropCachedArchiveRecall(this.deps.paths.state, resolved.profile, workspaceId, approval.sha256); }
				catch { /* The approval digest still guards any later use. */ }
			}
			if (attemptedProfile) {
				try {
					const action = this.recordAction({
						eventId: event.eventId,
						profileName: attemptedProfile,
						type: "context_pack",
						status: failure ? "failed" : "completed",
						mode: response.mode,
						reason: verified ? (target ? "Verified archive recall against a local approval" : "Revalidated cached archive recall") : (target ? "Hosted archive recall withheld" : "Cached archive recall failed revalidation; withheld from later turns"),
						queueItemId: null,
						details: {
							...(packId ? { packId } : {}),
							verifiedArchiveRecall: verified,
							...(failure ? { failure } : {}),
							...(target ? {} : { cachedArchiveRecall: true, revalidation: true }),
						},
					});
					if (target) response.actions.push(action);
				} catch {
					warnings.push("Could not record the hosted archive recall result locally.");
				}
			}
		}
	}

  // A failed batch is retained in the same atomic file as pending work. It
  // can't be claimed by a flush, coalesced with new captures or block updates.
  async failedUploads(action: string, id?: string, profileName?: string) {
    return this.withLock(async () => {
      const name = profileName ?? this.deps.loadDefaultProfileName();
      if (!name) throw new Error("Choose a profile with --profile");
      const state = this.loadQueueState();
      const failed = (state.failedCold ?? []).filter(f => f.item.profileName === name);
      if (action === "list") {
        return failed.map(({ item, reason, failedAt }) => ({
          id: item.id, failedAt, reason, attempts: item.attempts, items: item.payload.items.length,
        }));
      }
      if (action !== "retry" && action !== "discard") throw new Error("Expected list, retry or discard");
      const entry = failed.find(f => f.item.id === id);
      if (!id || !entry) throw new Error("Failed upload not found for this profile");
      if (action === "retry") {
        const { item } = entry;
        const profile = this.queueProfile(name);
        if (item.kind !== "cold_batch" || !profile || !this.canSendCold(item, profile) ||
            this.deps.loadContinuityGovernorState().paused || state.items.some(i => i.id === id)) {
          throw new Error("Cannot retry under the current profile or policy. Failed upload retained.");
        }
        // Keep the exact body, destination and authorization. Normal dispatch
        // rechecks these and honors existing billing and rate-limit pauses.
        state.items.push({
          ...item, sealed: true, attempts: 0, availableAt: this.now().toISOString(),
          recovery: { attempts: item.attempts, failedAt: entry.failedAt, reason: entry.reason },
        });
      }
      state.failedCold = state.failedCold!.filter(f => f !== entry);
      this.saveQueueState(state);
      return { id, status: action === "retry" ? "queued" : "discarded" };
    });
  }

  private canSendCold(item: FailedColdUpload["item"], profile: RuntimeLifecycleProfile): boolean {
    const governor = this.deps.loadContinuityGovernorState();
    return captureScope(profile, item.workspaceId ?? "") === item.identityScope &&
      profile.features.coldSync && ["assist", "auto"].includes(profile.memoryMode) &&
      !governor.invalidConfiguration && governor.memoryScope.includeColdMemory &&
      fitsColdBudget(item.payload.items, governor) &&
      (!item.capture || sameDreamCaptureGrant(item.capture, dreamCaptureDecision(this.deps.paths.state,
        profile, item.workspaceId, governor, item.capture.explicit).grant));
  }

  async flushDueItems(force: boolean = true): Promise<void> {
    if (!hotSyncEnabled()) {
      await this.withLock(async () => {
				const state = this.loadQueueState();
				await this.processDueItems(state, force);
      });
      return;
    }
    if (this.detachedFlush) return this.detachedFlush;
    const operation = this.flushDetachedQueue(force);
    this.detachedFlush = operation;
    try { await operation; }
    finally { if (this.detachedFlush === operation) this.detachedFlush = null; }
  }

  // Selection and diagnostics must tolerate an unreadable profile. Execution
  // still goes through resolveProfile and requires valid credentials.
  private queueProfile(name: string): RuntimeLifecycleProfile | null {
    try { return this.deps.loadProfile(name); }
    catch { return null; }
  }

  private async flushDetachedQueue(force: boolean): Promise<void> {
    const freshlySealed = new Set<string>();
    const claimed = await this.withLock(async () => {
      if (this.deps.loadContinuityGovernorState().paused) return null;
      const state = this.loadQueueState();
      this.importQueuedHotMemory(state);
      const now = this.now().getTime();
      const waiting = this.waitingSelector(state);
      const items = state.items.filter(item => {
				// Retained hosted snapshots are recovery data, never late legacy uploads.
				if (item.kind === "hot_write") {
					const profile = this.queueProfile(item.profileName);
					if (!profile || !isLocalOnlyRuntimeProfile(profile) || profile.memoryMode === "off") return false;
				}
				return !this.claimedQueueItems.has(item.id) && (force || Date.parse(item.availableAt) <= now) && !waiting(item);
      });
      if (!items.length) return null;
      // A lost acknowledgment followed by a daemon crash must retry the same
      // paid request. Seal the body on disk before releasing the lifecycle lock.
      for (const item of items) {
	if (item.kind === "cold_batch" && item.identityScope && !item.sealed) {
	  item.sealed = true;
	  freshlySealed.add(item.id);
	}
      }
      if (freshlySealed.size) this.saveQueueState(state);
      for (const item of items) this.claimedQueueItems.add(item.id);
      return structuredClone({ items, processedEventIds: [], uploadPauses: state.uploadPauses });
    });
    if (!claimed) return;
    const claimedItems = [...claimed.items];
    const original = new Map(claimedItems.map(item => [item.id, JSON.stringify(item)]));
    try {
      // These awaits never own the local lifecycle mutation lock. Claimed items
      // remain durable, and new captures coalesce only into unclaimed items.
      const processed = await this.processDueItems(claimed, true, false, freshlySealed);
      const remaining = new Map(processed.items.map(item => [item.id, item]));
      const failed = new Map(processed.failedCold?.map(entry => [entry.item.id, entry]));
      await this.withLock(async () => {
				const current = this.loadQueueState();
        // Only the single flush worker changes pauses. Preserve captures that
        // arrived while the requests were in flight.
        current.uploadPauses = processed.uploadPauses;
				current.items = current.items.flatMap(item => {
					const expected = original.get(item.id);
					if (!expected || JSON.stringify(item) !== expected) return [item];
					const failure = failed.get(item.id);
					if (failure) (current.failedCold ??= []).push(failure);
					const retry = remaining.get(item.id);
					return retry ? [retry] : [];
				});
				this.saveQueueState(current);
      });
    } finally {
      await this.withLock(async () => { for (const item of claimedItems) this.claimedQueueItems.delete(item.id); });
    }
  }

  /**
   * A profile name can be given a new key or service while a local write is still queued. That
   * write belongs to the old identity: keep it on disk, but never deliver it to the new one.
   */
  private foreignHotWrite(item: RuntimeQueueItem, profile: RuntimeLifecycleProfile | null = this.queueProfile(item.profileName)): boolean {
    return item.kind === "hot_write" && Boolean(item.identityScope) && Boolean(profile) && captureScope(profile!, item.workspaceId ?? "") !== item.identityScope;
  }

  private holdHotWrite(item: RuntimeQueueItem): void {
    const name = "held-hot-" + createHash("sha256").update(JSON.stringify(item)).digest("hex") + ".json";
    writeDurableJsonFile(path.join(this.deps.paths.state, name), item);
    this.recordAction({ eventId: item.eventId, profileName: item.profileName, type: "hot_write", status: "skipped", mode: this.queueProfile(item.profileName)?.memoryMode ?? "off", queueItemId: item.id,
      reason: "Held a queued memory write locally because this profile's identity or service changed.", details: { file: name } });
  }

  private holdForeignHotWrites(state: RuntimeQueueState): void {
    const held = new Set<string>();
    for (const item of state.items) {
      if (this.claimedQueueItems.has(item.id) || !this.foreignHotWrite(item)) continue;
      // If it cannot be moved aside it stays queued, and every use of the queue skips it.
      try { this.holdHotWrite(item); held.add(item.id); }
      catch { this.deps.writeLog("hot_write_hold_failed", { queueItemId: item.id }); }
    }
    if (!held.size) return;
    state.items = state.items.filter(item => !held.has(item.id));
    this.saveQueueState(state);
  }

  private importQueuedHotMemory(state: RuntimeQueueState): void {
    this.holdForeignHotWrites(state);
    const imported = new Set<string>();
    const errors = new Map<ReturnType<typeof getHotSyncManager>, string | null>();
    for (const item of state.items) {
      if (item.kind !== "hot_write" || this.claimedQueueItems.has(item.id) || this.foreignHotWrite(item)) continue;
      try {
				const { profile, secret } = this.resolveProfile(item.profileName);
				// Check the profile this import will use, not an earlier read of it.
				if (isLocalOnlyRuntimeProfile(profile) || this.foreignHotWrite(item, profile)) continue;
				const manager = getHotSyncManager({ stateDir: this.deps.paths.state, origin: profile.apiBase, npub: profile.npub, nsec: secret.nsec, profileName: item.profileName });
				if (!errors.has(manager)) errors.set(manager, null);
				try {
					manager.importQueuedLegacy(item.payload.hotState, item.payload.scope ?? "shared", item.workspaceId);
					imported.add(item.id);
				} catch (error) {
					errors.set(manager, error instanceof Error ? error.message : "Legacy queue needs recovery");
				}
      } catch (error) {
				// A removed/broken profile must not prevent unrelated local hooks.
				this.deps.writeLog("hot_sync_legacy_queue_retained", { queueItemId: item.id, profileName: item.profileName });
      }
    }
    for (const [manager, error] of errors) manager.setLegacyQueueError(error);
    if (imported.size) {
      // Each imported checkpoint is fsynced before its old queue entry is removed.
      state.items = state.items.filter(item => !imported.has(item.id));
      this.saveQueueState(state);
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const current = this.mutation.then(fn, fn);
    this.mutation = current.then(
      () => undefined,
      () => undefined
    );
    return current;
  }

  heldUploadCount(profileName: string): number {
    return this.loadQueueState().items.filter(item => item.profileName === profileName).length;
  }

  private loadQueueState(): RuntimeQueueState {
    return normalizeQueueState(parseJsonFile(queueFile(this.deps.paths.state), { items: [], processedEventIds: [] }));
  }

  private saveQueueState(state: RuntimeQueueState): void {
    if (!state.items.length) {
      for (const [key, pause] of Object.entries(state.uploadPauses)) {
        if (pause.reason === "drain" || pause.until <= this.now().getTime()) delete state.uploadPauses[key];
      }
    }
    writeJsonFile(queueFile(this.deps.paths.state), state);
    this.saveComputedHealth(state);
  }

  private saveComputedHealth(state: RuntimeQueueState, overrides: Partial<RuntimeLifecycleHealthState> = {}): void {
    const next: RuntimeLifecycleHealthState = {
      ...this.deps.loadHealth(),
      queueDepth: state.items.length,
      pendingHotWrites: state.items.filter((item) => item.kind === "hot_write").length,
      pendingColdBatches: state.items.filter((item) => item.kind === "cold_batch").length,
      retryingItems: state.items.filter((item) => item.attempts > 0).length,
      backpressure: state.items.length > this.maxQueueDepth,
      ...overrides,
    };
    this.deps.saveHealth(next);
  }

  private async refreshInboxHud(
    profileName: string,
    profile: RuntimeLifecycleProfile,
    secret: RuntimeLifecycleSecret,
    event: RuntimeLifecycleEvent
  ): Promise<{ state: RuntimeInboxHudState | null; action: RuntimeMemoryActionRecord | null; warnings: string[] }> {
    const warnings: string[] = [];
    const currentProfileState = loadRuntimeInboxHudStore(this.deps.paths.state).profiles[profileName] ?? {
      snapshot: null,
      lastAnnouncedActiveIds: [],
      lastAnnouncedAt: null,
    };

    try {
      const client = this.buildClient(profile, secret);
      const response = await client.inspectInboxState({
		includeTerminal: true,
		limit: INBOX_HUD_SAMPLE_LIMIT,
		messageType: "inbox_event",
      });
      this.persistClientSession(profileName, secret, client);
      this.markSuccess();

      const responseRecord = asRecord(response);
      const summary = parseInboxHudSummary(responseRecord?.summary);
      const parsedItems = parseInboxHudItems(responseRecord?.items, currentProfileState.lastAnnouncedActiveIds);
      summary.sampledActiveCount = parsedItems.sampledActiveCount;
      summary.truncated = summary.active > parsedItems.sampledActiveCount;

      const newSinceLastAnnouncement = parsedItems.activeIds.filter(
		(inboxId) => !currentProfileState.lastAnnouncedActiveIds.includes(inboxId)
      ).length;
      const advanceAnnouncement = event.type === "turn.started";
      const nextAnnouncedIds = advanceAnnouncement
		? parsedItems.activeIds.slice(0, MAX_TRACKED_ANNOUNCED_INBOX_IDS)
		: currentProfileState.lastAnnouncedActiveIds;
      const nextAnnouncedAt = advanceAnnouncement ? event.occurredAt : currentProfileState.lastAnnouncedAt;
      const snapshot: RuntimeInboxHudState = {
		refreshedAt: this.now().toISOString(),
		source: "live",
		stale: false,
		fetchError: null,
		summary,
		newSinceLastAnnouncement,
		lastAnnouncedAt: nextAnnouncedAt,
		topItems: parsedItems.topItems,
      };

      updateRuntimeInboxHudProfileState(this.deps.paths.state, profileName, (current) => ({
		...current,
		snapshot,
		lastAnnouncedActiveIds: nextAnnouncedIds,
		lastAnnouncedAt: nextAnnouncedAt,
      }));

      return {
		state: snapshot,
		action: this.recordAction({
		  eventId: event.eventId,
		  profileName,
		  type: "inbox_refresh",
		  status: "completed",
		  mode: profile.memoryMode,
		  reason:
			summary.total > 0
			  ? "Refreshed durable inbox HUD from hosted inbox state"
			  : "Confirmed durable inbox is empty",
		  queueItemId: null,
		  details: {
			source: "live",
			total: summary.total,
			active: summary.active,
			unread: summary.unread,
			newSinceLastAnnouncement,
			truncated: summary.truncated,
		  },
		}),
		warnings,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.markFailure(message);
      const cachedSnapshot = currentProfileState.snapshot;
      if (cachedSnapshot) {
		const fallback: RuntimeInboxHudState = {
		  ...cachedSnapshot,
		  source: "cached",
		  stale: true,
		  fetchError: message,
		};
		updateRuntimeInboxHudProfileState(this.deps.paths.state, profileName, (current) => ({
		  ...current,
		  snapshot: fallback,
		}));
		warnings.push(`Inbox HUD refresh failed; using cached state (${message})`);
		return {
		  state: fallback,
		  action: this.recordAction({
			eventId: event.eventId,
			profileName,
			type: "inbox_refresh",
			status: "failed",
			mode: profile.memoryMode,
			reason: "Hosted inbox HUD refresh failed; returned cached inbox state",
			queueItemId: null,
			details: {
			  source: "cached",
			  error: message,
			  cachedTotal: cachedSnapshot.summary.total,
			  cachedActive: cachedSnapshot.summary.active,
			},
		  }),
		  warnings,
		};
      }

      warnings.push(`Inbox HUD refresh failed (${message})`);
      return {
		state: null,
		action: this.recordAction({
		  eventId: event.eventId,
		  profileName,
		  type: "inbox_refresh",
		  status: "failed",
		  mode: profile.memoryMode,
		  reason: "Hosted inbox HUD refresh failed and no cached state was available",
		  queueItemId: null,
		  details: {
			source: "none",
			error: message,
		  },
		}),
		warnings,
      };
    }
  }

  private async refreshDreamReviewHud(
    profileName: string,
    profile: RuntimeLifecycleProfile,
    secret: RuntimeLifecycleSecret,
    event: RuntimeLifecycleEvent
  ): Promise<{ state: RuntimeDreamReviewHudState | null; action: RuntimeMemoryActionRecord | null; warnings: string[] }> {
    const warnings: string[] = [];
    const currentProfileState = loadRuntimeDreamReviewHudStore(this.deps.paths.state).profiles[profileName] ?? {
      snapshot: null,
      lastAnnouncedProposalIds: [],
      lastAnnouncedAt: null,
    };

    try {
      const client = this.buildClient(profile, secret);
      const response = await client.inspectDreams({ status: "pending" });
      this.persistClientSession(profileName, secret, client);
      this.markSuccess();

      const parsed = parseDreamReviewHud(response, currentProfileState.lastAnnouncedProposalIds);
      const advanceAnnouncement = event.type === "turn.started";
      const nextAnnouncedIds = advanceAnnouncement
        ? parsed.pendingIds.slice(0, MAX_TRACKED_ANNOUNCED_DREAM_PROPOSAL_IDS)
        : currentProfileState.lastAnnouncedProposalIds;
      const nextAnnouncedAt = advanceAnnouncement ? event.occurredAt : currentProfileState.lastAnnouncedAt;
      const snapshot: RuntimeDreamReviewHudState = {
        refreshedAt: this.now().toISOString(),
        source: "live",
        stale: false,
        fetchError: null,
        summary: parsed.summary,
        newSinceLastAnnouncement: parsed.pendingIds.filter(
          (proposalId) => !currentProfileState.lastAnnouncedProposalIds.includes(proposalId)
        ).length,
        lastAnnouncedAt: nextAnnouncedAt,
        topItems: parsed.topItems,
      };

      updateRuntimeDreamReviewHudProfileState(this.deps.paths.state, profileName, (current) => ({
        ...current,
        snapshot,
        lastAnnouncedProposalIds: nextAnnouncedIds,
        lastAnnouncedAt: nextAnnouncedAt,
      }));

      return {
        state: snapshot,
        action: this.recordAction({
          eventId: event.eventId,
          profileName,
          type: "dream_refresh",
          status: "completed",
          mode: profile.memoryMode,
          reason:
            parsed.summary.pending > 0
              ? "Refreshed dream review HUD from hosted continuity state"
              : "Confirmed there are no pending dream proposals",
          queueItemId: null,
          details: {
            source: "live",
            pending: parsed.summary.pending,
            newSinceLastAnnouncement: snapshot.newSinceLastAnnouncement,
            truncated: parsed.summary.truncated,
          },
        }),
        warnings,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.markFailure(message);
      const cachedSnapshot = currentProfileState.snapshot;
      if (cachedSnapshot) {
        const fallback: RuntimeDreamReviewHudState = {
          ...cachedSnapshot,
          source: "cached",
          stale: true,
          fetchError: message,
        };
        updateRuntimeDreamReviewHudProfileState(this.deps.paths.state, profileName, (current) => ({
          ...current,
          snapshot: fallback,
        }));
        warnings.push(`Dream review HUD refresh failed; using cached state (${message})`);
        return {
          state: fallback,
          action: this.recordAction({
            eventId: event.eventId,
            profileName,
            type: "dream_refresh",
            status: "failed",
            mode: profile.memoryMode,
            reason: "Hosted dream review HUD refresh failed; returned cached state",
            queueItemId: null,
            details: {
              source: "cached",
              error: message,
              cachedPending: cachedSnapshot.summary.pending,
            },
          }),
          warnings,
        };
      }

      warnings.push(`Dream review HUD refresh failed (${message})`);
      return {
        state: null,
        action: this.recordAction({
          eventId: event.eventId,
          profileName,
          type: "dream_refresh",
          status: "failed",
          mode: profile.memoryMode,
          reason: "Hosted dream review HUD refresh failed and no cached state was available",
          queueItemId: null,
          details: {
            source: "none",
            error: message,
          },
        }),
        warnings,
      };
    }
  }

  // Fetch the operator's scheduled/due obligations and build the HUD state for the session banner.
  // Lean (no snapshot persistence): a transient fetch failure just drops the line for this turn
  // with a warning; the next turn refetches. Not metered server-side.
  private async refreshObligationsHud(
    profileName: string,
    profile: RuntimeLifecycleProfile,
    secret: RuntimeLifecycleSecret,
    event: RuntimeLifecycleEvent
  ): Promise<{ state: RuntimeObligationsHudState | null; action: RuntimeMemoryActionRecord | null; warnings: string[] }> {
    const warnings: string[] = [];
    try {
      const client = this.buildClient(profile, secret);
      const response = await client.inspectObligations({
        statuses: ["scheduled", "due"],
        limit: OBLIGATIONS_HUD_SAMPLE_LIMIT,
      });
      this.persistClientSession(profileName, secret, client);
      this.markSuccess();

      const responseRecord = asRecord(response);
      const summary = parseObligationsHudSummary(responseRecord?.summary);
      const topItems = parseObligationsHudItems(responseRecord?.obligations);
      const snapshot: RuntimeObligationsHudState = {
        refreshedAt: this.now().toISOString(),
        source: "live",
        stale: false,
        fetchError: null,
        summary,
        topItems,
      };

      return {
        state: snapshot,
        action: this.recordAction({
          eventId: event.eventId,
          profileName,
          type: "obligations_refresh",
          status: "completed",
          mode: profile.memoryMode,
          reason:
            summary.total > 0
              ? "Refreshed obligations HUD from hosted obligations"
              : "Confirmed no scheduled obligations",
          queueItemId: null,
          details: {
            source: "live",
            total: summary.total,
            due: summary.due,
            scheduled: summary.scheduled,
          },
        }),
        warnings,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.markFailure(message);
      warnings.push(`Obligations HUD refresh failed (${message})`);
      return {
        state: null,
        action: this.recordAction({
          eventId: event.eventId,
          profileName,
          type: "obligations_refresh",
          status: "failed",
          mode: profile.memoryMode,
          reason: "Hosted obligations HUD refresh failed",
          queueItemId: null,
          details: { source: "none", error: message },
        }),
        warnings,
      };
    }
  }

  private buildResponse(
    event: RuntimeLifecycleEvent,
    mode: RuntimeLifecycleMemoryMode,
    state: RuntimeQueueState,
    inbox: RuntimeInboxHudState | null,
    dreamReview: RuntimeDreamReviewHudState | null,
    obligations: RuntimeObligationsHudState | null,
    contextPack: Record<string, unknown> | null,
    actions: RuntimeMemoryActionRecord[],
    warnings: string[]
  ): RuntimeLifecycleEventResponse {
    return {
      accepted: true,
      event,
      mode,
      queueDepth: state.items.length,
      pendingHotWrites: state.items.filter((item) => item.kind === "hot_write").length,
      pendingColdBatches: state.items.filter((item) => item.kind === "cold_batch").length,
      backpressure: state.items.length > this.maxQueueDepth,
      inbox,
      dreamReview,
      obligations,
      contextPack,
      actions,
      warnings,
    };
  }

  private normalizeEvent(request: RuntimeLifecycleEventRequest, profileName: string): RuntimeLifecycleEvent {
    return {
      eventId: request.eventId?.trim() || randomUUID(),
      runtime: request.runtime.trim(),
      profileName,
      workspaceId: request.workspaceId ?? null,
      sessionId: request.sessionId ?? null,
      turnId: request.turnId ?? null,
      type: request.type,
      occurredAt: parseIsoOrNow(request.occurredAt, this.now),
      // Prompts, replies and transcripts are saved from here on: event log, hot memory, upload queue.
      payload: redactCredentialsDeep(request.payload ?? {}),
      metadata: request.metadata ?? {},
    };
  }

  private hydrateEventFromPriorTurnStart(event: RuntimeLifecycleEvent): RuntimeLifecycleEvent {
    if (event.type !== "turn.completed" && event.type !== "turn.failed" && event.type !== "session.ended") {
      return event;
    }
    const hasGoal = Boolean(asString(event.payload.goal));
    const transcript = Array.isArray(event.payload.transcript) ? event.payload.transcript : [];
    const hasUserTranscript = transcript.some((entry) => {
      const item = asRecord(entry);
      return item?.role === "user" && Boolean(asString(item.content));
    });
    if (hasGoal && hasUserTranscript && event.type !== "session.ended") {
      return event;
    }

    const priorEvents = readJsonLines<RuntimeLifecycleEvent>(eventsFile(this.deps.paths.state), 500);
    const matchingPriorEvent = (candidate: RuntimeLifecycleEvent): boolean => {
      if (
        candidate.runtime !== event.runtime ||
        candidate.profileName !== event.profileName ||
        candidate.workspaceId !== event.workspaceId
      ) {
        return false;
      }
      if (event.turnId) {
        return candidate.turnId === event.turnId;
      }
      return Boolean(event.sessionId && candidate.sessionId === event.sessionId);
    };
    const priorStart = priorEvents
      .slice()
      .reverse()
      .find((candidate) => {
        if (candidate.type !== "turn.started") {
          return false;
        }
        return matchingPriorEvent(candidate);
      });
    const priorCompletion =
      event.type === "session.ended"
        ? priorEvents
            .slice()
            .reverse()
            .find(
              (candidate) =>
                (candidate.type === "turn.completed" || candidate.type === "turn.failed") && matchingPriorEvent(candidate)
            )
        : null;
    if (!priorStart && !priorCompletion) {
      return event;
    }

    const hydratedPayload = { ...event.payload };
    const priorGoal = asString(priorStart?.payload.goal) ?? asString(priorCompletion?.payload.goal);
    if (!hasGoal && priorGoal) {
      hydratedPayload.goal = priorGoal;
    }
    const priorTranscript = Array.isArray(priorStart?.payload.transcript)
      ? priorStart.payload.transcript
      : Array.isArray(priorCompletion?.payload.transcript)
        ? priorCompletion.payload.transcript
        : null;
    if (!hasUserTranscript && priorTranscript) {
      const priorUserTranscript = priorTranscript.filter((entry) => {
        const item = asRecord(entry);
        return item?.role === "user" && Boolean(asString(item.content));
      });
      if (priorUserTranscript.length > 0) {
        hydratedPayload.transcript = [...priorUserTranscript, ...transcript];
      }
    }
    if (priorCompletion) {
      const priorSummary = asString(priorCompletion.payload.summary) ?? asString(priorCompletion.payload.result);
      if (priorSummary && !asString(hydratedPayload.turnSummary) && !asString(hydratedPayload.turn_summary)) {
        hydratedPayload.turnSummary = priorSummary;
        hydratedPayload.turnStatus = priorCompletion.type === "turn.failed" ? "failed" : "completed";
      }
    }

    return {
      ...event,
      payload: hydratedPayload,
      metadata: {
        ...event.metadata,
        ...(priorStart ? { hydratedFromTurnStartedEventId: priorStart.eventId } : {}),
        ...(priorCompletion ? { hydratedFromTurnCompletionEventId: priorCompletion.eventId } : {}),
      },
    };
  }

  private resolveProfile(
    profileName: string | null
  ): { profileName: string; profile: RuntimeLifecycleProfile; secret: RuntimeLifecycleSecret } {
    const resolvedProfileName = profileName ?? this.deps.loadDefaultProfileName();
    if (!resolvedProfileName) {
      throw new Error("No runtime profile is configured");
    }
    const profile = this.deps.loadProfile(resolvedProfileName);
    if (!profile) {
      throw new Error(`Unknown runtime profile: ${resolvedProfileName}`);
    }
    const secret = this.deps.loadSecret(resolvedProfileName);
    if (!secret) {
      throw new Error(`Missing secure-store secret for profile ${resolvedProfileName}`);
    }
    return {
      profileName: resolvedProfileName,
      profile,
      secret,
    };
  }

  private buildClient(profile: RuntimeLifecycleProfile, secret: RuntimeLifecycleSecret, verifyUpload?: () => void): HostedOnlyBotsClient {
    return new HostedOnlyBotsClient({
      encryptedHotSync: () => encryptedHotSyncRequired(this.deps.paths.state,profile),
      beforeColdIngest: verifyUpload,
      beforeWarmCommit: verifyUpload,
      apiBase: profile.apiBase,
      npub: profile.npub,
      nsec: secret.nsec,
      session: hostedSessionMatches(secret.session, profile.npub, normalizeApiBase(profile.apiBase).serviceBaseUrl) ? secret.session : null,
    });
  }

  private persistClientSession(profileName: string, secret: RuntimeLifecycleSecret, client: HostedOnlyBotsClient): void {
    const current = this.deps.loadProfile(profileName);
    const saved = this.deps.loadSecret(profileName);
    const session = client.session();
    if (!current || saved?.nsec !== secret.nsec || saved.session?.sessionToken !== secret.session?.sessionToken ||
	!hostedSessionMatches(session, current.npub, normalizeApiBase(current.apiBase).serviceBaseUrl)) return;
    this.deps.saveSecret(profileName, {
      ...saved,
      session,
    });
  }

  private markSuccess(): void {
    const current = this.deps.loadHealth();
    this.deps.saveHealth({
      ...current,
      lastSuccessfulSyncAt: this.now().toISOString(),
      lastError: null,
    });
  }

  private markFailure(message: string): void {
    const current = this.deps.loadHealth();
    this.deps.saveHealth({
      ...current,
      lastError: message,
    });
  }

  private recordEvent(event: RuntimeLifecycleEvent): void {
    appendJsonLine(eventsFile(this.deps.paths.state), sanitizeValue(event));
    this.deps.writeLog("lifecycle.event", {
      eventId: event.eventId,
      profileName: event.profileName,
      type: event.type,
    });
  }

  private recordAction(
    input: Omit<RuntimeMemoryActionRecord, "id" | "createdAt">
  ): RuntimeMemoryActionRecord {
    const action: RuntimeMemoryActionRecord = {
      id: randomUUID(),
      createdAt: this.now().toISOString(),
      ...input,
      details: sanitizeValue(input.details) as Record<string, unknown>,
    };
    appendJsonLine(actionsFile(this.deps.paths.state), action);
    this.deps.writeLog("lifecycle.action", {
      actionId: action.id,
      profileName: action.profileName,
      type: action.type,
      status: action.status,
    });
    return action;
  }

  private enqueueHotWrite(
    state: RuntimeQueueState,
    event: RuntimeLifecycleEvent,
    hotState: Record<string, unknown>,
    options: { immediate?: boolean; identityScope?: string } = {}
  ): Extract<RuntimeQueueItem, { kind: "hot_write" }> {
    // Independent workspaces must not coalesce into the same pending write.
    const scope = event.runtime || undefined;
    const key = `hot:${event.profileName}:${workspaceHotScope(scope, event.workspaceId) || "global"}`;
    const now = this.now();
    const dueAt = options.immediate ? now.toISOString() : new Date(now.getTime() + this.hotWriteDebounceMs).toISOString();
    const ours = (item: Extract<RuntimeQueueItem, { kind: "hot_write" }>): boolean => !item.identityScope || !options.identityScope || item.identityScope === options.identityScope;
    // Replace only unclaimed work. Leave an in-flight snapshot untouched.
    const existing = state.items.slice().reverse().find(
      (item): item is Extract<RuntimeQueueItem, { kind: "hot_write" }> => item.kind === "hot_write" && item.key === key && !this.claimedQueueItems.has(item.id) && ours(item)
    );
    if (existing) {
      existing.eventId = event.eventId;
      existing.sessionId = event.sessionId;
      existing.workspaceId = event.workspaceId;
      existing.availableAt = dueAt;
      existing.identityScope = options.identityScope;
      existing.payload.hotState = hotState;
      existing.payload.scope = scope;
      // The new snapshot incorporates the latest queued state. An older
      // unclaimed retry for this same key must never overwrite it later.
      state.items = state.items.filter(item => item.kind !== "hot_write" || item.key !== key || this.claimedQueueItems.has(item.id) || !ours(item));
      state.items.push(existing);
      return existing;
    }
    const item: Extract<RuntimeQueueItem, { kind: "hot_write" }> = {
      id: randomUUID(),
      key,
      kind: "hot_write",
      identityScope: options.identityScope,
      profileName: event.profileName,
      eventId: event.eventId,
      sessionId: event.sessionId,
      workspaceId: event.workspaceId,
      createdAt: now.toISOString(),
      availableAt: dueAt,
      attempts: 0,
      payload: {
        hotState,
        scope,
      },
    };
    state.items.push(item);
    return item;
  }

  private enqueueColdBatch(
    state: RuntimeQueueState,
    event: RuntimeLifecycleEvent,
    items: RuntimeColdBatchItem[],
    governor: ContinuityGovernorState,
    identityScope: string,
    capture?: DreamCaptureGrant
  ): Extract<RuntimeQueueItem, { kind: "cold_batch" }> {
    const key = `cold:${event.profileName}:${event.sessionId ?? event.workspaceId ?? "global"}`;
    const now = this.now();
    const dueAt = new Date(now.getTime() + this.coldBatchWindowMs).toISOString();
    const existing = state.items.find(
      (item): item is Extract<RuntimeQueueItem, { kind: "cold_batch" }> =>
	item.kind === "cold_batch" && item.key === key && !this.claimedQueueItems.has(item.id) &&
	item.attempts === 0 && !item.sealed && item.workspaceId === event.workspaceId &&
	item.identityScope === identityScope && sameDreamCaptureGrant(item.capture, capture) &&
	fitsColdBudget([...item.payload.items, ...items], governor)
    );
    if (existing) {
      existing.eventId = event.eventId;
      existing.sessionId = event.sessionId;
      existing.workspaceId = event.workspaceId;
      existing.availableAt = dueAt;
      existing.payload.items.push(...items);
      return existing;
    }
    const item: Extract<RuntimeQueueItem, { kind: "cold_batch" }> = {
      id: randomUUID(),
      key,
      kind: "cold_batch",
      identityScope,
      capture,
      profileName: event.profileName,
      eventId: event.eventId,
      sessionId: event.sessionId,
      workspaceId: event.workspaceId,
      createdAt: now.toISOString(),
      availableAt: dueAt,
      attempts: 0,
      payload: {
        items: [...items],
      },
    };
    state.items.push(item);
    return item;
  }

  private enqueueWarmCommit(
    state: RuntimeQueueState,
    event: RuntimeLifecycleEvent,
    candidate: WarmPromotionCandidate,
    profile: RuntimeLifecycleProfile,
    committedCount: number,
  ): Extract<RuntimeQueueItem, { kind: "warm_commit" }> {
    const item: Extract<RuntimeQueueItem, { kind: "warm_commit" }> = {
      id: randomUUID(),
      key: `warm:${event.profileName}:${candidate.candidateId}`,
      kind: "warm_commit",
      identityScope: captureScope(profile, event.workspaceId ?? ""),
      explicitApproval: explicitApprovalRequested(event),
      committedCount,
      profileName: event.profileName,
      eventId: event.eventId,
      sessionId: event.sessionId,
      workspaceId: event.workspaceId,
      createdAt: this.now().toISOString(),
      availableAt: this.now().toISOString(),
      attempts: 0,
      payload: {
        candidate,
      },
    };
    state.items.push(item);
    return item;
  }

  // Skip sleeping accounts before claiming, sealing or copying their backlog
  // on each worker tick. Always recheck at dispatch, including forced flushes.
  private waitingSelector(state: RuntimeQueueState) {
    const targets = new Map<string, UploadRetry | null>();
    return (item: RuntimeQueueItem) => {
      // Legacy entries without a destination only move to a local recovery file.
      if (item.kind === "hot_write" || !item.identityScope) return false;
      const key = item.kind + ":" + item.profileName;
      if (!targets.has(key)) {
        const profile = this.queueProfile(item.profileName);
        try {
          targets.set(key, profile && new UploadRetry(state.uploadPauses, profile, item.kind, this.now));
        } catch { targets.set(key, null); } // Leave invalid profiles to normal dispatch diagnostics.
      }
      return targets.get(key)?.waiting() ?? false;
    };
  }

  private async processDueItems(
    state: RuntimeQueueState, force: boolean, persistState = true, freshlySealed?: ReadonlySet<string>
  ): Promise<RuntimeQueueState> {
    const continuity = this.deps.loadContinuityGovernorState();
    if (continuity.paused) {
      if (persistState) this.saveQueueState(state);
      return state;
    }

    if (hotSyncEnabled()) tickHotSyncManagers(this.deps.paths.state);
    const now = this.now().getTime();
    const remaining: RuntimeQueueItem[] = [];
    const waiting = this.waitingSelector(state);
    const pending: RuntimeQueueItem[] = [];

    // An operator retry may have waited behind a billing pause. If consent
    // changed in the meantime, retain the original without mutating its body.
    const restoreFailure = (item: RuntimeQueueItem) => {
      if (item.kind !== "cold_batch" || !item.recovery) return false;
      const { recovery: { failedAt, reason, attempts }, ...original } = item;
      (state.failedCold ??= []).push({ item: { ...original, attempts }, failedAt, reason });
      return true;
    };
    const keepUnsent = (item: RuntimeQueueItem) => {
      // The detached worker seals all claimed bodies before I/O. Only undo
      // this flush's seal if we know it never tried the paid request.
      if (item.kind === "cold_batch" && freshlySealed?.has(item.id)) delete item.sealed;
      remaining.push(item);
    };
    for (const item of state.items) {
      if (!force && Date.parse(item.availableAt) > now) { pending.push(item); continue; }
      if (waiting(item)) { keepUnsent(item); continue; }
      if (this.deps.loadContinuityGovernorState().paused) { remaining.push(item); continue; }
      if (this.foreignHotWrite(item)) {
	// It is never delivered, so failing to move it aside must not use up its retries either.
	try { this.holdHotWrite(item); } catch { remaining.push(item); }
	continue;
      }
      const owner = this.queueProfile(item.profileName);
      if (owner && !isLocalOnlyRuntimeProfile(owner) && encryptedHotSyncRequired(this.deps.paths.state, owner)) {
        // Keep pre-existing archive work local. Activation must not turn an earlier queued
        // hot snapshot, promotion or transcript into a readable copy of an encrypted turn.
        remaining.push(item);
        continue;
      }
      if (item.kind !== "hot_write" && !item.identityScope) {
	// Pre-upgrade retries contain a mutable profile name only. Preserve
	// them locally before removing them from the outgoing queue. A crash
	// between writes repeats the same durable write, never an upload.
	const tier = item.kind === "cold_batch" ? "cold" : "warm";
	const name = "held-" + tier + "-" + createHash("sha256").update(JSON.stringify(item)).digest("hex") + ".json";
	try {
	  writeDurableJsonFile(path.join(this.deps.paths.state, name), item);
	} catch {
	  remaining.push(item);
	  this.deps.writeLog(item.kind + "_hold_failed", { queueItemId: item.id });
	  continue;
	}
	this.recordAction({ eventId: item.eventId, profileName: item.profileName, type: item.kind,
	  status: "skipped", mode: this.queueProfile(item.profileName)?.memoryMode ?? "off", queueItemId: item.id,
	  reason: `Held pre-upgrade ${tier} upload locally because its original identity is unknown.`, details: { file: name } });
	continue;
      }
      if (item.kind === "cold_batch") {
	const profile = this.queueProfile(item.profileName);
	const governor = this.deps.loadContinuityGovernorState();
	if (!profile || captureScope(profile, item.workspaceId ?? "") !== item.identityScope ||
	    !profile.features.coldSync || !["assist", "auto"].includes(profile.memoryMode) ||
	    governor.invalidConfiguration || !governor.memoryScope.includeColdMemory ||
	    !fitsColdBudget(item.payload.items, governor)) {
	  restoreFailure(item);
	  this.recordAction({ eventId: item.eventId, profileName: item.profileName, type: "cold_batch",
	    status: "skipped", mode: profile?.memoryMode ?? "off", queueItemId: item.id,
	    reason: "Canceled queued cold upload because the identity, profile or policy changed.", details: {} });
	  continue;
	}
      }
      if (item.kind === "cold_batch" && item.capture) {
	const profile = this.queueProfile(item.profileName);
	const governor = this.deps.loadContinuityGovernorState();
	const current = profile && dreamCaptureDecision(this.deps.paths.state, profile, item.workspaceId, governor, item.capture.explicit);
	if (!sameDreamCaptureGrant(current?.grant, item.capture) || !fitsColdBudget(item.payload.items, governor)) {
	  this.recordAction({
	    eventId: item.eventId, profileName: item.profileName, type: "cold_batch", status: "skipped",
	    mode: profile?.memoryMode ?? "off", queueItemId: item.id,
	    reason: "Canceled queued dream evidence because the profile, approval or policy changed.", details: {},
	  });
	  if (restoreFailure(item)) continue;
	  // Preserve independently authorized archives only before the first
	  // attempt. A paid retry must never change its original request body.
	  if (governor.invalidConfiguration || !freshlySealed?.has(item.id) || !profile || !item.workspaceId || item.attempts || !profile.features.coldSync ||
	      captureScope(profile, item.workspaceId) !== item.capture.scope || profile.memoryMode !== item.capture.mode ||
	      !governor.memoryScope.includeColdMemory || governor.effectivePolicy.memory.writeThreshold !== "auto") continue;
	  item.payload.items = item.payload.items.filter(entry => !isPackBoundContinuityOutcomeItem(entry));
	  delete item.capture;
	  if (!item.payload.items.length || !fitsColdBudget(item.payload.items, governor)) continue;
	}
      }
      let retry: UploadRetry | undefined;
      try {
        if (item.kind !== "hot_write") {
          const profile = this.queueProfile(item.profileName);
          if (profile) {
            retry = new UploadRetry(state.uploadPauses, profile, item.kind, this.now);
            if (retry.waiting()) {
              keepUnsent(item);
              continue;
            }
          }
        }
        const result = await this.processQueueItem(item, false, retry);
        if (result === "awaiting_funds") {
          keepUnsent(item);
          continue;
        }
        retry?.paceRecovery();
        const warmDecision =
          item.kind === "warm_commit" &&
          result &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          result.decision &&
          typeof result.decision === "object" &&
          !Array.isArray(result.decision)
            ? (sanitizeValue(result.decision) as Record<string, unknown>)
            : null;
        this.recordAction({
          eventId: item.eventId,
          profileName: item.profileName,
          type: item.kind === "cold_batch" ? "cold_batch" : item.kind,
          status: "completed",
	  mode: this.queueProfile(item.profileName)?.memoryMode ?? "assist",
          reason:
            item.kind === "hot_write"
              ? "Flushed hot-memory update"
              : item.kind === "cold_batch"
                ? "Flushed cold-memory batch"
                : typeof warmDecision?.outcome === "string"
                  ? `Warm-memory candidate ${warmDecision.outcome}`
                  : "Committed warm-memory candidate",
          queueItemId: item.id,
          details:
            item.kind === "cold_batch"
              ? { items: item.payload.items.length }
              : item.kind === "warm_commit"
                ? {
                    candidate: sanitizeValue(item.payload.candidate) as Record<string, unknown>,
                    ...(warmDecision ? { decision: warmDecision } : {}),
                  }
                : {
                    sessionId: item.sessionId,
                    workspaceId: item.workspaceId,
                  },
        });
        this.markSuccess();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
	if (error instanceof UploadDispatchCanceled) {
	  if (error.paused) remaining.push(item);
	  else restoreFailure(item);
	  this.recordAction({ eventId: item.eventId, profileName: item.profileName, type: item.kind,
	    status: "skipped", mode: this.queueProfile(item.profileName)?.memoryMode ?? "off", queueItemId: item.id,
	    reason: error.message, details: {} });
	  continue;
	}
        const pause = retry?.defer(error);
        if (pause) {
          // Keep the sealed request and idempotency key intact. A rate or
          // billing refusal says nothing about the validity of this batch.
          if (item.kind === "cold_batch") item.sealed = true;
          remaining.push(item);
          const reason = pause.reason === "rate_limit"
            ? "Upload rate limited. Pending memories are saved locally."
            : "Paid uploads paused. Pending memories are saved locally. Check crosshead billing status.";
          this.recordAction({
            eventId: item.eventId, profileName: item.profileName, type: "queue_retry", status: "retrying",
            mode: this.queueProfile(item.profileName)?.memoryMode ?? "assist", queueItemId: item.id,
            reason, details: { kind: item.kind, attempts: item.attempts, pause: pause.reason, retryAt: new Date(pause.until).toISOString() },
          });
          this.markFailure(reason);
          continue;
        }
        if (error instanceof HotWriteNotHeld) {
          remaining.push({ ...item, availableAt: new Date(this.now().getTime() + 60_000).toISOString() });
          continue;
        }
        const attempts = item.attempts + 1;
        if (item.kind === "cold_batch" && isUnknownOrForeignContextPackError(message)) {
          if (restoreFailure(item)) {
            this.recordAction({
              eventId: item.eventId, profileName: item.profileName, type: "queue_dead_letter",
              mode: this.queueProfile(item.profileName)?.memoryMode ?? "off", status: "failed",
              queueItemId: item.id, reason: "Retry blocked by an invalid context pack. Original batch retained.",
              details: { kind: item.kind, attempts },
            });
            continue;
          }
          const retryableItems = item.payload.items.filter((coldItem) => !isPackBoundContinuityOutcomeItem(coldItem));
          const droppedItems = item.payload.items.length - retryableItems.length;
          if (retryableItems.length > 0 && droppedItems > 0) {
            const retryItem: Extract<RuntimeQueueItem, { kind: "cold_batch" }> = {
              ...item,
              attempts,
              availableAt: this.now().toISOString(),
              payload: {
                items: retryableItems,
              },
            };
            remaining.push(retryItem);
            this.recordAction({
              eventId: item.eventId,
              profileName: item.profileName,
              type: "queue_retry",
              status: "retrying",
	      mode: this.queueProfile(item.profileName)?.memoryMode ?? "assist",
              reason: "Retrying cold batch after dropping stale or foreign context-pack evidence",
              queueItemId: item.id,
              details: {
                kind: item.kind,
                attempts,
                retryAt: retryItem.availableAt,
                retryableItems: retryableItems.length,
                droppedItems,
              },
            });
          }
          this.recordAction({
            eventId: item.eventId,
            profileName: item.profileName,
            type: "cold_batch",
            status: "skipped",
	    mode: this.queueProfile(item.profileName)?.memoryMode ?? "assist",
            reason: "Hosted cold ingest rejected stale or foreign pack_id; dropped non-retryable continuity evidence",
            queueItemId: item.id,
            details: {
              error: message,
              attempts,
              items: item.payload.items.length,
              retryableItems: retryableItems.length,
              droppedItems,
            },
          });
          continue;
        }
        const rejectedInput = item.kind === "cold_batch" && error instanceof HostedOnlyBotsRequestError &&
          error.status === 422 && error.code === "embedding_input_rejected";
        if (rejectedInput || attempts >= this.maxQueueAttempts) {
          if (item.kind === "cold_batch") {
            (state.failedCold ??= []).push({
              item: { ...item, attempts, sealed: true, recovery: undefined },
              failedAt: this.now().toISOString(),
              reason: rejectedInput ? "embedding_input_rejected" : "attempts_exhausted",
            });
          }
          this.recordAction({
            eventId: item.eventId,
            profileName: item.profileName,
            type: "queue_dead_letter",
            status: "failed",
	    mode: this.queueProfile(item.profileName)?.memoryMode ?? "assist",
            reason: message,
            queueItemId: item.id,
            details: {
              kind: item.kind,
              attempts,
            },
          });
        } else {
          const retryDelayMs = Math.min(60_000, 1_000 * 2 ** Math.min(attempts, 5));
          const retryItem: RuntimeQueueItem = {
            ...item,
            attempts,
            availableAt: new Date(this.now().getTime() + retryDelayMs).toISOString(),
          };
          remaining.push(retryItem);
          this.recordAction({
            eventId: item.eventId,
            profileName: item.profileName,
            type: "queue_retry",
            status: "retrying",
	    mode: this.queueProfile(item.profileName)?.memoryMode ?? "assist",
            reason: message,
            queueItemId: item.id,
            details: {
              kind: item.kind,
              attempts,
              retryAt: retryItem.availableAt,
            },
          });
        }
        this.markFailure(message);
      }
    }

    state.items = [...pending, ...remaining];
    if (persistState) this.saveQueueState(state);
    return state;
  }

  private async processQueueItem(item: RuntimeQueueItem, restoring = false, retry?: UploadRetry): Promise<Record<string, unknown> | null | "awaiting_funds"> {
    const { profile, secret } = this.resolveProfile(item.profileName);
    // The profile can change after the worker claimed this write. A failure to hold it is retried.
    if (this.foreignHotWrite(item, profile)) {
      try { this.holdHotWrite(item); } catch { throw new HotWriteNotHeld(); }
      return null;
    }
    if (item.kind === "hot_write" && isLocalOnlyRuntimeProfile(profile)) {
      const partition = workspaceHotScope(item.payload.scope, item.workspaceId);
      const content = JSON.stringify(item.payload.hotState, null, 2);
      for (const scope of new Set([partition, item.payload.scope])) {
	if (restoring || item.attempts > 0) {
	  // A retry can remain durable after its successor has already landed.
	  // Compare each destination separately because the alias spans projects.
	  const stored = readLocalHotMemory(this.deps.paths.state, scope, profile);
	  const current = parseStructuredHotState(String(stored.content ?? ""));
	  if (newerHotSnapshot(current, item.payload.hotState)) continue;
	}
	writeLocalHotMemory(this.deps.paths.state, content, scope, profile);
      }
      return null;
    }
    // Authentication may have waited on the network. Check the actual
    // destination and live policy again immediately before the paid POST.
    const verifyUpload = () => {
      if (encryptedHotSyncRequired(this.deps.paths.state, profile)) throw new UploadDispatchCanceled(true);
      if (item.kind === "hot_write") return;
      const current = this.queueProfile(item.profileName);
      const governor = this.deps.loadContinuityGovernorState();
      if (governor.paused) throw new UploadDispatchCanceled(true);
      if (!current || !item.identityScope || captureScope(profile, item.workspaceId ?? "") !== item.identityScope ||
          captureScope(current, item.workspaceId ?? "") !== item.identityScope || governor.invalidConfiguration ||
          this.deps.loadSecret(item.profileName)?.nsec !== secret.nsec) throw new UploadDispatchCanceled(false);
      if (item.kind === "warm_commit") {
        const candidate = item.payload.candidate;
        if (!governor.memoryScope.includeWarmMemory || current.memoryMode === "off" ||
            !automaticWarmCommitDecision(governor.effectivePolicy, {
              explicit: candidate.scoring.explicit, explicitApproval: item.explicitApproval === true,
              autoModeEnabled: current.memoryMode === "auto" && current.features.autoWarmPromotion,
              candidateConfidence: candidate.inferred.confidence, committedCount: item.committedCount ?? 0,
            }).commit) throw new UploadDispatchCanceled(false);
        return;
      }
      if (!this.canSendCold(item, current)) throw new UploadDispatchCanceled(false);
    };
    if (item.kind === "warm_commit") verifyUpload();
    const client = this.buildClient(profile, secret, verifyUpload);
    if (retry && item.kind !== "hot_write") {
      const cost = item.kind === "cold_batch" ? Math.ceil(Buffer.byteLength(JSON.stringify(item.payload.items)) / 1024) : 5;
      const funded = await retry.funded(async () => {
        const account = await client.getBillingAccount();
        this.persistClientSession(item.profileName, secret, client);
        return account;
      }, cost);
      if (!funded) return "awaiting_funds";
    }
    if (item.kind === "hot_write") {
      const partition = workspaceHotScope(item.payload.scope, item.workspaceId);
      if (partition !== item.payload.scope) await client.writeHotMemory(JSON.stringify(item.payload.hotState, null, 2), partition);
      await client.writeHotMemory(JSON.stringify(item.payload.hotState, null, 2), item.payload.scope);
    } else if (item.kind === "cold_batch") {
      await client.ingestColdMemory(item.payload.items);
    } else {
      const result = await client.createWarmMemory(item.payload.candidate as unknown as Record<string, unknown>);
      this.persistClientSession(item.profileName, secret, client);
      return result;
    }
    this.persistClientSession(item.profileName, secret, client);
    return null;
  }
}
