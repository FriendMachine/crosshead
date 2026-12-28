import { quoteHeadings } from "./quote-headings";
import { createHash } from "crypto";
import { compactContinuitySummary } from "./summary-compaction";
import { checkBasis, classifyFinding } from "./finding-basis";
import { normalizeTaskEvidence, preferFileSources, renderTaskEvidence, taskEvidenceChars, type TaskEvidence } from "./task-evidence";
import { describeWorkspaceDrift, fileExcerptState, type WorkspaceGitState } from "./workspace-state";
import { IMPORTED_HANDOFF_TURN_PREFIX } from "./handoff-import";

// Capture and delivery have separate bounds. Keep exact findings, including list/code
// formatting, until a real size limit requires compaction. No model call is needed.
// A handoff that carries exact tables or rules is routinely 5-10k characters;
// compacting it loses the values the next session needs.

export const HOT_FINDING_LIMIT = 12000;
const IMPORT_PIN_SKEW_MS = 10 * 60 * 1000;
const IMPORT_PIN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const IMPORT_PIN_NEWER_LIMIT = 3;
const HOT_REQUEST_LIMIT = 6000;
// A task with the messages that amended it. Both must survive: an amendment is often a restriction.
const JOINED_REQUEST_LIMIT = 9000;
const OMITTED = "\n\n[an earlier message was left out]";
const ANOTHER_TASK = "\n\n[another interrupted task in that session]\n";
// Delivery budget for a prompt inside a session that already received context.
export const HOT_CONTEXT_LIMIT = 4200;
// The first prompt of a session has nothing else to go on, so it gets the first
// page of the whole checkpoint (see checkpoint-pages.ts); later prompts fall
// back to the small budget. This bounds the complete rendering that is paged.
export const HOT_FULL_RENDER_LIMIT = 80000;
const MAX_CHECKPOINTS = 12;
// Explicit saves per workspace kept ahead of other history (the user chose them).
export const PROTECTED_SAVES = 3;
export const PROTECTED_SAVES_TOTAL = 6;
// The hot-sync replica (hot-sync-replica.ts) refuses a checkpoint whose request,
// finding and serialized evidence exceed 30,000 characters. Every stored
// checkpoint is kept under that with the same measure, so a checkpoint that is
// valid locally is always valid to sync.
export const HOT_CHECKPOINT_BUDGET = 29000;
const MAX_HISTORY_CHARS = 72000;
// The hosted service recognizes unfinished turns by this prefix. Keep it.
const UNFINISHED_PREFIX = "Turn in progress: ";
export const HOT_TURN_IN_PROGRESS = `${UNFINISHED_PREFIX}the session has not recorded a final response for this request yet. If nothing newer follows, it stopped before finishing, for example at a usage limit.`;
/**
 * Saved the moment a prompt arrives. A usage limit or a crash can end a turn before any tool
 * runs, and no host reports that reliably. It holds no finding, so it never competes with one.
 */
export const HOT_REQUEST_ONLY = `${UNFINISHED_PREFIX}nothing beyond this request is recorded yet. If nothing newer follows, the session stopped before finishing, for example at a usage limit.`;
const UNFINISHED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Unanswered requests kept beside the findings, outside their limits: neither can push out the other. */
export const PROTECTED_REQUESTS = 2;
export const isRequestOnly = (entry: { summary?: unknown }): boolean => entry.summary === HOT_REQUEST_ONLY;
export const isUnfinished = (entry: { summary?: unknown }): boolean => typeof entry.summary === "string" && entry.summary.startsWith(UNFINISHED_PREFIX);

/** The latest unanswered requests worth protecting, judged against the newest capture rather than a device clock. */
export const protectedRequests = <T extends { summary: string; occurredAt: string }>(entries: T[]): T[] => {
  const newest = Math.max(0, ...entries.map(entry => Date.parse(entry.occurredAt) || 0));
  return entries.filter(entry => isRequestOnly(entry) && newest - (Date.parse(entry.occurredAt) || 0) <= UNFINISHED_MAX_AGE_MS)
    .sort((a, b) => (Date.parse(b.occurredAt) || 0) - (Date.parse(a.occurredAt) || 0)).slice(0, PROTECTED_REQUESTS);
};

const PROGRESS_FILES_LABEL = "Files edited so far:";
const PROGRESS_NOTES_LABEL = "The agent's notes so far:";
export const PROGRESS_NOTE_CHARS = 3000;
export const PROGRESS_FILES = 20;
/** What an unfinished turn has said and edited: paragraphs and workspace-relative paths, oldest first. */
export type TurnProgress = { notes: string[]; files: string[] };

const formatTurnProgress = ({ notes, files }: TurnProgress): string =>
  `${files.length ? `\n${PROGRESS_FILES_LABEL}\n${files.map(file => `- ${file}`).join("\n")}` : ""}${notes.length ? `\n${PROGRESS_NOTES_LABEL}\n${notes.join("\n\n")}` : ""}`;

export const readProgressSummary = (summary: string): TurnProgress => {
  const [head = "", ...rest] = summary.split(`\n${PROGRESS_NOTES_LABEL}\n`);
  return { files: (head.split(`\n${PROGRESS_FILES_LABEL}\n`)[1] ?? "").split("\n").flatMap(line => line.startsWith("- ") ? [line.slice(2)] : []),
    notes: rest.join("\n\n").split(/\n{2,}/).filter(Boolean) };
};

