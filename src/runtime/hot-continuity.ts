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
export const HOT_TURN_IN_PROGRESS = "Turn in progress: the session has not recorded a final response for this request yet. If nothing newer follows, it ended before finishing; the observed sources below are what it saw.";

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
      goal: text(item.goal).slice(0, HOT_REQUEST_LIMIT),
      ...(item.origin === "remember" ? { origin: "remember" as const } : {}),
      ...(item.goalTruncated === true || text(item.goal).length > HOT_REQUEST_LIMIT ? { goalTruncated: true } : {}),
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

export const updateHotCheckpoints = (
  previous: unknown, next: HotContinuityCheckpoint, lastUsed?: HotCheckpointLastUsed
): HotContinuityCheckpoint[] => {
  const sameTurn = (entry: HotContinuityCheckpoint): boolean =>
    entry.runtime === next.runtime && entry.workspaceId === next.workspaceId &&
    (entry.origin === "remember" || next.origin === "remember" ?
      entry.origin === next.origin && Boolean(next.turnId) && entry.turnId === next.turnId && entry.sessionId === next.sessionId :
    next.turnId ? entry.turnId === next.turnId && entry.sessionId === next.sessionId :
      Boolean(next.sessionId && entry.sessionId === next.sessionId && entry.goal === next.goal));
  const old = readHotCheckpoints(previous);
  const prior = old.slice().reverse().find(entry => sameTurn(entry) || (
    entry.workspaceId === next.workspaceId && Boolean(next.goal.trim()) && entry.goal.trim() === next.goal.trim()
  ));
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
  const entries = old.filter((entry) => !sameTurn(entry));
  entries.push(fitCheckpoint({ ...next, goal: next.goal.slice(0, HOT_REQUEST_LIMIT),
    ...(next.goalTruncated || next.goal.length > HOT_REQUEST_LIMIT ? { goalTruncated: true } : {}),
    summary: captureHotFinding(next.summary), ...(evidence ? { evidence } : {}) }));
  // Retention order: the newest checkpoint (the present), then the latest explicit
  // saves of each workspace, then the rest by most recent use or capture. An entry
  // that does not fit is skipped, so a smaller one behind it can still be kept.
  const newest = entries[entries.length - 1]!;
  const history = entries.slice(0, -1);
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
  return entries.filter(entry => kept.has(entry));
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

export const selectHotCheckpoints = (
  snapshot: unknown, goal: string | null, workspaceId?: string | null
): SelectedHotCheckpoint[] => {
  const candidates = collectHotCheckpoints(snapshot, workspaceId);
  // A new finding does not revoke earlier source observations. Merge evidence
  // across host bodies and keep distinct earlier findings visibly historical.
  // Request identity is exact: case and whitespace can be contract literals.
  const groups = new Map<string, HotContinuityCheckpoint[]>();
  for (const entry of candidates.reverse().sort((a, b) => timestamp(b.occurredAt) - timestamp(a.occurredAt))) {
    const identity = entry.origin === "remember"
      ? JSON.stringify(["remember", entry.runtime, entry.sessionId, entry.turnId])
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
    const heading = `${entry.origin === "remember" ? "Explicitly saved memory" : "Hot memory findings"} (${entry.runtime}):\n${caution}${drift ? `${drift}\n` : ""}`;
    // Every selected task gets room; one large history must not silently erase
    // another selected amendment or task. Unused space flows to later entries.
    const available = Math.floor(remaining / (entries.length - index)) - heading.length - 1;
    if (available < 160) break;
    // The assistant's final response is not the user's contract. Carry the
    // original request independently so user-only restrictions survive omission.
    const requestText = entry.goal.slice(0, Math.max(0, Math.floor(available * 0.4) - 70));
    const request = requestText ? `Prior task request:\n${requestText}${entry.goalTruncated || requestText.length < entry.goal.length ? "\n[request incomplete]" : ""}\n` : "";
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
