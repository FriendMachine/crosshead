import { checkBasis, makeBasis, parseBasis, type FindingBasis } from "./finding-basis";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { getHotSyncManager, hotSyncEnabled, type HotSyncConfig } from "./hot-sync-manager";
import { isLocalOnlyRuntimeProfile } from "./local-hot-memory";
import { credentialLikeContent, privateEvidencePath } from "./task-evidence";
import { DECISION_RUNTIME } from "./workspace-hot-memory";

const actions = ["record", "reaffirm", "supersede", "exception"] as const;
const origins = ["user", "observation", "proposal"] as const;
const idPattern = /^[a-f0-9]{24}$/;
export type Decision = {
  basis?: FindingBasis;
  version: 1;
  id: string;
  date: string;
  parents: string[];
  action: typeof actions[number];
  origin: typeof origins[number];
  choice: string;
  rejected: string;
  because: string;
  revisitIf: string;
  scope: string[];
  evidence: string[];
  revision: string;
  host: string;
};

function text(value: unknown, field: string, max: number, optional = false): string {
  if (optional && (value === undefined || value === "")) return "";
  if (typeof value !== "string" || !value.trim() || value.length > max ||
      /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) || credentialLikeContent(value))
    throw new Error("Invalid or missing " + field + " (one line, up to " + max + " characters, no credentials)");
  return value.trim();
}