/** Later captures see only the transcript's tail, or nothing after compaction, so progress accumulates. */
export const inProgressSummary = (next: TurnProgress, previous?: string): string => {
  const before = previous && isUnfinished({ summary: previous }) ? readProgressSummary(previous) : { notes: [], files: [] };
  const all = [...before.notes.filter(note => !next.notes.includes(note)), ...next.notes];
  const notes: string[] = [];
  let chars = 0;
  for (const note of all.reverse()) {
    if (notes.length && chars + note.length > PROGRESS_NOTE_CHARS) break;
    notes.unshift(note.length > PROGRESS_NOTE_CHARS ? `${note.slice(0, PROGRESS_NOTE_CHARS)} [note incomplete]` : note);
    chars += note.length;
  }
  return HOT_TURN_IN_PROGRESS + formatTurnProgress({ notes, files: [...new Set([...before.files.filter(file => !next.files.includes(file)), ...next.files])].slice(-PROGRESS_FILES) });
};

export type HotContinuityCheckpoint = {
  runtime: string;
  workspaceId: string | null;
  sessionId: string | null;
  turnId: string | null;
  goal: string;
  goalTruncated?: boolean;
  origin?: "remember";
  summary: string;
  occurredAt: string;
  evidence?: TaskEvidence;
  /** When this turn's prompt arrived, if known. Used to order turns while capturing; never stored. */
  startedAt?: string;
};
export type SelectedHotCheckpoint = HotContinuityCheckpoint & {
  // A read-time view over retained checkpoints, not a second persisted ledger.
  earlierFindings?: Array<{ runtime: string; occurredAt: string; summary: string }>;
  /**
   * Why this entry was selected. "unrelated" is the top-ranked checkpoint when
   * the prompt shares no terms with any checkpoint: a session's first prompt
   * still gets it in full, a later prompt only a pointer to it.
   */
  match?: "related" | "unrelated" | "saved" | "imported";
};

/** Content identity of a selected checkpoint: equal digests render the same text. */
export const hotCheckpointDigest = (entry: SelectedHotCheckpoint): string =>
  createHash("sha256").update(JSON.stringify([
    entry.workspaceId, entry.runtime, entry.origin ?? null, entry.goal, entry.summary, entry.occurredAt,
    entry.evidence?.basis, entry.evidence?.sources.map(source => source.sha256) ?? [], entry.earlierFindings?.map(f => [f.occurredAt, f.summary]) ?? [],
  ])).digest("hex").slice(0, 16);

