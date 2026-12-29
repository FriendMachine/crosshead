import { encryptedHotSyncRequired, pinEncryptedHotSync } from "./hot-sync-privacy";
import { ENCRYPTED_HOT_SYNC } from "./hot-sync-encryption";
import { SAFE_GIT_ARGS } from "./safe-git";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { HotSyncReplica, hotSyncTenantDirectory, writeHotSyncState } from "./hot-sync-replica";
import { HostedOnlyBotsClient, HostedOnlyBotsRequestError } from "./hosted-client";
import { hotSyncName, HOT_SYNC_PROTOCOL_VERSION, HOT_SYNC_MAX_SCOPES, type HotSyncCheckpoint } from "../protocol/hot-sync";
import { isLocalOnlyRuntimeProfile } from "./local-hot-memory";
import { DECISION_RUNTIME, isDecisionScope, workspaceHotScope } from "./workspace-hot-memory";
import { hotSyncConflictIds, hotSyncSupersededIds } from "./hot-sync-signing";
import { normalizeTaskEvidence } from "./task-evidence";
/** Clients up to 0.5.4 saved each turn twice (turn end, then session end), as
 * separate records. Show only the newest record per session and turn; an
 * explicit remember is counted apart from the turn. Records without both ids
 * (legacy imports) are left alone. Inspection still shows every record. */
