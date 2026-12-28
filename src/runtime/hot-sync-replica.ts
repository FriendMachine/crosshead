import { PROTECTED_SAVES, PROTECTED_SAVES_TOTAL, isRequestOnly, isUnfinished, protectedRequests } from "./hot-continuity";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { writeJsonFile } from "./runtime-persistence";
import { isDecisionScope } from "./workspace-hot-memory";
import { canonicalHotSync, hotSyncConflictIds, hotSyncSupersededIds, mergeHotSync, signHotSync, verifyHotSync } from "./hot-sync-signing";
import { HOT_SYNC_VERSION, hotSyncCounter, hotSyncName, type HotSyncCheckpoint, type HotSyncDocument, type HotSyncEnvelope, type HotSyncSnapshot } from "../protocol/hot-sync";
export interface HotSyncTransport {
	read(namespace: string, scope: string, known?: HotSyncSnapshot): Promise<HotSyncSnapshot>;
	write(snapshot: HotSyncSnapshot, content: HotSyncEnvelope): Promise<HotSyncSnapshot>;
	reset(snapshot: HotSyncSnapshot): Promise<HotSyncSnapshot>;
}
export const HOT_SYNC_LOCAL_BYTES = 64 * 1024 * 1024;
const REQUEST_WIRE_BYTES = 112 * 1024;
export const hotSyncTenantDirectory = (stateDir: string, origin: string, npub: string): string => path.join(stateDir, "hot-sync", createHash("sha256").update(JSON.stringify([origin, npub])).digest("hex"));
/** One quota covers snapshots, outboxes and profile/workspace metadata. */
export function writeHotSyncState(file: string, value: unknown): void {
	const dir = path.dirname(file), bytes = Buffer.byteLength(JSON.stringify(value, null, 2));
	const otherBytes = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith(".json") && path.join(dir, n) !== file).reduce((sum, n) => sum + statSync(path.join(dir, n)).size, 0) : 0;
	if (bytes + otherBytes > HOT_SYNC_LOCAL_BYTES)
		throw new Error("Hot-sync local quota exceeded; existing captures are preserved");
	writeJsonFile(file, value);
}
type RecordState = {
	version: 2;
	origin: string;
	npub: string;
	base: HotSyncEnvelope;
	pending: HotSyncEnvelope[];
	revision: number;
	pendingReset: boolean;
	lastSyncedAt: string | null;
	error: string | null;
	discardedByReset: number;
};
export type HotSyncInspection = RecordState & {
	local: HotSyncEnvelope | { document: HotSyncDocument };
	overflow: boolean;
	dirty: boolean;
	pendingCount: number;
	oldestPendingAt: string | null;
};
const decisionOverflow = (document: HotSyncDocument) => isDecisionScope(document.scope) &&
	(document.checkpoints.length > 64 || Buffer.byteLength(canonicalHotSync(document)) > 96 * 1024);