const record = (value: unknown): Record<string, unknown> | null => {
  if (typeof value === "string") {
    try { return record(JSON.parse(value)); } catch { return null; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
};
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const timestamp = (value: string): number => Date.parse(value) || 0;

export const captureHotFinding = (value: string): string => {
  const clean = value.trim();
  return clean.length <= HOT_FINDING_LIMIT ? clean : compactContinuitySummary(clean, HOT_FINDING_LIMIT);
};

export const readHotCheckpoints = (value: unknown): HotContinuityCheckpoint[] =>
  (Array.isArray(value) ? value : []).flatMap((entry) => {
    const item = record(entry);
    if (!item || !text(item.summary) || !text(item.runtime)) return [];
    const evidence = normalizeTaskEvidence(item.evidence);
    return [{
      runtime: text(item.runtime), workspaceId: text(item.workspaceId) || null,
      sessionId: text(item.sessionId) || null, turnId: text(item.turnId) || null,
      goal: text(item.goal).slice(0, JOINED_REQUEST_LIMIT),
      ...(item.origin === "remember" ? { origin: "remember" as const } : {}),
      ...(item.goalTruncated === true || text(item.goal).length > JOINED_REQUEST_LIMIT ? { goalTruncated: true } : {}),
      summary: captureHotFinding(text(item.summary)),
      occurredAt: text(item.occurredAt),
      ...(evidence ? { evidence } : {}),
    }];
  });

const checkpointSize = (entry: Pick<HotContinuityCheckpoint, "goal" | "summary" | "evidence">): number =>
  entry.goal.length + entry.summary.length + JSON.stringify(entry.evidence ?? "").length;
/** Drop the lowest-priority sources (the last ones) until the checkpoint fits the sync budget. */
const fitCheckpoint = <T extends Pick<HotContinuityCheckpoint, "goal" | "summary" | "evidence">>(entry: T): T => {
  let evidence = entry.evidence;
  // Names of dropped sources and untracked files are worth less than any excerpt: they go first.
  if (evidence && checkpointSize({ ...entry, evidence }) > HOT_CHECKPOINT_BUDGET && (evidence.omittedSources || evidence.workspace?.untracked.length)) {
    const { omittedSources: _names, ...rest } = evidence;
    evidence = { ...rest, ...(rest.workspace ? { workspace: { ...rest.workspace, untracked: [], untrackedOmitted: (rest.workspace.untrackedOmitted ?? 0) + rest.workspace.untracked.length } } : {}) };
  }
  while (evidence?.sources.length && checkpointSize({ ...entry, evidence }) > HOT_CHECKPOINT_BUDGET) {
    const last = evidence.sources[evidence.sources.length - 1]!;
    const next = { ...evidence, sources: evidence.sources.slice(0, -1), omitted: evidence.omitted + 1 };
    const named = { ...next, omittedSources: [...(evidence.omittedSources ?? []), { source: last.source.slice(0, 160), sha256: last.sha256 }].slice(-8) };
    evidence = checkpointSize({ ...entry, evidence: named }) <= HOT_CHECKPOINT_BUDGET ? named : next;
  }
  return evidence === entry.evidence ? entry : { ...entry, evidence };
};
const commandOf = (source: string): string => source.replace(/ \(exited non-zero\)$/, "");

/** Epoch ms when a checkpoint was last delivered on this machine, or 0. */
export type HotCheckpointLastUsed = (entry: HotContinuityCheckpoint) => number;

const CONTINUATION = /^(?:(?:please|ok|okay|now|just|yes|can you|could you|let'?s)[\s,]+)*(?:(?:continue|resume|proceed|go on|go ahead|keep going|keep working|carry on|pick (?:it |this )?(?:back )?up)\b|finish(?: (?:it|this|that|up|the (?:task|job|work|rest))\b|[.!]?$))/i;
const CONTINUATION_WORDS = new Set(["continue", "resume", "proceed", "ahead", "keep", "going", "working", "carry", "pick", "finish", "please", "okay", "now", "just", "work", "task", "left", "off", "not"]);

/** A short message that asks to carry on, rather than a new task. */
const isContinuation = (goal: string): boolean => goal.trim().length <= 500 && CONTINUATION.test(goal.trim());
const NEXT_MESSAGE = "\n\n[next message]\n";
// Whole phrases, not a list of words: "continue with Go" and "continue, go with A" are decisions.
const BARE_CONTINUATION = /^(?:(?:please|ok|okay|now|just|yes|can you|could you|let'?s)[\s,]+)*(?:continue|resume|proceed|go on|go ahead|keep going|keep working|carry on|pick (?:it |this )?(?:back )?up|finish(?: (?:it|this|that|up|the (?:task|job|work|rest)))?)(?:,? (?:(?:with |on )?(?:it|this|that|the (?:task|work|job))|from )?(?:from )?(?:where (?:you|we) left off)?|,? please|,? now)?[\s.!]*$/i;
/** Only "continue" in some form, with nothing to add. Anything else is kept. */
const isBareContinuation = (goal: string): boolean => BARE_CONTINUATION.test(goal.trim());
const INCOMPLETE = "\n[request incomplete]";
/** A request at its limit says so itself: a synced record has no separate field for it. */
const clipRequest = (goal: string): string => goal.length <= HOT_REQUEST_LIMIT ? goal : goal.slice(0, HOT_REQUEST_LIMIT - INCOMPLETE.length) + INCOMPLETE;
const SHORTENED = "\n[message shortened]";
const SHORTEST_PART = 200;
/** Whether a stored request already ends with, or holds, this message. A long one may be held shortened. */
const holdsMessage = (stored: string, message: string): boolean => stored.split(NEXT_MESSAGE).some(part =>
  part === message || part.endsWith(SHORTENED) && message.startsWith(part.slice(0, -SHORTENED.length)));
/**
 * The task in full, then every later message that adds something, such as "continue, but do not
 * deploy". Bare retries add nothing and are left out. If it does not all fit, the longest messages
 * are shortened first: a pasted log gives way, and a short restriction before or after it stays.
 */
const joinGoals = (goals: string[]): string => {
  const said = goals.flatMap(goal => goal.split(NEXT_MESSAGE)).filter(Boolean);
  const [first = said[0] ?? "", ...rest] = said.filter(part => !isBareContinuation(part));
  // Said twice, a message counts where it was said last: "no PR", "open a PR", "no PR" ends with no PR.
  let later = rest.filter((part, i) => rest.lastIndexOf(part) === i);
  while (later[0] === first) later.shift();
  const join = (parts: string[]): string => parts.join(NEXT_MESSAGE);
  if (join([first, ...later]).length <= JOINED_REQUEST_LIMIT) return join([first, ...later]);
  const task = first.endsWith(OMITTED) ? first.slice(0, -OMITTED.length) : first;
  const roomFor = (count: number): number => JOINED_REQUEST_LIMIT - task.length - OMITTED.length - count * NEXT_MESSAGE.length;
  // Only when even short pieces of every message cannot fit does the oldest go.
  const count = later.length;
  while (later.length > 1 && later.reduce((sum, part) => sum + Math.min(part.length, SHORTEST_PART), 0) > roomFor(later.length)) later = later.slice(1);
  const lengths = later.map(part => part.length).sort((a, b) => a - b);
  let room = Math.max(0, roomFor(later.length)), cap = 0;
  for (const [i, length] of lengths.entries()) {
    cap = Math.floor(room / (lengths.length - i));
    if (length > cap) break;
    room -= length;
    cap = Infinity;
  }
  const shorten = (part: string): string => part.length <= cap ? part
    : (part.endsWith(SHORTENED) ? part.slice(0, -SHORTENED.length) : part).slice(0, Math.max(0, cap - SHORTENED.length)) + SHORTENED;
  return join([task + (later.length < count || first !== task ? OMITTED : ""), ...later.map(shorten)]);
};

const sameSession = (entry: HotContinuityCheckpoint, next: HotContinuityCheckpoint): boolean => Boolean(next.sessionId) && entry.sessionId === next.sessionId &&
  entry.runtime === next.runtime && entry.workspaceId === next.workspaceId && entry.origin !== "remember" && next.origin !== "remember";
/** Newest first by when each was saved. Synced records are stored in order of their random ids. */
const newestFirst = (entries: HotContinuityCheckpoint[]): HotContinuityCheckpoint[] =>
  entries.map((entry, index) => ({ entry, index })).sort((a, b) => timestamp(b.entry.occurredAt) - timestamp(a.entry.occurredAt) || b.index - a.index).map(({ entry }) => entry);

/**
 * Earlier turns of this session that a capture replaces. "continue" after a usage limit carries on
 * the latest turn if that is unfinished, and is decided once, by the turn's first capture. A
 * finished turn answers requests that never got further. Nothing else may be dropped or superseded.
 */
export const replacedTurns = (previous: unknown, next: HotContinuityCheckpoint): { carried?: HotContinuityCheckpoint; answered: HotContinuityCheckpoint[] } => {
  const session = newestFirst(readHotCheckpoints(previous)).filter(entry => sameSession(entry, next));
  const own = session.find(entry => Boolean(next.turnId) && entry.turnId === next.turnId), others = session.filter(entry => entry.turnId !== next.turnId);
  // A late report about an earlier turn must not take over the turn that already carried it on.
  const late = !isRequestOnly(next) && next.startedAt !== undefined && others[0] !== undefined && timestamp(others[0].occurredAt) > timestamp(next.startedAt);
  const carried = !own && !late && next.turnId && isContinuation(next.goal) && others[0] && isUnfinished(others[0]) ? others[0] : undefined;
  // A late or repeated completion says nothing about requests made since that turn.
  const until = timestamp(next.startedAt ?? (own ?? next).occurredAt);
  const answered = isUnfinished(next) || (own && !isUnfinished(own)) ? [] : others.filter(entry => entry !== carried && isRequestOnly(entry) && timestamp(entry.occurredAt) <= until);
  return { ...(carried ? { carried } : {}), answered };
};

export const updateHotCheckpoints = (
  previous: unknown, next: HotContinuityCheckpoint, lastUsed?: HotCheckpointLastUsed
): HotContinuityCheckpoint[] => {
  const sameTurn = (entry: HotContinuityCheckpoint): boolean =>
    entry.runtime === next.runtime && entry.workspaceId === next.workspaceId &&
    (entry.origin === "remember" || next.origin === "remember" ?
      entry.origin === next.origin && Boolean(next.turnId) && entry.turnId === next.turnId && entry.sessionId === next.sessionId :
    next.turnId ? entry.turnId === next.turnId && entry.sessionId === next.sessionId :
      Boolean(next.sessionId && entry.sessionId === next.sessionId && entry.goal === next.goal));
  const { startedAt, ...stored } = next, old = readHotCheckpoints(previous);
  next = stored;
  if (next.goal.length > HOT_REQUEST_LIMIT) next = { ...next, goal: clipRequest(next.goal), goalTruncated: true };
  const requestOnly = isRequestOnly(next);
  // Codex keeps the turn id for a message typed while the agent works. After the turn has finished, it changes nothing.
  if (requestOnly && old.some(entry => sameTurn(entry) && !isUnfinished(entry))) return Array.isArray(previous) ? previous as HotContinuityCheckpoint[] : old;
  const ordered = newestFirst(old), own = ordered.find(sameTurn);
  const replaced = replacedTurns(previous, { ...next, ...(startedAt ? { startedAt } : {}) });
  const matches = (a: HotContinuityCheckpoint, b?: HotContinuityCheckpoint): boolean => Boolean(b) && a.turnId === b!.turnId && a.sessionId === b!.sessionId && a.runtime === b!.runtime && a.workspaceId === b!.workspaceId && a.origin === b!.origin;
  const carried = replaced.carried && old.find(entry => matches(entry, replaced.carried));
  // One record per stretch of work: the task with its limits, then all notes, edits and sources.
  const work = [own, carried].find(entry => entry && !isRequestOnly(entry)), base = own ?? carried;
  // Only a prompt is something the user just said, and it counts as their latest word. Tool calls and
  // completions repeat the turn's prompt, so there a text the record already holds is not said again.
  if (!requestOnly && own?.goal && next.origin !== "remember" && holdsMessage(own.goal, next.goal)) next = { ...next, goal: own.goal, ...(own.goalTruncated ? { goalTruncated: true } : {}) };
  else if (base?.goal && next.origin !== "remember" && base.goal !== next.goal) next = { ...next, goal: joinGoals([base.goal, next.goal]), ...(base.goalTruncated ? { goalTruncated: true } : {}) };
  if (!isUnfinished(next) && next.origin !== "remember") {
    // A repeated completion is no later than the first. A late one belongs before the turns that began after its own.
    if (own && !isUnfinished(own)) next = { ...next, occurredAt: own.occurredAt };
    else if (startedAt && old.some(entry => sameSession(entry, next) && !sameTurn(entry) && entry !== carried && timestamp(entry.occurredAt) > timestamp(startedAt))) next = { ...next, occurredAt: startedAt };
  }
  if (isUnfinished(next) && work && isUnfinished(work)) next = { ...next, summary: inProgressSummary(readProgressSummary(next.summary), work.summary) };
  // Generic words such as "continue" do not make another session's sources relevant.
  const prior = work ?? (requestOnly ? undefined : ordered.find(entry => !isRequestOnly(entry) && entry.workspaceId === next.workspaceId &&
    Boolean(next.goal.trim()) && entry.goal.trim() === next.goal.trim() && (!isContinuation(next.goal) || entry.sessionId === next.sessionId)));
  const freshEvidence = normalizeTaskEvidence(next.evidence);
  // Stop may follow compaction, after the source has left the host transcript.
  // Keep earlier evidence; repeated quotes dedupe by bytes, while conflicting
  // versions remain visible. Observation recency alone cannot establish authority.
  const merged = freshEvidence?.sources.length ? normalizeTaskEvidence({ ...freshEvidence,
    omittedSources: [...(prior?.evidence?.omittedSources ?? []), ...(freshEvidence.omittedSources ?? [])],
    // Two captures of one command (the per-call hook and the end-of-turn
    // transcript, or a rerun) are one observation: the newest replaces the older.
    // Differing versions of a file are kept so they can be reconciled.
    sources: preferFileSources([...freshEvidence.sources, ...(prior?.evidence?.sources ?? []).filter(s =>
      !freshEvidence.sources.some(n => n.sha256 === s.sha256 || (s.source.startsWith("$ ") && commandOf(n.source) === commandOf(s.source))))]),
  }) : prior?.evidence ?? freshEvidence;
  // The newest capture's git state describes the tree this checkpoint now reflects.
  const workspace = freshEvidence?.workspace ?? prior?.evidence?.workspace;
  const evidence = merged ? { ...merged, ...(workspace ? {workspace} : {}), basis: freshEvidence?.basis ?? (prior?.summary === next.summary ? prior.evidence?.basis : undefined) } : undefined;
  const entries = old.filter((entry) => !sameTurn(entry) && entry !== carried && !replaced.answered.some(answered => matches(entry, answered)));
  entries.push(fitCheckpoint({ ...next,
    summary: captureHotFinding(next.summary), ...(evidence ? { evidence } : {}) }));
  // Retention order: the newest checkpoint (the present), then the latest explicit
  // saves of each workspace, then the rest by most recent use or capture. An entry
  // that does not fit is skipped, so a smaller one behind it can still be kept.
  // This capture always stays, and stays last. Another computer's clock may run ahead of it.
  const captured = entries[entries.length - 1]!;
  const requests = isRequestOnly(captured) ? [captured, ...protectedRequests(entries.filter(entry => entry !== captured)).slice(0, PROTECTED_REQUESTS - 1)] : protectedRequests(entries);
  const findings = entries.filter(entry => !isRequestOnly(entry));
  if (!findings.length) return entries.filter(entry => requests.includes(entry));
  const newest = findings[findings.length - 1]!;
  const history = findings.slice(0, -1);
  const savesByWorkspace = new Map<string, HotContinuityCheckpoint[]>();
  for (const entry of history.filter(entry => entry.origin === "remember").sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt))) {
    const key = entry.workspaceId ?? "";
    savesByWorkspace.set(key, [...(savesByWorkspace.get(key) ?? []), entry]);
  }
  const saves = new Set<HotContinuityCheckpoint>();
  let savedChars = 0;
  for (const entry of [...savesByWorkspace.values()].flatMap(list => list.slice(0, PROTECTED_SAVES))
    .sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt)).slice(0, PROTECTED_SAVES_TOTAL)) {
    // Saves may take at most half the history budget.
    const chars = entry.goal.length + entry.summary.length + taskEvidenceChars(entry.evidence);
    if (savedChars + chars > MAX_HISTORY_CHARS / 2) continue;
    savedChars += chars;
    saves.add(entry);
  }
  const recency = (entry: HotContinuityCheckpoint): number => Math.max(timestamp(entry.occurredAt), lastUsed?.(entry) ?? 0);
  const rest = history.filter(entry => !saves.has(entry)).map((entry, index) => ({ entry, index }))
    .sort((a, b) => recency(b.entry) - recency(a.entry) || b.index - a.index).map(({ entry }) => entry);
  const kept = new Set<HotContinuityCheckpoint>([newest]);
  let size = newest.goal.length + newest.summary.length + taskEvidenceChars(newest.evidence);
  for (const entry of [...[...saves].sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt)), ...rest]) {
    const chars = entry.goal.length + entry.summary.length + taskEvidenceChars(entry.evidence);
    if (kept.size >= MAX_CHECKPOINTS || size + chars > MAX_HISTORY_CHARS) continue;
    kept.add(entry);
    size += chars;
  }
  // Stored order stays chronological by capture.
  return entries.filter(entry => kept.has(entry) || requests.includes(entry));
};