// A bounded partition has at most 64 revisions, including the root.
const maxParents = 63;
function list(value: unknown, field: string, required: boolean, limit = 8): string[] {
  if (!required && value === undefined) return [];
  if (!Array.isArray(value) || (required && !value.length) || value.length > limit)
    throw new Error(field + " needs " + (required ? "1" : "0") + " to " + limit + " entries");
  return [...new Set(value.map(item => {
    const v = text(item, field, 160);
    if (privateEvidencePath(v) || v.startsWith("/") || v.includes("\\") || v.split("/").includes("..") ||
        (field === "evidence" && !/^(?:ref:)?[\p{L}\p{N}._@#/+:-]+$/u.test(v)) || v.includes("://"))
      throw new Error("Use a public project-relative path or short reference for " + field);
    return v;
  }))];
}

function readFields(input: Record<string, unknown>) {
  const origin = input.origin, action = input.action;
  if (!origins.some(o => o === origin)) throw new Error("Choose --origin user, observation or proposal");
  if (!actions.some(a => a === action)) throw new Error("Expected record, reaffirm, supersede or exception");
  const host = text(input.host, "host", 32, true);
  if (host && !/^[a-z][a-z0-9-]*$/.test(host)) throw new Error("Expected a host name");
  if (action === "exception" && !host) throw new Error("Limit an exception with --for-host");
  return {
    action: action as Decision["action"], origin: origin as Decision["origin"],
    choice: text(input.choice, "choice", 240),
    rejected: text(input.rejected, "rejected", 240, true),
    because: text(input.because, "because", 400),
    revisitIf: text(input.revisitIf, "revisit-if", 240, true),
    scope: list(input.scope, "scope", true), evidence: list(input.evidence, "evidence", false),
    revision: text(input.revision, "revision", 96, true), host,
  };
}

/** Only verified envelopes from the expected profile and project reach this decoder.
 * Do not accept arbitrary checkpoint summaries as decisions. */
export function readDecisions(config: HotSyncConfig, workspace: string): Decision[] {
  if (!isLocalOnlyRuntimeProfile({apiBase:config.origin}) && !hotSyncEnabled())
    throw new Error("Decision memory requires signed hot sync for hosted profiles");
  const entries = getHotSyncManager(config).decisionHistory(workspace);
  const all = entries.map((entry): Decision => {
    const data = entry.evidence as Decision;
    if (data?.version !== 1 || entry.id !== data.id || !idPattern.test(data.id) || entry.occurredAt !== data.date ||
	!Array.isArray(data.parents) || data.parents.length > maxParents || data.parents.some(p => !idPattern.test(p)) ||
        (data.action === "record") !== (data.parents.length === 0) || data.origin === "proposal")
      throw new Error("Invalid signed decision");
    return { version:1, id:data.id, date:data.date, parents:data.parents, basis:parseBasis(data.basis), ...readFields({...data}) };
  });
  // Parentage, never timestamps, orders revisions. Reject missing and cyclic ancestry.
  const ordered: Decision[] = [];
  const ready = new Set<string>();
  while (ordered.length < all.length) {
    const next = all.filter(d => !ready.has(d.id) && d.parents.every(p => ready.has(p)));
    if (!next.length) throw new Error("Incomplete decision history");
    for (const d of next.sort((a,b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))) {
      ordered.push(d);
      ready.add(d.id);
    }
  }
  return ordered;
}

export function ancestry(all: Decision[], tip: Decision): Decision[] {
  const ids = new Set([tip.id]);
  return [...all].reverse().filter(d => {
    if (!ids.has(d.id)) return false;
    for (const id of d.parents) ids.add(id);
    return true;
  });
}

const rootOf = (all: Decision[], d: Decision) => ancestry(all,d).at(-1)!;
const heads = (all: Decision[]) => {
  const replaced = new Set(all.flatMap(d => d.parents));
  return all.filter(d => !replaced.has(d.id));
};

function view(all: Decision[], d: Decision) {
  const family = all.filter(other => rootOf(all,other).id === rootOf(all,d).id && other.host === d.host);
  const tips = heads(family);
  const status = !tips.includes(d) ? "superseded" : tips.length > 1 ? "conflicting" :
    d.action === "reaffirm" ? "reaffirmed" : "active";
  return { ...d, status };
}

// Daemon-local only. Each manager belongs to one runtime home, service, signer and profile.
// Keep the checkout path as well as the sync identity (linked checkouts can share history).
type Pending = { workspace: string; project: string; record: Decision; expires: number; needsId: boolean };
const previews = new WeakMap<ReturnType<typeof getHotSyncManager>, Map<string, Pending>>();
const previewLifetime = 30 * 60 * 1000;

function pendingFor(manager: ReturnType<typeof getHotSyncManager>, now: number) {
  let pending = previews.get(manager);
  if (!pending) previews.set(manager, pending = new Map());
  for (const [id, item] of pending) if (item.expires <= now) pending.delete(id);
  return pending;
}

function sameContent(a: Decision, b: Decision) {
  return isDeepStrictEqual({...a, id:b.id, date:b.date}, b);
}

export function decisionControl(config: HotSyncConfig, workspace: string, input: Record<string, unknown>, now = new Date()): Record<string, unknown> {
  if (!workspace.startsWith("repo:") || !path.isAbsolute(workspace.slice(5))) throw new Error("Expected a project root");
  const all = readDecisions(config, workspace);
  const find = (id: unknown) => {
    const d = all.find(item => item.id === id);
    if (!d) throw new Error("Decision not found in this project and profile");
    return d;
  };
  const signedBy = config.npub;
  const describe = (d:Decision) => ({...view(all,d), applicability:checkBasis(d.basis,workspace.slice(5),d.choice)});
  if (input.action === "list") return { signedBy, decisions:[...all].reverse().map(describe) };
  if (input.action === "show") {
    const d = find(input.id);
    return { signedBy, history:[...all].reverse().filter(x => rootOf(all,x).id === rootOf(all,d).id).map(describe) };
  }
  const manager = getHotSyncManager(config);
  const pending = pendingFor(manager, now.getTime());
  const project = manager.identify(workspace);
  const local = [...pending.values()].filter(item => item.workspace === workspace);
  for (const item of local) if (item.project !== project) pending.delete(item.record.id);
  const current = local.filter(item => item.project === project);
  let selected: Decision | undefined;
  if (input.action === "approve") {
    const candidates = current.filter(item => input.id === undefined || input.id === item.record.id);
    if (!candidates.length) throw new Error("No matching pending preview in this project and profile. Preview again.");
    if (input.id === undefined && candidates.some(item => item.needsId))
      throw new Error("Multiple previews. Use crosshead decide approve <id> with the reviewed preview ID.");
    const item = candidates[0];
    selected = item.record;
    if (selected.origin !== "proposal" && input.origin !== undefined && input.origin !== selected.origin)
      throw new Error("Cannot change a preview's origin. Preview again.");
    if (selected.origin === "proposal" && input.origin !== "user" && input.origin !== "observation")
      throw new Error("Confirm this proposal with --origin user or observation.");
    // Revalidate ancestry, policy and evidence through the ordinary save path. Never merge CLI edits.
    input = { ...selected, approve:true, origin:input.origin ?? selected.origin,
      parent:selected.parents[0], resolve:selected.parents.slice(1),
      kind:selected.basis?.kind, verifiedBy:selected.basis?.method };
  }
  let record: Decision;
  try {
    record = buildDecision(all, workspace, input, now, find);
    if (selected && !sameContent({...selected, origin:record.origin}, record))
      throw new Error("Decision evidence or content changed. Preview again.");
  } catch (error) {
    // A stale preview must not make a fresh one ambiguous. Capture failures below remain retryable.
    if (selected) pending.delete(selected.id);
    throw error;
  }
  if (selected) record = {...record, id:selected.id, date:selected.date};
  const preview = { ...record, workspace, signedBy, profile:config.profileName,
    storage:isLocalOnlyRuntimeProfile({apiBase:config.origin}) ? "local" : "signed hot sync" };
  if (input.approve !== true) {
    const match = current.find(item => sameContent(item.record, record));
    if (match) return { ...preview, ...structuredClone(match.record), saved:false, expiresAt:new Date(match.expires).toISOString() };
    if (pending.size >= 64) throw new Error("Too many pending previews. Approve a reviewed preview or wait for expiry.");
    // Once previews overlap, never let a bare approval silently fall back to a different one.
    for (const item of current) item.needsId = true;
    const expires = now.getTime() + previewLifetime;
    pending.set(record.id, {workspace, project, record:structuredClone(record), expires, needsId:current.length > 0});
    return { ...preview, saved:false, expiresAt:new Date(expires).toISOString() };
  }
  if (record.origin === "proposal") throw new Error("A proposal is only a preview. Confirm its basis with --origin user or observation.");
  manager.capture(DECISION_RUNTIME, {id:record.id, runtime:DECISION_RUNTIME, workspaceId:workspace,
    occurredAt:record.date, goal:"", summary:"", evidence:record});
  for (const item of current) {
    const draft = item.record.origin === "proposal" ? {...item.record, origin:record.origin} : item.record;
    if (sameContent(draft, record)) pending.delete(item.record.id);
  }
  return { ...preview, saved:true };
}

function buildDecision(all: Decision[], workspace: string, input: Record<string, unknown>, now: Date,
  find: (id: unknown) => Decision): Decision {
  const parent = input.parent === undefined ? undefined : find(input.parent);
  const action = input.action ?? "record";
  if ((action === "record") === !!parent) throw new Error("Revisit an existing record by ID");
  const parents = parent ? [...new Set([parent,...list(input.resolve, "resolve", false, maxParents - 1).map(find)])] : [];
  if (parent) {
    if (parents.some(d => d.host !== parent.host || rootOf(all,d).id !== rootOf(all,parent).id || view(all,d).status === "superseded"))
      throw new Error("Revisit the current revision of a single decision");
    if (action === "exception" && parent.host) throw new Error("Revisit the existing exception instead");
    if (action !== "exception" && input.host && input.host !== parent.host) throw new Error("Use an exception to narrow a choice");
    if (action === "reaffirm" && input.choice && input.choice !== parent.choice) throw new Error("Use supersede for a changed choice");
    const tips = heads(all.filter(d => d.host === parent.host && rootOf(all,d).id === rootOf(all,parent).id));
    if (tips.some(d => !parents.includes(d))) throw new Error("Resolve all competing tips with --resolve before continuing");
    if (action === "exception" && all.some(d => d.host === input.host && rootOf(all,d).id === rootOf(all,parent).id))
      throw new Error("Revisit the existing exception for this host");
  }
  const fields = readFields({
    ...input, action, origin: input.origin ?? "proposal", scope: input.scope ?? parent?.scope,
    host: input.host ?? parent?.host, choice: action === "reaffirm" ? parent?.choice : input.choice,
    rejected: input.rejected ?? (action === "reaffirm" ? parent?.rejected : parent?.choice),
    revisitIf: input.revisitIf ?? (action === "reaffirm" ? parent?.revisitIf : undefined),
  });
  if (action === "reaffirm" && !fields.evidence.length) throw new Error("Reaffirm with --evidence after checking the reason");
  const kind = input.kind ?? (action === "reaffirm" ? parent?.basis?.kind : undefined) ?? "decision";
  if (kind === "preference" && fields.origin !== "user") throw new Error("Only explicit user preferences are durable");
  const method = text(input.verifiedBy ?? "explicit record","verified-by",80);
  const basis = makeBasis(workspace,kind,fields.evidence,method,/^[0-9a-f]{40,64}$/.test(fields.revision) ? fields.revision : undefined);
  return {basis,version:1, id:randomUUID().replace(/-/g,"").slice(0,24), date:now.toISOString(),
    parents:parents.map(d => d.id), ...fields};
}

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
export function scopeMatches(scope: string[], prompt: string, paths: string[]): boolean {
  const tokens = new Set(words(prompt.slice(0,12000)));
  return scope.some(item => {
    if (paths.some(file => file === item || (item.endsWith("/") && file.startsWith(item)))) return true;
    if (item.includes("/") || item.includes(".")) return prompt.includes(item);
    const terms = words(item);
    return terms.length > 0 && terms.every(term => tokens.has(term) || tokens.has(term+"s"));
  });
}

export function applicableDecisions(all: Decision[], host: string) {
  return all.filter(d => !d.parents.length && (!d.host || d.host === host)).map(root => {
    const family = all.filter(d => rootOf(all,d).id === root.id && (!d.host || d.host === host));
    // Global successors and host exceptions evolve independently.
    const overrides = family.filter(d => d.host === host);
    const tips = heads(overrides.length ? overrides : family);
    return { root, tips };
  });
}

const brief = (s: string, n: number) => s.length > n ? s.slice(0,n-1)+"…" : s;
export function decisionPointers(all: Decision[], host: string, prompt: string, paths: string[] = [], directory?: string): string[] {
  return applicableDecisions(all,host).reverse()
    .filter(({root,tips})=>[root,...tips].some(d => scopeMatches(d.scope,prompt,paths)))
    .slice(0,2).flatMap(({root,tips}) => {
    const latest = tips[0]!;
    const show = "crosshead decide show " + latest.id;
    if (tips.length > 1) return ["Disputed decision. Reconcile concurrent revisions before relying on either. " + show];
    const current = latest === root ? "active" : latest.action === "reaffirm" ? "reaffirmed" :
      latest.action === "exception" ? "exception for "+host : "supersedes earlier choice";
    const source = latest.evidence[0] || latest.revision;
    const validity = checkBasis(latest.basis,directory,latest.choice);
    const label = ["stale","live"].includes(validity.state) ? "historical, recheck" : current;
    return [[latest.date.slice(0,10), label, "("+latest.origin+")", brief(latest.choice,84),
      "because "+brief(latest.because,110), latest.revisitIf && "Recheck if "+brief(latest.revisitIf,70),
      latest !== root && "Originally "+brief(root.choice,55)+" because "+brief(root.because,90),
      source && "Verify "+brief(source,55), brief(validity.note,130), show].filter(Boolean).join(" · ")];
  });
}