/** Retention only affects the view and acknowledged base; pending records stay durable. */
export function retainHotSync(document: HotSyncDocument, requiredIds: Set<string> = new Set()): HotSyncDocument {
	if (isDecisionScope(document.scope)) {
		// Never prune a parent or an incompatible revision. Overflow requires
		// explicit handling, including when two devices fill the same partition.
		if (decisionOverflow(document))
			throw new Error("Decision history is full. Export and reset this scope before adding more.");
		return document;
	}
	const conflictIds = hotSyncConflictIds(document), supersededIds = hotSyncSupersededIds(document);
	const required = (c: HotSyncCheckpoint) => requiredIds.has(c.conflictOf ?? c.id);
	const size = (c: HotSyncCheckpoint) => c.goal.length + c.summary.length + JSON.stringify(c.evidence ?? "").length;
	const mandatory = document.checkpoints.filter(required);
	if (mandatory.length > 12 || mandatory.reduce((sum, c) => sum + size(c), 0) > 30000)
		throw new Error("Pending conflict group exceeds the hot-memory budget; captures remain pending");
	// The newest visible checkpoint (the present) comes first; then the latest explicit
	// saves of each workspace, within half the character budget, ahead of other history.
	// Deterministic (no device-local use), so every device retains the same set.
	const visible = (c: HotSyncCheckpoint) => !supersededIds.has(c.id) && !conflictIds.has(c.id) && !c.conflictOf;
	const byRecency = (a: HotSyncCheckpoint, b: HotSyncCheckpoint) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || a.id.localeCompare(b.id);
	const newestId = document.checkpoints.filter(c => visible(c) && !isRequestOnly(c)).sort(byRecency)[0]?.id;
	const savesByWorkspace = new Map<string, HotSyncCheckpoint[]>();
	for (const c of document.checkpoints.filter(c => c.origin === "remember" && visible(c))
		.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || a.id.localeCompare(b.id)))
		savesByWorkspace.set(c.workspaceId, [...(savesByWorkspace.get(c.workspaceId) ?? []), c]);
	const protectedIds = new Set<string>();
	let protectedChars = 0;
	for (const c of [...savesByWorkspace.values()].flatMap(list => list.slice(0, PROTECTED_SAVES)).sort(byRecency).slice(0, PROTECTED_SAVES_TOTAL)) {
		if (protectedChars + size(c) > 15000) continue;
		protectedChars += size(c);
		protectedIds.add(c.id);
	}
	// The latest unanswered requests sit beside the findings, outside their limits. Older ones are dropped.
	const requests = protectedRequests(document.checkpoints.filter(visible));
	let chars = 0;
	const checkpoints: HotSyncCheckpoint[] = [];
	for (const c of document.checkpoints.filter(c => !requests.includes(c) && (required(c) || !visible(c) || !isRequestOnly(c))).sort((a, b) => Number(required(b)) - Number(required(a)) ||
		Number(supersededIds.has(a.id)) - Number(supersededIds.has(b.id)) || Number(b.id === newestId) - Number(a.id === newestId) ||
		Number(protectedIds.has(b.id)) - Number(protectedIds.has(a.id)) ||
		Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || a.id.localeCompare(b.id))) {
		if (checkpoints.length === 12 || chars + size(c) > 30000)
			continue;
		chars += size(c);
		checkpoints.push(c);
	}
	// Findings come first here too: requests must leave the signed document within its size on the wire.
	let bytes = Buffer.byteLength(JSON.stringify(checkpoints));
	for (const c of requests) {
		const more = Buffer.byteLength(JSON.stringify(c));
		if (bytes + more > REQUEST_WIRE_BYTES) continue;
		bytes += more;
		checkpoints.push(c);
	}
	checkpoints.sort((a, b) => a.id.localeCompare(b.id));
	const retainedReferences = (ids: Set<string>) => [...new Set(checkpoints.flatMap(c => [c.id, ...(c.conflictOf ? [c.conflictOf] : [])]).filter(id => ids.has(id)))].sort();
	// The latest CAS revision is authoritative for acknowledged history. Retire
	// watermarks when no retained checkpoint needs them; stale bases are never unioned back.
	const seen: Record<string, number> = Object.create(null);
	for (const c of checkpoints)
		if (c.sequence)
			seen[c.deviceId] = Math.max(seen[c.deviceId] ?? 0, document.seen?.[c.deviceId] ?? 0, c.sequence);
	const { seen: _seen, withheld: _withheld, superseded: _superseded, ...rest } = document;
	const withheld = retainedReferences(conflictIds), superseded = retainedReferences(supersededIds);
	return { ...rest, checkpoints, ...(Object.keys(seen).length ? { seen } : {}), ...(withheld.length ? { withheld } : {}), ...(superseded.length ? { superseded } : {}) };
}
/** Only unacknowledged captures are merged into the authoritative remote view. */
function appendCheckpoint(document: HotSyncDocument, checkpoint: HotSyncCheckpoint): HotSyncDocument {
	// A watermark cannot acknowledge a different pending event or erase a divergent
	// same-ID claim. Merge stable identities/variants before applying retention.
	const merged = mergeHotSync({ ...document, seen: undefined }, { ...document, seen: undefined, checkpoints: [checkpoint] });
	return { ...merged, seen: { ...document.seen, [checkpoint.deviceId]: Math.max(document.seen?.[checkpoint.deviceId] ?? 0, checkpoint.sequence ?? 0) } };
}
export class HotSyncReplica {
	private readonly file: string;
	private syncing: Promise<void> | null = null;
	private cached: {
		stamp: string;
		record: RecordState;
		inspection?: HotSyncInspection;
	} | null = null;
	private stamp(): string { const s = statSync(this.file); return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; }
	constructor(private readonly config: {
		stateDir: string;
		origin: string;
		npub: string;
		nsec: string;
		namespace: string;
		scope: string;
	}, private readonly transport: HotSyncTransport) {
		if (!hotSyncName(config.namespace) || !hotSyncName(config.scope))
			throw new Error("Invalid hot-sync boundary");
		const key = createHash("sha256").update(JSON.stringify([config.namespace, config.scope])).digest("hex");
		this.file = path.join(hotSyncTenantDirectory(config.stateDir, config.origin, config.npub), `${key}.json`);
	}
	private empty(): HotSyncDocument { return { version: HOT_SYNC_VERSION, namespace: this.config.namespace, scope: this.config.scope, epoch: 0, checkpoints: [] }; }
	private load(): RecordState {
		const c = this.config;
		if (!existsSync(this.file))
			return { version: 2, origin: c.origin, npub: c.npub, base: signHotSync(this.empty(), c.nsec), pending: [], revision: 0, pendingReset: false, lastSyncedAt: null, error: null, discardedByReset: 0 };
		const stamp = this.stamp();
		if (this.cached?.stamp === stamp)
			return this.cached.record;
		if (statSync(this.file).size > HOT_SYNC_LOCAL_BYTES)
			throw new Error("Hot-sync local quota exceeded");
		const r = JSON.parse(readFileSync(this.file, "utf8")) as RecordState;
		if (r.version !== 2 || r.origin !== c.origin || r.npub !== c.npub || !hotSyncCounter(r.revision) || !Array.isArray(r.pending) ||
			!verifyHotSync(r.base, c.npub, c.namespace, c.scope, r.base?.document?.epoch) ||
			!r.pending.every(e => verifyHotSync(e, c.npub, c.namespace, c.scope, r.base.document.epoch) && e.document.checkpoints.length === 1))
			throw new Error("Invalid local hot-sync record");
		this.cached = { stamp, record: r };
		return r;
	}
	private save(r: RecordState): void {
		writeHotSyncState(this.file, r);
		this.cached = { stamp: this.stamp(), record: r };
	}
	inspect(): HotSyncInspection {
		const r = this.load();
		if (this.cached?.record === r && this.cached.inspection)
			return structuredClone(this.cached.inspection);
		let document = r.base.document;
		for (const envelope of r.pending) {
			document = appendCheckpoint(document, envelope.document.checkpoints[0]!);
			if (!isDecisionScope(document.scope)) document = retainHotSync(document);
		}
		// The base and pending envelopes were verified separately. Their union
		// may exceed even the wire limit. Keep it readable for export only.
		const overflow = decisionOverflow(document);
		const local = overflow ? { document } : signHotSync(document, this.config.nsec);
		const inspection = { ...r, local, overflow, error: overflow ? "decision_history_full" : r.error,
			dirty: r.pendingReset || (!overflow && r.pending.length > 0), pendingCount: r.pending.length, oldestPendingAt: r.pending[0]?.document.checkpoints[0]?.occurredAt ?? null };
		if (this.cached?.record === r)
			this.cached.inspection = inspection;
		return structuredClone(inspection);
	}
	/**
	 * A turn saves its request and then its progress, each replacing the last. One that was never
	 * uploaded need not be: drop it, and let its replacement retire whatever it had replaced.
	 */
	private replaceUnsent(r: RecordState, next: HotSyncCheckpoint): { pending: HotSyncEnvelope[]; next: HotSyncCheckpoint } {
		const unchanged = { pending: r.pending, next };
		if (isDecisionScope(this.config.scope) || !next.sessionId || next.origin === "remember" || next.conflictOf || next.conflictsWith?.length || !next.supersedes?.length) return unchanged;
		const replaced = r.pending.filter(({ document: { checkpoints: [c] } }) => c && next.supersedes!.includes(c.id) && c.sessionId === next.sessionId && c.runtime === next.runtime &&
			c.workspaceId === next.workspaceId && c.origin !== "remember" && !c.conflictOf && !c.conflictsWith?.length && (c.turnId === next.turnId || isUnfinished(c)));
		const supersedes = [...new Set([...next.supersedes, ...replaced.flatMap(e => e.document.checkpoints[0]!.supersedes ?? [])])];
		if (!replaced.length || supersedes.length > 256) return unchanged;
		return { pending: r.pending.filter(e => !replaced.includes(e)), next: { ...next, supersedes } };
	}
	/**
	 * Another device's clock may run a little ahead. A request typed now still comes after the
	 * requests already here and after this session's own work, and a turn's later captures after its request.
	 */
	private inOrder(r: RecordState, next: HotSyncCheckpoint): HotSyncCheckpoint {
		if (isDecisionScope(this.config.scope) || next.origin === "remember" || next.conflictOf || !next.sessionId) return next;
		const own = Date.parse(next.occurredAt), here = [...r.base.document.checkpoints, ...r.pending.flatMap(e => e.document.checkpoints)];
		// A turn's first record is its request, even when "continue" already gave it earlier work.
		const request = isUnfinished(next) && !here.some(c => c.sessionId === next.sessionId && c.runtime === next.runtime && c.turnId === next.turnId && c.origin !== "remember");
		const seen = Math.max(0, ...here.filter(c => c.origin !== "remember" &&
			(c.sessionId === next.sessionId && c.runtime === next.runtime && (request || c.turnId === next.turnId && isUnfinished(c)) || request && isRequestOnly(c))).map(c => Date.parse(c.occurredAt) || 0));
		return seen >= own && seen - own < 86_400_000 ? { ...next, occurredAt: new Date(seen + 1).toISOString() } : next;
	}
	/** Returns the time it was saved under, which can differ slightly from the one given (see inOrder) unless `keepTime` is set. */
	capture(checkpoint: HotSyncCheckpoint, keepTime = false): string {
		const r = this.load();
		if (r.pendingReset)
			throw new Error("Hot-memory reset is pending; retry capture after reset");
		const captureBytes = (c: HotSyncCheckpoint) => canonicalHotSync({ ...c, id: c.conflictOf ?? c.id, conflictOf: undefined, sequence: undefined });
		if ([...r.base.document.checkpoints, ...r.pending.flatMap(e => e.document.checkpoints)].some(c => captureBytes(c) === captureBytes(checkpoint)))
			return checkpoint.occurredAt;
		const sequence = Math.max(r.base.document.seen?.[checkpoint.deviceId] ?? 0, ...r.pending.map(e => e.document.seen?.[checkpoint.deviceId] ?? 0)) + 1;
		const { pending, next: replacement } = this.replaceUnsent(r, checkpoint);
		const next = keepTime ? replacement : this.inOrder(r, replacement);
		const record = { ...next, sequence };
		if (checkpoint.goal.length + checkpoint.summary.length + JSON.stringify(checkpoint.evidence ?? "").length > 30000)
			throw new Error("Checkpoint exceeds the hot-memory budget");
		const envelope = signHotSync({ ...this.empty(), epoch: r.base.document.epoch, seen: { [checkpoint.deviceId]: sequence }, checkpoints: [record] }, this.config.nsec);
		// Verify the eventual single-record view fits too, before acknowledging capture.
		const current = isDecisionScope(this.config.scope) ? this.inspect().local.document : r.base.document;
		signHotSync(retainHotSync(appendCheckpoint(current, record)), this.config.nsec);
		this.save({ ...r, pending: [...pending, envelope] });
		return next.occurredAt;
	}
	resetLocally(): void {
		const r = this.load();
		this.save({ ...r, base: signHotSync({ ...this.empty(), epoch: r.base.document.epoch }, this.config.nsec), pending: [], pendingReset: true, discardedByReset: r.pending.length });
	}
	sync(): Promise<void> {
		if (!this.syncing)
			this.syncing = this.synchronize().finally(() => { this.syncing = null; });
		return this.syncing;
	}
	private validate(remote: HotSyncSnapshot): void {
		const c = this.config;
		if (remote.namespace !== c.namespace || remote.scope !== c.scope || !hotSyncCounter(remote.epoch) || !hotSyncCounter(remote.revision) ||
			(remote.content !== null && !verifyHotSync(remote.content, c.npub, c.namespace, c.scope, remote.epoch)))
			throw new Error("Invalid remote hot-sync record");
	}
	private async synchronize(): Promise<void> {
		const c = this.config;
		try {
			let r = this.load();
			const resetting = r.pendingReset;
			let remote = await this.transport.read(c.namespace, c.scope, { namespace: c.namespace, scope: c.scope, epoch: r.base.document.epoch, revision: r.revision, content: r.base });
			this.validate(remote);
			if (resetting && remote.epoch === r.base.document.epoch)
				remote = await this.transport.reset(remote);
			this.validate(remote);
			r = this.load();
			if (r.pendingReset && !resetting)
				return;
			if (remote.epoch < r.base.document.epoch || (remote.epoch === r.base.document.epoch && remote.revision < r.revision))
				throw new Error("Remote hot-sync rollback rejected");
			if (remote.epoch > r.base.document.epoch || r.pendingReset) {
				this.save({ ...r, base: remote.content ?? signHotSync({ ...this.empty(), epoch: remote.epoch }, c.nsec), pending: [], revision: remote.revision, pendingReset: false, lastSyncedAt: new Date().toISOString(), error: null, discardedByReset: r.discardedByReset + r.pending.length });
				return;
			}
			// Persist verified conflict evidence even if a pending upload cannot fit or fails.
			// The durable outbox stays separate, so this does not acknowledge local captures.
			if (remote.revision > r.revision) {
				r = { ...r, base: remote.content ?? signHotSync({ ...this.empty(), epoch: remote.epoch }, c.nsec), revision: remote.revision };
				this.save(r);
			}
			// Continue polling for a reset, but never upload a partial decision union.
			if (isDecisionScope(c.scope) && this.inspect().overflow) return;
			let merged = retainHotSync(remote.content?.document ?? { ...this.empty(), epoch: remote.epoch });
			// One bounded batch per visit makes progress fair across active scopes.
			const batch = r.pending.slice(0, 1);
			for (const envelope of batch) {
				const checkpoint = envelope.document.checkpoints[0]!;
				// A late request that newer ones have replaced is acknowledged and dropped. Requiring it would evict a finding.
				merged = retainHotSync(appendCheckpoint(merged, checkpoint), isRequestOnly(checkpoint) && !checkpoint.conflictOf ? new Set() : new Set([checkpoint.conflictOf ?? checkpoint.id]));
			}
			const content = signHotSync(merged, c.nsec);
			let accepted = remote;
			if (batch.length || (remote.content && canonicalHotSync(remote.content.document) !== canonicalHotSync(merged)))
				accepted = await this.transport.write(remote, content);
			this.validate(accepted);
			if (accepted !== remote && (accepted.epoch !== remote.epoch || accepted.revision <= remote.revision || canonicalHotSync(accepted.content?.document) !== canonicalHotSync(content.document)))
				throw new Error("Invalid hot-sync acknowledgment");
			r = this.load();
			if (r.pendingReset)
				return;
			const acknowledged = new Set(batch.map(e => e.signature));
			this.save({ ...r, base: accepted.content ?? content, pending: r.pending.filter(e => !acknowledged.has(e.signature)), revision: accepted.revision, lastSyncedAt: new Date().toISOString(), error: null });
		}
		catch (error) {
			const r = this.load();
			this.save({ ...r, error: "sync_failed" });
			throw error;
		}
	}
}