const STOP_WORDS = new Set(("a an and are as at be been but by can do for from had has have i if in into is it its may of on or our should that the their then there these they this to was we were will with would you your").split(" "));
const terms = (value: string): Set<string> => new Set(
  value.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}_-]+/gu)?.filter(
    (term) => term.length > 2 && !STOP_WORDS.has(term)
  ) ?? []
);

const collectHotCheckpoints = (snapshot: unknown, workspaceId?: string | null): HotContinuityCheckpoint[] => {
  const candidates: HotContinuityCheckpoint[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6) return;
    const item = record(value);
    if (!item) return;
    const owner = text(item.workspaceId) || text(item.workspace_id);
    if (workspaceId && owner && owner !== workspaceId) return;
    candidates.push(...readHotCheckpoints(item.continuityCheckpoints).filter(
      (entry) => !workspaceId || !entry.workspaceId || entry.workspaceId === workspaceId
    ));
    if (Array.isArray(item.scopes)) for (const scope of item.scopes) visit(scope, depth + 1);
    for (const key of ["content", "hotMemoryContent", "hot_memory_content", "hotMemory", "hot_memory"]) {
      if (item[key]) visit(item[key], depth + 1);
    }
  };
  visit(snapshot, 0);
  return candidates;
};

/** Every saved checkpoint for a workspace, newest first. */
export const listHotCheckpoints = (snapshot: unknown, workspaceId?: string | null): HotContinuityCheckpoint[] =>
  collectHotCheckpoints(snapshot, workspaceId).sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt));