const latestPerTurn = (checkpoints: HotSyncCheckpoint[]): HotSyncCheckpoint[] => {
	const key = (c: HotSyncCheckpoint) => c.sessionId && c.turnId ? JSON.stringify([c.sessionId, c.turnId, c.origin === "remember"]) : null;
	const newer = (a: HotSyncCheckpoint, b: HotSyncCheckpoint) =>
		(Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id)) > 0;
	const latest = new Map<string, HotSyncCheckpoint>();
	for (const c of checkpoints) {
		const k = key(c);
		if (k && (!latest.has(k) || newer(c, latest.get(k)!))) latest.set(k, c);
	}
	return checkpoints.filter(c => { const k = key(c); return !k || latest.get(k) === c; });
};
export const hotSyncEnabled = () => process.env.CROSSHEAD_HOT_SYNC_ENABLED === undefined || process.env.CROSSHEAD_HOT_SYNC_ENABLED === "true";
export type HotSyncConfig = {
	stateDir: string;
	origin: string;
	npub: string;
	nsec: string;
	profileName: string;
};
type Metadata = {
	deviceId: string;
	workspaces: Record<string, string>;
	linked: Record<string, string>;
	migrated: Record<string, string>;
	mixedVersion: boolean;
	recoverySnapshots?: string[];
	lastDiscoveryAt?: string;
	/** Digest of the project names the server last accepted. */
	sentNames?: string;
	error?: string | null;
};
export function canonicalGitRemote(value: string): string | null {
	try {
		const raw = value.trim().replace(/^([^/@:]+@)?([^/:]+):([^/].*)$/, "ssh://$2/$3");
		const url = new URL(raw);
		if (!["ssh:", "https:", "http:", "git:"].includes(url.protocol))
			return null;
		const repo = url.pathname.replace(/\.git\/?$/, "").replace(/\/+$/, "");
		return url.hostname.toLowerCase() + (url.port ? `:${url.port}` : "") + repo;
	}
	catch {
		return null;
	}
}
const isHomeFolder = (folder: string): boolean => {
	// Ignores case and follows links, since the same home folder can be written several ways.
	const spellings = (value: string) => {
		const plain = path.resolve(value);
		try { return [plain.toLowerCase(), realpathSync(plain).toLowerCase()]; } catch { return [plain.toLowerCase()]; }
	};
	const home = spellings(homedir());
	return spellings(folder).some(spelling => home.includes(spelling));
};
/** A short name for a project: its link label, or its folder name. Never a path, and never the home folder's name (usually a username). */
export function projectDisplayName(raw: string, label?: string): string | null {
	const root = raw.replace(/^repo:/, "");
	const name = label ?? (path.isAbsolute(root) && !isHomeFolder(root) ? path.basename(path.resolve(root)) : "");
	const clean = name.replace(/\p{C}/gu, " ").replace(/\s+/g, " ").trim();
	return clean && clean.length <= 80 && !/[\\/]/.test(clean) ? clean : null;
}
/** Owned by one daemon, with serial network work and durable per-scope outboxes. */
export class HotSyncManager {
	readonly namespace: string;
	private readonly replicas = new Map<string, HotSyncReplica>();
	private readonly client: HostedOnlyBotsClient;
	private readonly metadataFile: string;
	private metadata: Metadata;
	private nextSync = 0;
	private failures = 0;
	private inflight: Promise<void> | null = null;
	private stopped = false;
	private legacyQueueError: string | null = null;
	private cursor = 0;
	private nextCapabilities = 0;
	private nextDiscovery = 0;
	private nextLegacyCheck = 0;
	private nextNames = 0;
	private sendingNames = false;
	private workspaceGeneration = 0;
	private active = new Set<string>();
	constructor(private readonly config: HotSyncConfig, client?: HostedOnlyBotsClient) {
		this.namespace = createHmac("sha256", config.nsec).update(`crosshead-profile-v1\n${config.profileName.normalize("NFC")}`).digest("hex");
		this.client = client ?? new HostedOnlyBotsClient({ apiBase: config.origin, npub: config.npub, nsec: config.nsec, encryptedHotSync: () => this.encrypted() });
		const directory = hotSyncTenantDirectory(config.stateDir, config.origin, config.npub);
		this.metadataFile = path.join(directory, `metadata-${this.namespace}.json`);
		this.metadata = existsSync(this.metadataFile) ? JSON.parse(readFileSync(this.metadataFile, "utf8")) : { deviceId: randomUUID(), workspaces: {}, linked: {}, migrated: {}, mixedVersion: false };
		if (!this.metadata.deviceId || !this.metadata.workspaces || !this.metadata.migrated)
			throw new Error("Invalid hot-sync metadata");
		if (existsSync(directory))
			for (const name of readdirSync(directory)) {
				if (!/^[a-f0-9]{64}\.json$/.test(name))
					continue;
				const record = JSON.parse(readFileSync(path.join(directory, name), "utf8"));
				if (record.origin === config.origin && record.npub === config.npub && record.base?.document?.namespace === this.namespace)
					this.replica(record.base.document.scope);
			}
	}
	private persist(): void { writeHotSyncState(this.metadataFile, this.metadata); }
	private digest(value: string): string { return createHmac("sha256", this.config.nsec).update(`crosshead-workspace-v1\n${value}`).digest("hex"); }
	/** The project's portable id, without registering it. */
	identify(raw: string): string {
		if (this.metadata.workspaces[raw])
			return this.metadata.workspaces[raw]!;
		let remote: string | null = null;
		const root = raw.startsWith("repo:") ? raw.slice(5) : raw;
		if (path.isAbsolute(root))
			try {
				remote = canonicalGitRemote(execFileSync("git", [...SAFE_GIT_ARGS, "-C", root, "config", "--get", "remote.origin.url"], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }));
			}
			catch { }
		return this.digest(remote ? `git:${remote}` : `local:${raw}`);
	}
	workspace(raw: string): string {
		if (this.metadata.workspaces[raw])
			return this.metadata.workspaces[raw]!;
		const id = this.identify(raw);
		this.metadata.workspaces[raw] = id;
		this.nextLegacyCheck = 0;
		this.workspaceGeneration++;
		this.persist();
		return id;
	}
	link(root: string, label: string): Record<string, unknown> {
		if (!label.trim() || label.length > 200)
			throw new Error("Workspace name must contain 1–200 characters");
		const raw = `repo:${path.resolve(root)}`, id = this.digest(`label:${label.normalize("NFC")}`);
		const previous = this.metadata.workspaces[raw];
		if (previous && previous !== id && [...this.replicas.values()].some(r => r.inspect().local.document.checkpoints.some(c => c.workspaceId === previous)))
			throw new Error("Workspace already contains hot memory; reset its scopes before relinking");
		this.metadata.workspaces[raw] = id;
		this.metadata.linked[raw] = label;
		this.nextLegacyCheck = 0;
		this.workspaceGeneration++;
		this.persist();
		return { workspaceId: id, workspaceRoot: path.resolve(root) };
	}
	private replica(scope: string): HotSyncReplica {
		if (!hotSyncName(scope))
			throw new Error("Invalid hot-sync scope");
		let r = this.replicas.get(scope);
		if (!r) {
			if (this.replicas.size >= HOT_SYNC_MAX_SCOPES)
				throw new Error("Hot-sync scope limit reached");
			r = new HotSyncReplica({ ...this.config, namespace: this.namespace, scope }, { read: (n, s, k) => this.client.readHotSync(n, s, k), write: (b, c) => this.client.writeHotSync(b, c), reset: b => this.client.resetHotSync(b) });
			this.replicas.set(scope, r);
		}
		return r;
	}
	activate(runtime: string, raw: string): void {
		const workspace = this.workspace(raw);
		for (const source of new Set([runtime, "codex", "claude-code", "pi", "omp", "hermes", "opencode", "agy"]))
			this.active.add(workspaceHotScope(source, workspace)!);
	}
	/** Ids of visible-candidate records that the per-turn collapse hides in this workspace scope. */
	hiddenDuplicateIds(runtime: string, raw: string): string[] {
		const scope = workspaceHotScope(runtime, this.workspace(raw))!;
		if (!this.replicas.has(scope)) return [];
		const document = this.replica(scope).inspect().local.document;
		const superseded = hotSyncSupersededIds(document), disputed = hotSyncConflictIds(document);
		const candidates = document.checkpoints.filter(c => !c.conflictOf && !superseded.has(c.id) && !disputed.has(c.id));
		const kept = new Set(latestPerTurn(candidates).map(c => c.id));
		return candidates.filter(c => !kept.has(c.id)).map(c => c.id);
	}
	readWorkspace(runtime: string, raw: string): Record<string, unknown> { this.activate(runtime, raw); return this.read(workspaceHotScope(runtime, this.workspace(raw))!, false, raw, true); }
	/** Read only the verified partition belonging to this profile and workspace. */
	decisionHistory(raw: string): HotSyncCheckpoint[] {
		if (![...this.replicas.keys()].some(isDecisionScope)) return [];
		const workspace = this.identify(raw);
		const scope = workspaceHotScope(DECISION_RUNTIME, workspace)!;
		const replica = this.replicas.get(scope);
		if (!replica) return [];
		this.active.add(scope);
		const { document } = replica.inspect().local;
		if (document.checkpoints.some(c => c.workspaceId !== workspace || c.runtime !== DECISION_RUNTIME || c.conflictOf)
			|| hotSyncConflictIds(document).size || hotSyncSupersededIds(document).size)
			throw new Error("Invalid or conflicting decision partition. Inspect the signed hot-sync scope.");
		return document.checkpoints;
	}
	/**
	 * Several checkouts can share one project. `as` includes the asking folder even before it is
	 * registered; `only` leaves out the others, so a capture builds on its own project's record.
	 */
	read(scope = "all", inspect = false, as?: string, only = false): Record<string, unknown> {
		const asked = as === undefined ? undefined : this.identify(as);
		const entries = (scope === "all" ? [...this.replicas.entries()] : [[scope, this.replica(scope)] as const]).flatMap(([name, replica]) => {
			if (isDecisionScope(name) && !inspect) return [];
			const r = replica.inspect();
			if(r.local.document.checkpoints.some(c=>workspaceHotScope(c.runtime,c.workspaceId)!==name))throw new Error("Hot-sync checkpoint belongs to another workspace scope");
			const superseded = hotSyncSupersededIds(r.local.document);
			const disputed = hotSyncConflictIds(r.local.document);
			const candidates = inspect ? r.local.document.checkpoints : latestPerTurn(r.local.document.checkpoints.filter(c => !c.conflictOf && !superseded.has(c.id) && !disputed.has(c.id)));
			const portable = candidates[0]?.workspaceId;
			const aliases = Object.entries(this.metadata.workspaces).filter(([raw, id]) => id === portable && !(only && asked === portable && raw !== as)).map(([raw]) => raw);
			if (as !== undefined && asked === portable && !aliases.includes(as)) aliases.push(as);
			// Unmapped remote projects are inspectable but cannot cross into another workspace.
			return (aliases.length ? aliases : [portable ?? "unmapped"]).map(workspaceId => ({ scope: name, content: JSON.stringify({ workspaceId, continuityCheckpoints: candidates.map(c => ({ ...c, workspaceId })) }), integrity: "verified", sync: { pending: r.pendingReset || r.pendingCount > 0, pendingCount: r.pendingCount, lastSuccessfulSyncAt: r.lastSyncedAt, error: r.error, discardedByReset: r.discardedByReset, conflicts: r.local.document.checkpoints.filter(c => c.conflictOf || hotSyncConflictIds(r.local.document).has(c.id)).length } }));
		});
		return scope === "all" ? { scope, scopes: entries } : entries[0] ?? { scope, content: "" };
	}
	capture(_scope: string, checkpoint: Omit<HotSyncCheckpoint, "deviceId">, keepTime = false): string {
		const workspaceId = this.workspace(checkpoint.workspaceId);
		const scope = workspaceHotScope(checkpoint.runtime, workspaceId)!;
		this.active.add(scope);
		const savedAt = this.replica(scope).capture({ ...checkpoint, workspaceId, deviceId: this.metadata.deviceId }, keepTime);
		this.persist();
		if (!this.failures)
			this.nextSync = Math.min(this.nextSync, Date.now() + 1250);
		return savedAt;
	}
	private captureLegacy(raw: string, runtime: string, checkpoint: Record<string, unknown>): void {
		const digest = createHash("sha256").update(JSON.stringify(checkpoint)).digest("hex");
		const workspaceId = this.workspace(raw), scope = workspaceHotScope(runtime, workspaceId)!;
		this.active.add(scope);
		// Identical imports on two devices must have identical signed provenance.
		this.replica(scope).capture({ id: `legacy:${digest}`, deviceId: `legacy:${digest}`, runtime, workspaceId, occurredAt: String(checkpoint.occurredAt), goal: String(checkpoint.goal).slice(0, 2000), summary: String(checkpoint.summary).slice(0, 6000), ...(checkpoint.origin === "remember" ? { origin: "remember" as const, turnId: typeof checkpoint.turnId === "string" ? checkpoint.turnId : `legacy:${digest}` } : {}), evidence: normalizeTaskEvidence(checkpoint.evidence) ?? undefined });
		this.persist();
	}
	/** Import a durable pre-sync queue snapshot before allowing any new upload.
	 * Stable IDs make an interrupted import safe to repeat before removing its row. */
	setLegacyQueueError(error: string | null): void { this.legacyQueueError = error; }
	importQueuedLegacy(state: Record<string, unknown>, fallbackRuntime: string, fallbackWorkspace: string | null): void {
		const raw = typeof state.workspaceId === "string" ? state.workspaceId : fallbackWorkspace;
		if (!raw) throw new Error("Queued hot memory has no workspace; retain it for recovery");
		const runtime = typeof state.runtime === "string" ? state.runtime : fallbackRuntime;
		const scope = workspaceHotScope(runtime, this.workspace(raw))!;
		const replica = this.replica(scope).inspect();
		// A legacy queue has no reset epoch. Preserve ambiguous snapshots for
		// explicit recovery rather than silently discarding or resurrecting them.
		if (replica.pendingReset || replica.base.document.epoch > 0)
			throw new Error("Queued legacy hot memory needs review after a reset");
		if (!Array.isArray(state.continuityCheckpoints) || !state.continuityCheckpoints.length)
			throw new Error("Queued hot memory has no checkpoints; retain it for recovery");
		// An undiscovered remote reset can discard epoch-zero pending captures.
		// Retain the exact original locally even after the old queue row is removed.
		const digest = createHash("sha256").update(JSON.stringify(state)).digest("hex");
		const recoveryFile = `legacy-recovery-${this.namespace}-${digest}.json`;
		if (!(this.metadata.recoverySnapshots ?? []).includes(recoveryFile)) {
			if ((this.metadata.recoverySnapshots?.length ?? 0) >= 200) throw new Error("Legacy recovery snapshot limit reached");
			writeHotSyncState(path.join(path.dirname(this.metadataFile), recoveryFile), state);
			this.metadata.recoverySnapshots = [...(this.metadata.recoverySnapshots ?? []), recoveryFile];
			this.persist();
		}
		for (const value of state.continuityCheckpoints) {
			const checkpoint = value as Record<string, unknown>;
			if (!checkpoint || typeof checkpoint.goal !== "string" || typeof checkpoint.summary !== "string" || typeof checkpoint.occurredAt !== "string" || !Number.isFinite(Date.parse(checkpoint.occurredAt)))
				throw new Error("Invalid queued hot-memory checkpoint; retain it for recovery");
			this.captureLegacy(raw, runtime, checkpoint);
		}
	}
	reset(scope: string): Record<string, unknown> { this.replica(scope).resetLocally(); this.nextSync = 0; return { scope, status: "pending_reset", message: "Cleared on this machine. Other devices clear this scope when they next sync." }; }
	private changingEncryption = false;
	private remaining: number | null = null;
	private encrypted(): boolean {
		return encryptedHotSyncRequired(this.config.stateDir, {apiBase:this.config.origin,npub:this.config.npub});
	}

	async enableEncryption(confirmed: boolean, quarantineId?: string) {
		if (isLocalOnlyRuntimeProfile({apiBase:this.config.origin})) throw new Error("Local-only profiles do not sync");
		const effects = {
			identity:this.config.npub,
			scope:"All synced profiles using this key on this service. This change is one-way.",
			work:"Work will show activity only. Read recent sessions with crosshead inspect on a trusted device.",
			keys:"Back up the original profile secret securely. Losing every copy makes hosted encrypted memory unrecoverable.",
			migration:"Upgrade or stop all other clients first. Earlier readable copies can remain in backups, legacy memory and archives.",
			archives:"Automatic warm and cold uploads stop on this device. Earlier queued uploads stay local. Other devices can still upload readable archives until upgraded and configured. Separate exports and paid tools can still send readable data.",
		};
		if (!confirmed) return {...effects, confirmed:false, next:"Run memory sync encrypt --confirm-key-backup after making a backup."};
		if (this.changingEncryption) throw new Error("Encryption setup is already running");
		this.changingEncryption = true;
		const invalid: string[] = [];
		const quarantined: string[] = [];
		let supported = this.encrypted();
		try {
			// A legacy service cannot accept this choice. Pin only once support is
			// confirmed, still before activation so a lost response cannot downgrade.
			await this.inflight;
			const caps = await this.client.hotSyncCapabilities();
			if (caps.enabled !== true || (caps.encryption !== "available" && caps.encryption !== "required"))
				throw new Error("encryption_unavailable");
			supported = true;
			pinEncryptedHotSync(this.config.stateDir, this.config.origin, this.config.npub);
			this.remaining = null;
			this.remaining = await this.client.requireEncryptedHotSync();
			// Bounded batches can be resumed after a crash, conflict, timeout or lost receipt.
			while (this.remaining > invalid.length && !this.stopped) {
				const before: number = this.remaining - invalid.length;
				this.remaining = await this.client.migrateHotSyncBatch(invalid.length, row => {
					const id = createHash("sha256").update(JSON.stringify([this.config.npub, row])).digest("hex");
					if (id !== quarantineId) {
						invalid.push("namespace " + row.namespace + " scope " + row.scope + " ID " + id);
						return false;
					}
					// Never import unsigned content. Keep an owner-only local copy before
					// replacing the exact bad revision with a signed encrypted empty row.
					const file = path.join(path.dirname(this.metadataFile), "quarantine-" + id + ".json");
					writeHotSyncState(file, row);
					quarantined.push(file);
					return true;
				});
				if (this.remaining - invalid.length >= before) throw new Error("Migration made no progress");
			}
			if (this.remaining) throw new Error("Migration incomplete");
			const verified = await this.client.hotSyncCapabilities();
			if (verified.version !== ENCRYPTED_HOT_SYNC || !verified.enabled ||
				verified.encryption !== "required" || verified.remaining !== 0) throw new Error("Migration not confirmed");
			this.metadata.error = null;
			this.persist();
			return {...effects,confirmed:true, encryption:"end_to_end", remaining:0, quarantined};
		} catch {
			if (!supported) throw new Error("Server did not confirm encrypted sync support. No privacy setting changed. Upgrade the service and retry.");
			if (this.remaining === 0) this.remaining = null;
			this.metadata.error = "encryption_setup_incomplete";
			this.persist();
			const progress = this.remaining === null ? "" : " Remaining records at last check: " + this.remaining + ".";
			const repair = invalid.length ? " Unverified record " + invalid[0] +
				". Check the original profile key and backups. To keep this untrusted record locally and replace only its remote copy with an encrypted empty record, add --quarantine-unverified <ID>." : "";
			throw new Error("Encrypted sync setup incomplete. Local work is preserved." + progress + repair +
				" Check the server version and original profile key, then rerun memory sync encrypt --confirm-key-backup.");
		} finally {
			this.nextCapabilities = this.nextDiscovery = this.nextSync = 0;
			this.changingEncryption = false;
		}
	}
	status(): Record<string, unknown> {
		const scopes = [...this.replicas].map(([scope, r]) => { const x = r.inspect(); return { scope, epoch: x.base.document.epoch, remoteRevision: x.revision, pending: x.pendingCount, pendingReset: x.pendingReset, oldestPendingAt: x.oldestPendingAt, lastSuccessfulSyncAt: x.lastSyncedAt, conflicts: x.local.document.checkpoints.filter(c => c.conflictOf || hotSyncConflictIds(x.local.document).has(c.id)).length, error: x.error ?? (x.local.document.checkpoints.some(c=>workspaceHotScope(c.runtime,c.workspaceId)!==scope) ? "workspace_boundary_invalid" : null), discardedByReset: x.discardedByReset }; });
		const encryption = !this.encrypted() ? "server_readable" : this.remaining === 0 ? "end_to_end" : "encryption_required";
		return { enabled: true, encryption, migrationRemaining:this.remaining, initialSyncPending: !this.metadata.lastDiscoveryAt, lastSuccessfulDiscoveryAt: this.metadata.lastDiscoveryAt ?? null, pendingCount: scopes.reduce((n, s) => n + s.pending, 0), pendingScopes: scopes.filter(s => s.pending || s.pendingReset).length, state: encryption === "encryption_required" || this.legacyQueueError || this.metadata.error || this.metadata.mixedVersion || scopes.some(s=>s.conflicts>0 || s.error || s.discardedByReset>0) ? "needs_attention" : scopes.some(s => s.pending || s.pendingReset) || !this.metadata.lastDiscoveryAt ? "saved_locally" : "synced", error: this.legacyQueueError ?? this.metadata.error, mixedVersion: this.metadata.mixedVersion, legacyRecoverySnapshots: this.metadata.recoverySnapshots ?? [], namespace: this.namespace, scopes };
	}
	tick(): void {
		if (isLocalOnlyRuntimeProfile({ apiBase: this.config.origin }) || this.stopped || this.changingEncryption || this.inflight || Date.now() < this.nextSync)
			return;
		this.inflight = this.flush(false).catch(() => { }).finally(() => { this.inflight = null; });
	}
	async stop(): Promise<void> { this.stopped = true; await this.inflight; }
	async flush(forceDiscovery = true): Promise<void> {
		if (isLocalOnlyRuntimeProfile({ apiBase: this.config.origin })) return;
		try {
			if (forceDiscovery || Date.now() >= this.nextCapabilities || (this.encrypted() && this.remaining !== 0)) {
			const capabilities = await this.client.hotSyncCapabilities();
			if (capabilities.encryption === "required") {
				pinEncryptedHotSync(this.config.stateDir, this.config.origin, this.config.npub);
				this.remaining = capabilities.remaining ?? null;
			}
			if (this.encrypted()) {
				if (capabilities.enabled !== true || capabilities.version !== ENCRYPTED_HOT_SYNC || capabilities.encryption !== "required" || this.remaining !== 0) {
					if (capabilities.encryption !== "required") this.remaining = null;
					throw new Error("encryption_setup_incomplete");
				}
			} else if (capabilities.version !== HOT_SYNC_PROTOCOL_VERSION || capabilities.enabled !== true)
				throw new Error("hot_sync_unavailable");
			this.nextCapabilities = Date.now() + 300000;
			}
			if (forceDiscovery || Date.now() >= this.nextDiscovery) {
			let cursor: string | null = null;
			for (let page = 0; page < 2 && !this.stopped; page++) {
				const listing = await this.client.listHotSync(this.namespace, cursor);
				if (!Array.isArray(listing.scopes) || listing.scopes.length > 64)
					throw new Error("Invalid scope page");
				for (const item of listing.scopes) {
					if (item.namespace !== this.namespace || !hotSyncName(item.scope))
						throw new Error("Invalid scope entry");
					this.replica(item.scope);
				}
				if (!listing.next_cursor)
					break;
				if (!hotSyncName(listing.next_cursor) || listing.next_cursor === cursor)
					throw new Error("Invalid scope cursor");
				cursor = listing.next_cursor;
			}
			this.nextDiscovery = Date.now() + 30000;
			this.metadata.lastDiscoveryAt = new Date().toISOString();
			}
			const scopes = [...this.replicas.entries()];
			// Two slots favor active/dirty scopes, two rotate through discovery/recovery.
			const preferred = scopes.filter(([scope, r]) => this.active.has(scope) || r.inspect().dirty);
			const selected = new Set<HotSyncReplica>();
			for (let i = 0; i < Math.min(2, preferred.length); i++)
				selected.add(preferred[(this.cursor + i) % preferred.length]![1]);
			for (let i = 0; i < scopes.length && selected.size < 4; i++)
				selected.add(scopes[(this.cursor + i) % scopes.length]![1]);
			let syncError: unknown;
			const resetAttempts = new Set<HotSyncReplica>();
			// Resets must reach the cloud before import, but ordinary captures must
			// wait until import has durably queued legacy checkpoints.
			for (const replica of selected) {
				if (this.stopped)
					break;
				if (!replica.inspect().pendingReset)
					continue;
				resetAttempts.add(replica);
				try { await replica.sync(); } catch(error) { syncError ??= error; }
			}
			this.cursor += 2;
			let migrated = false;
			if (this.legacyQueueError) syncError ??= new Error(this.legacyQueueError);
			else try {
				if (!this.encrypted() && (forceDiscovery || Date.now() >= this.nextLegacyCheck)) {
					const generation = this.workspaceGeneration;
					await this.migrateLegacy();
					this.nextLegacyCheck = generation === this.workspaceGeneration ? Date.now() + 60000 : 0;
				}
				migrated = true;
			} catch(error) { syncError ??= error; }
			// A failed import must not let a first upload create the revision that
			// would cause the next migration attempt to skip legacy history.
			if (migrated) for (const replica of selected) {
				if (this.stopped)
					break;
				if (resetAttempts.has(replica))
					continue;
				try { await replica.sync(); } catch(error) { syncError ??= error; }
			}
			if(syncError)throw syncError;
			this.failures = 0;
			this.metadata.error = null;
			this.persist();
			this.nextSync = Date.now() + ([...this.replicas.values()].some(r => r.inspect().dirty) ? 1500 : 15000) + Math.random() * 500;
			void this.sendProjectNames();
		}
		catch (error) {
			this.failures++;
			this.metadata.error = error instanceof Error && error.message === "encryption_setup_incomplete" ? error.message :
				error instanceof HostedOnlyBotsRequestError ? error.code ?? `http_${error.status}` : "sync_unavailable";
			this.persist();
			if (error instanceof HostedOnlyBotsRequestError && [401, 426, 503].includes(error.status)) this.nextCapabilities = 0;
			if (error instanceof HostedOnlyBotsRequestError && error.status === 401)
				this.client.setSession(null);
			this.nextSync = Date.now() + Math.max(error instanceof HostedOnlyBotsRequestError ? error.retryAfterMs : 0, Math.min(300000, 1000 * 2 ** Math.min(this.failures, 8))) + Math.random() * 1000;
			throw error;
		}
	}
	/** Synced project ids are keyed digests the server can't read, so the console needs names. Only projects with synced steps are named. */
	private projectNames(): Array<{ workspace_id: string; name: string }> {
		const synced = new Set([...this.replicas.values()].flatMap(r => r.inspect().base.document.checkpoints.map(c => c.workspaceId)));
		// Several checkouts can share one id; prefer a link label, then a main checkout over a worktree, then the shortest path.
		const rank = (raw: string) => (this.metadata.linked[raw] ? 0 : /[\\/]\.?worktrees[\\/]/.test(raw) ? 2 : 1) * 10_000 + raw.length;
		const names = new Map<string, string>();
		for (const raw of Object.keys(this.metadata.workspaces).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
			const id = this.metadata.workspaces[raw]!, name = projectDisplayName(raw, this.metadata.linked[raw]);
			if (name && synced.has(id) && !names.has(id)) names.set(id, name);
		}
		return [...names].map(([workspace_id, name]) => ({ workspace_id, name })).sort((a, b) => a.workspace_id.localeCompare(b.workspace_id));
	}
	/** Best effort and never awaited by sync: names are cosmetic, so a slow or failed request (or a server without the route) can't affect memory. */
	private async sendProjectNames(): Promise<void> {
		if (this.encrypted() || this.sendingNames || process.env.CROSSHEAD_SHARE_PROJECT_NAMES === "false" || this.stopped || Date.now() < this.nextNames) return;
		this.nextNames = Date.now() + 30_000;
		this.sendingNames = true;
		try {
			const names = this.projectNames(), digest = this.digest(JSON.stringify(names));
			if (!names.length || digest === this.metadata.sentNames) return;
			this.nextNames = Date.now() + 300_000;
			for (let i = 0; i < names.length; i += 200) {
				await this.client.suggestProjectNames(names.slice(i, i + 200));
				if (this.stopped) return;
			}
			this.metadata.sentNames = digest;
			this.persist();
		} catch { this.nextNames = Date.now() + 3_600_000; }
		finally { this.sendingNames = false; }
	}
	private async migrateLegacy(): Promise<void> {
		if (this.stopped)
			return;
		const legacy = await this.client.readHotMemory("all", 5000);
		for (const entry of Array.isArray(legacy.scopes) ? legacy.scopes : []) {
			if (this.stopped)
				return;
			if (entry.integrity !== "verified" || typeof entry.content !== "string")
				continue;
			let state: Record<string, unknown>;
			try {
				state = JSON.parse(entry.content);
			}
			catch {
				continue;
			}
			const raw = state.workspaceId;
			if (typeof raw !== "string" || !this.metadata.workspaces[raw])
				continue;
			const runtime = typeof state.runtime === "string" ? state.runtime : "shared";
			const scope = workspaceHotScope(runtime, this.workspace(raw))!;
			const digest = createHash("sha256").update(entry.content).digest("hex");
			const key = String(entry.scope);
			if (this.metadata.migrated[key]) {
				if (this.metadata.migrated[key] !== digest) {
					this.metadata.mixedVersion = true;
					this.persist();
				}
				continue;
			}
			// Never let a legacy import repopulate or block an explicitly reset scope.
			if(this.replica(scope).inspect().pendingReset)continue;
			const remote = await this.client.readHotSync(this.namespace, scope);
			// Linking can change the mapping while the cloud read is pending. Its
			// absence/reset proof is valid only for the scope that was read.
			if (workspaceHotScope(runtime, this.workspace(raw)) !== scope) continue;
			if(this.replica(scope).inspect().pendingReset)continue;
			if (remote.revision === 0 && remote.epoch === 0) {
				for (const checkpoint of Array.isArray(state.continuityCheckpoints) ? state.continuityCheckpoints : []) {
					if (typeof checkpoint.summary !== "string" || typeof checkpoint.goal !== "string" || !Number.isFinite(Date.parse(checkpoint.occurredAt)))
						continue;
					this.captureLegacy(raw, runtime, checkpoint);
				}
			}
			this.metadata.migrated[key] = digest;
			this.persist();
		}
	}
}
const managers = new Map<string, HotSyncManager>();
export function getHotSyncManager(config: HotSyncConfig): HotSyncManager {
	config = { ...config, origin: new URL(config.origin).toString().replace(/\/+$/, "") };
	const key = JSON.stringify([config.stateDir, config.origin, config.npub, config.profileName]);
	let manager = managers.get(key);
	if (!manager) {
		manager = new HotSyncManager(config);
		managers.set(key, manager);
	}
	return manager;
}
export function tickHotSyncManagers(stateDir: string): void { for (const [key, manager] of managers)
	if (JSON.parse(key)[0] === stateDir)
		manager.tick(); }
export async function stopHotSyncManagers(stateDir: string): Promise<void> { for (const [key, manager] of managers)
	if (JSON.parse(key)[0] === stateDir) {
		await manager.stop();
		managers.delete(key);
	} }