export type HotSearchResult = { kind: "finding" | "request" | "source"; source: string | null; runtime: string; occurredAt: string; score: number; text: string };

/**
 * Term search over locally held checkpoints: findings, requests and observed
 * sources. Used when no hosted search exists (local-only profiles), so a
 * search command answers from what this machine has instead of failing.
 */
export const searchHotCheckpoints = (snapshot: unknown, query: string, topK = 10, workspaceId?: string | null): HotSearchResult[] => {
  const wanted = terms(query);
  if (!wanted.size) return [];
  const passages: Array<Omit<HotSearchResult, "score">> = [];
  const seen = new Set<string>();
  const add = (kind: HotSearchResult["kind"], source: string | null, entry: HotContinuityCheckpoint, body: string): void => {
    // Split on line boundaries so a returned passage is readable on its own.
    let chunk = "";
    const flush = (): void => {
      const text = chunk.trim();
      chunk = "";
      if (!text || seen.has(text)) return;
      seen.add(text);
      passages.push({ kind, source, runtime: entry.runtime, occurredAt: entry.occurredAt, text });
    };
    for (const line of body.split("\n")) {
      if (chunk.length + line.length > 1800) flush();
      chunk += `${line.slice(0, 1800)}\n`;
    }
    flush();
  };
  for (const entry of collectHotCheckpoints(snapshot, workspaceId).sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt))) {
    add("finding", null, entry, entry.summary);
    if (entry.goal) add("request", null, entry, entry.goal);
    for (const source of entry.evidence?.sources ?? []) add("source", source.source, entry, source.text);
  }
  const documents = passages.map(p => terms(`${p.source ?? ""}\n${p.text}`));
  return passages.map((passage, index) => {
    let score = 0;
    for (const term of wanted) {
      if (!documents[index]!.has(term)) continue;
      score += Math.log(1 + passages.length / documents.filter(doc => doc.has(term)).length);
    }
    return { ...passage, score: Number(score.toFixed(4)) };
  }).filter(result => result.score > 0).sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(50, topK)));
};

/**
 * Unfinished work to offer a session's first prompt, ahead of ordinary findings. Several sessions
 * may share a project: shared words decide first, then a prompt that asks to continue gets the
 * latest two, and any other prompt gets one only when nothing newer has finished here.
 */
const selectUnfinished = (all: HotContinuityCheckpoint[], goal: string, sessionId?: string | null): { selected: SelectedHotCheckpoint[] } => {
  const sessionOf = (entry: HotContinuityCheckpoint): string => JSON.stringify([entry.workspaceId, entry.runtime, entry.sessionId]);
  const finished = new Map<string, number>();
  for (const entry of all) if (!isUnfinished(entry) && entry.origin !== "remember") finished.set(sessionOf(entry), Math.max(finished.get(sessionOf(entry)) ?? 0, timestamp(entry.occurredAt)));
  const newestFinished = Math.max(0, ...finished.values());
  const groups = new Map<string, HotContinuityCheckpoint[]>();
  for (const entry of all.filter(entry => isUnfinished(entry) && entry.goal && entry.sessionId && entry.sessionId !== sessionId &&
    timestamp(entry.occurredAt) >= Date.now() - UNFINISHED_MAX_AGE_MS && (isRequestOnly(entry) || timestamp(entry.occurredAt) >= (finished.get(sessionOf(entry)) ?? 0)))
    .sort((a, b) => timestamp(a.occurredAt) - timestamp(b.occurredAt))) groups.set(sessionOf(entry), [...(groups.get(sessionOf(entry)) ?? []), entry]);
  const continuing = isContinuation(goal);
  const query = new Set([...terms(goal)].filter(term => !CONTINUATION_WORDS.has(term)));
  const ranked = [...groups.values()].map(entries => ({ entries, at: timestamp(entries.at(-1)!.occurredAt),
    // Match what was asked and done, not the fixed wording around it.
    shared: [...terms(entries.flatMap(entry => { const { notes, files } = readProgressSummary(entry.summary); return [entry.goal, ...notes, ...files]; }).join("\n"))].filter(term => query.has(term)).length }))
    .sort((a, b) => b.shared - a.shared || b.at - a.at);
  const related = ranked.filter(group => group.shared > 0);
  const chosen = related.length ? related.slice(0, continuing ? 2 : 1) : ranked.filter(group => continuing || group.at > newestFinished).slice(0, continuing ? 2 : 1);
  return { selected: chosen.map(({ entries }) => {
    // Turns of one session that were not joined when captured still belong to one interrupted stretch of work.
    const work = [...entries].reverse().filter(entry => !isRequestOnly(entry)), latest = work[0] ?? entries.at(-1)!;
    const evidence = work.flatMap(entry => entry.evidence ? [entry.evidence] : []);
    // Separate tasks stay separate. The one asked for comes first, then the most recent, so no limit on space can hide it.
    // Judge a task by its work too: "billing" may appear only in the name of a file it edited.
    const matching = (entry: HotContinuityCheckpoint): number => { const { notes, files } = readProgressSummary(entry.summary); return [...terms([entry.goal, ...notes, ...files].join("\n"))].filter(term => query.has(term)).length; };
    const recent = [...entries].reverse(), tasks = recent.filter(entry => !isBareContinuation(entry.goal));
    const goals = [...new Set((tasks.length ? tasks : recent.slice(0, 1)).map((entry, i) => ({ goal: entry.goal, score: matching(entry), i })).sort((a, b) => b.score - a.score || a.i - b.i).map(task => task.goal))];
    return { ...latest, occurredAt: entries.at(-1)!.occurredAt, goal: goals.join(ANOTHER_TASK), match: "related" as const,
      ...(work.length ? { summary: work.slice(0, -1).reverse().reduce((saved, entry) => inProgressSummary(readProgressSummary(entry.summary), saved), work.at(-1)!.summary) } : {}),
      ...(evidence.length === 1 ? { evidence: evidence[0] } : evidence.length ? { evidence: normalizeTaskEvidence({ ...evidence[0], sources: preferFileSources(evidence.flatMap(item => item.sources)), omittedSources: evidence.flatMap(item => item.omittedSources ?? []) }) } : {}) };
  }) };
};

export const selectHotCheckpoints = (
  snapshot: unknown, goal: string | null, workspaceId?: string | null, firstPrompt?: { sessionId?: string | null }
): SelectedHotCheckpoint[] => {
  const all = collectHotCheckpoints(snapshot, workspaceId);
  const unfinished = firstPrompt ? selectUnfinished(all, goal ?? "", firstPrompt.sessionId) : { selected: [] };
  return [...unfinished.selected, ...selectFindings(all.filter(entry => firstPrompt ? !isUnfinished(entry) : !isRequestOnly(entry)), goal)];
};

const selectFindings = (candidates: HotContinuityCheckpoint[], goal: string | null): SelectedHotCheckpoint[] => {
  // A new finding does not revoke earlier source observations. Merge evidence
  // across host bodies and keep distinct earlier findings visibly historical.
  // Request identity is exact: case and whitespace can be contract literals.
  const groups = new Map<string, HotContinuityCheckpoint[]>();
  for (const entry of candidates.reverse().sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt))) {
    const identity = entry.origin === "remember"
      ? JSON.stringify(["remember", entry.runtime, entry.sessionId, entry.turnId])
      : entry.goal && isContinuation(entry.goal) ? JSON.stringify([entry.goal, entry.runtime, entry.sessionId])
      : entry.goal || JSON.stringify([entry.runtime, entry.sessionId, entry.turnId, entry.occurredAt, entry.summary]);
    const key = JSON.stringify([entry.workspaceId, identity]);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const unique: SelectedHotCheckpoint[] = [...groups.values()].map(entries => {
    const latest = entries[0]!;
    const evidenceEntries = entries.flatMap(entry => entry.evidence ? [entry.evidence] : []);
    const evidence = evidenceEntries.length ? normalizeTaskEvidence({ version: 1,
      coverage: evidenceEntries.some(e => e.coverage === "bounded") ? "bounded" : "unavailable",
      omitted: Math.max(...evidenceEntries.map(e => e.omitted)), sources: evidenceEntries.flatMap(e => e.sources),
      omittedSources: evidenceEntries.flatMap(e => e.omittedSources ?? []).reverse(),
      workspace: evidenceEntries.find(e => e.workspace)?.workspace,
      // Earlier reports can supply excerpts, never the verification of this finding.
      basis: latest.evidence?.basis,
    }) : undefined;
    const seen = new Set([latest.summary]);
    const earlierFindings = entries.slice(1).filter(entry => {
      if (seen.has(entry.summary)) return false;
      seen.add(entry.summary); return true;
    }).slice(0, 3).map(({ runtime, occurredAt, summary }) => ({ runtime, occurredAt, summary }));
    return { ...latest, ...(evidence ? { evidence } : {}), ...(earlierFindings.length ? { earlierFindings } : {}) };
  });
  const query = terms(goal ?? "");
  const documents = unique.map((entry) => terms(`${entry.goal}\n${entry.summary}\n${entry.earlierFindings?.map(f => f.summary).join("\n") ?? ""}\n${entry.evidence?.sources.map(s => `${s.source}\n${s.text}`).join("\n") ?? ""}`));
  const scored = unique.map((entry, index) => {
    let score = 0;
    for (const term of query) {
      if (!documents[index]!.has(term)) continue;
      const frequency = documents.filter((doc) => doc.has(term)).length;
      // Shared prompt boilerplate carries little weight; task-specific terms dominate.
      score += Math.log(1 + unique.length / frequency) / frequency;
    }
    return { entry, score, index };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
  const first = scored[0];
  if (!first) return [];
  const chosen: SelectedHotCheckpoint[] = scored.filter((entry, index) => index === 0 || (entry.score > 0 && entry.score >= first.score * 0.6))
    .slice(0, 2).map(({ entry, score }) => ({ ...entry, match: score > 0 ? "related" as const : "unrelated" as const }));
  // An explicit save is a deliberate handoff. Boilerplate shared between an
  // unrelated later request and the current one must not rank it out, so the
  // most recent save in this workspace is always included. One only: every
  // extra entry divides the small per-prompt budget further.
  const saved: SelectedHotCheckpoint[] = chosen.some(entry => entry.origin === "remember") ? [] : unique.filter(entry => entry.origin === "remember")
    .sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt)).slice(0, 1).map(entry => ({ ...entry, match: "saved" as const }));
  // A handoff just imported here is what the next session came to continue. Include the latest
  // import, first, until the workspace has recorded a few newer checkpoints (one turn finishing
  // in the session that ran the import must not end it), even when the prompt shares no words with
  // it. Bounded in time so a clock running ahead on the importing machine cannot pin it indefinitely.
  const now = Date.now();
  const latestImport = unique.filter(entry => entry.turnId?.startsWith(IMPORTED_HANDOFF_TURN_PREFIX))
    .sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt))[0];
  const importedAt = latestImport ? timestamp(latestImport.occurredAt) : 0;
  const newerWork = latestImport ? unique.filter(entry => entry !== latestImport && timestamp(entry.occurredAt) > importedAt).length : 0;
  const pinned = latestImport && newerWork < IMPORT_PIN_NEWER_LIMIT &&
    importedAt <= now + IMPORT_PIN_SKEW_MS && importedAt >= now - IMPORT_PIN_MAX_AGE_MS ? latestImport : null;
  if (!pinned) return [...chosen, ...saved];
  const pinnedKey = (entry: SelectedHotCheckpoint): boolean =>
    entry.workspaceId === pinned.workspaceId && entry.turnId === pinned.turnId && entry.occurredAt === pinned.occurredAt && entry.summary === pinned.summary;
  const chosenPin = chosen.find(pinnedKey);
  return [{ ...pinned, match: chosenPin?.match === "related" ? "related" : "imported" }, ...[...chosen, ...saved].filter(entry => !pinnedKey(entry))];
};

/**
 * One line instead of a checkpoint that shares no terms with the prompt. The
 * session can still reach it, but its findings do not occupy every prompt.
 */
export const renderHotCheckpointPointer = (entry: SelectedHotCheckpoint, readCommand: string | null): string => {
  const request = entry.goal.replace(/\s+/g, " ").trim();
  const label = request ? `"${request.length > 120 ? `${request.slice(0, 117)}...` : request}"` : "an earlier task";
  const how = readCommand ? `read it with: ${readCommand} (or search: crosshead memory search "<query>")` : 'search it with: crosshead memory search "<query>"';
  return `Crosshead: a saved checkpoint for ${label} (${entry.runtime}, ${entry.occurredAt || "time unknown"}) shares no terms with this prompt and is not shown. If it is relevant, ${how}`;
};

/** Where the reader is now, so saved state can be compared with it. */
export type HotRenderWorkspace = { root: string; git: WorkspaceGitState | null; memo?: Map<string, string> };
const memoized = (here: HotRenderWorkspace, key: string, compute: () => string): string => {
  here.memo ??= new Map();
  if (!here.memo.has(key)) here.memo.set(key, compute());
  return here.memo.get(key)!;
};

export const renderHotCheckpoints = (saved: SelectedHotCheckpoint[], maxLength = HOT_CONTEXT_LIMIT, here?: HotRenderWorkspace): string => {
  if (saved.length === 0) return "";
  const entries = saved.map(entry => ({ ...entry, goal: quoteHeadings(entry.goal), summary: quoteHeadings(entry.summary),
    ...(entry.earlierFindings ? { earlierFindings: entry.earlierFindings.map(prior => ({ ...prior, summary: quoteHeadings(prior.summary) })) } : {}) }));
  let remaining = maxLength;
  const parts: string[] = [];
  // Conditional sentences, one case each: they are easier to apply than a ranking rule.
  const guidance = "Prior findings, observed earlier; not current truth. If one conflicts with the user's current message, follow the message. If one conflicts with a file or command output you see now, trust what you see now and say so. If saved findings conflict with each other, the later time does not settle it; check the source.";
  remaining -= guidance.length + 1;
  // Entries stay in priority order (an import or the best match first) so a page
  // or budget cut cannot push them out; within an entry the newest state is last.
  for (const [index, entry] of entries.entries()) {
    const drift = here ? memoized(here, `drift:${JSON.stringify(entry.evidence?.workspace ?? null)}`, () => describeWorkspaceDrift(entry.evidence?.workspace, here.git, here.root)) : "";
    const basis = entry.evidence?.basis;
    const validity = basis || classifyFinding(entry.summary) ? checkBasis(basis,here?.root,entry.summary) : undefined;
    const caution = validity && validity.state !== "unchanged" ? validity.note+"\n" : "";
    const unfinished = isUnfinished(entry) ? `Unfinished when last saved at ${entry.occurredAt}. That session may still be running.\n` : "";
    const heading = `${entry.origin === "remember" ? "Explicitly saved memory" : "Hot memory findings"} (${entry.runtime}):\n${unfinished}${caution}${drift ? `${drift}\n` : ""}`;
    // Every selected task gets room; one large history must not silently erase
    // another selected amendment or task. Unused space flows to later entries.
    const available = Math.floor(remaining / (entries.length - index)) - heading.length - 1;
    if (available < 160) break;
    // The assistant's final response is not the user's contract. Carry the
    // original request independently so user-only restrictions survive omission.
    // It gets 40%, or more when the finding and sources leave room.
    const spare = available - entry.summary.length - taskEvidenceChars(entry.evidence) - 300 * (entry.evidence?.sources.length ?? 0) - (entry.earlierFindings?.length ? 900 : 0) - 600;
    const requestText = entry.goal.slice(0, Math.max(0, Math.floor(available * 0.4) - 70, spare));
    const request = requestText ? `Prior task request:\n${requestText}${(requestText.length < entry.goal.length || !entry.goal.includes(INCOMPLETE)) && (entry.goalTruncated || requestText.length < entry.goal.length) ? "\n[request incomplete]" : ""}\n` : "";
    const historyReserve = entry.earlierFindings?.length ? Math.min(900, Math.floor((available - request.length) * 0.25)) : 0;
    // The agent's own finding and the observed sources compete for room. Neither
    // may crowd the other out: the finding keeps up to 45% when both are large.
    const shared = available - request.length - historyReserve;
    const findingReserve = Math.min(entry.summary.length + 20, Math.max(650, Math.floor(shared * 0.45)));
    const evidence = entry.evidence?.sources.length ? renderTaskEvidence(entry.evidence, Math.max(0, shared - findingReserve), entry.goal,
      here ? { workspaceRoot: here.root, head: here.git?.head ?? null, fileState: (file, excerpt) => memoized(here, `file:${file}\0${excerpt.slice(0, 1500)}`, () => fileExcerptState(here.root, file, excerpt)) as "missing" | "changed" | "same" } : undefined) : "";
    const latestLabel = entry.earlierFindings?.length ? `Latest agent finding (${entry.runtime} at ${entry.occurredAt}): ` : evidence ? "Agent finding: " : "";
    const findingBudget = available - request.length - historyReserve - (evidence ? evidence.length + 1 : 0) - latestLabel.length;
    const summary = entry.summary.length <= findingBudget ? entry.summary : compactContinuitySummary(entry.summary, findingBudget);
    const historyBudget = entry.earlierFindings?.length ? available - request.length - summary.length - latestLabel.length - (evidence ? evidence.length + 1 : 0) - 1 : 0;
    let history = "";
    const historyHeader = `Earlier agent findings (compare evidence with the update at ${entry.occurredAt || "a later time"} before resolving disagreements):`;
    if (historyBudget - historyHeader.length - 1 > 100) {
      // Oldest first, then the latest finding: the newest state is read last.
      // Budget goes to the most recent earlier finding first; the text then reads oldest to newest.
      const pieces: string[] = [];
      let used = 0;
      for (const prior of entry.earlierFindings ?? []) {
	const prefix = `\n${prior.runtime} at ${prior.occurredAt}: `;
	const space = historyBudget - historyHeader.length - 1 - used - prefix.length - 24;
	if (space < 60) break;
	const piece = prefix + prior.summary.slice(0, space) + (prior.summary.length > space ? " [finding incomplete]" : "");
	pieces.push(piece);
	used += piece.length;
      }
      const body = pieces.reverse().join("");
      // A header with no finding under it is noise.
      if (body) history = `${historyHeader}${body}\n`;
    }
    const latest = history || evidence ? latestLabel || "Agent finding: " : "";
    const finding = `${request}${evidence ? `${evidence}\n` : ""}${history}${latest}${summary}`.slice(0, available);
    parts.push(`${heading}${finding}`);
    remaining -= heading.length + finding.length + 1;
  }
  return `${guidance}\n${parts.join("\n")}`;
};
