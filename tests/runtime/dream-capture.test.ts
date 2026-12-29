import { pinEncryptedHotSync } from "../../src/runtime/hot-sync-privacy";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contextFromCli } from "../../src/runtime/cli/context";
import { buildContinuityGovernorState } from "../../src/runtime/continuity-governor";
import { buildDefaultContinuityPolicy } from "../../src/runtime/continuity-policy";
import { parseRuntimeContinuityOutcomeContent } from "../../src/runtime/continuity-outcomes";
import { HostedOnlyBotsClient } from "../../src/runtime/hosted-client";
import { stopHotSyncManagers } from "../../src/runtime/hot-sync-manager";
import { RuntimeLifecycleManager, type RuntimeLifecycleMemoryMode } from "../../src/runtime/lifecycle-engine";
import { ensureRuntimeHomeLayout, saveProfile } from "../../src/runtime/runtime-persistence";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

function harness(mode: RuntimeLifecycleMemoryMode = "assist") {
	vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED", "true");
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
	const home = mkdtempSync(path.join(tmpdir(), "dream-capture-"));
	const paths = ensureRuntimeHomeLayout(home);
	const key = generateSecretKey();
	const profile = {
		name: "project-secret", npub: nip19.npubEncode(getPublicKey(key)), apiBase: "http://127.0.0.1:9",
		workspaceScope: "repo" as const, memoryMode: mode, secureStoreMode: "file" as const,
		features: { coldSync: true, autoWarmPromotion: false, relay: false, feedback: false },
		createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	};
	saveProfile(paths, profile);
	const governor = buildContinuityGovernorState(buildDefaultContinuityPolicy(), []);
	const manager = () => new RuntimeLifecycleManager({
		paths, loadDefaultProfileName: () => profile.name, loadProfile: () => profile,
		loadSecret: () => ({ nsec: nip19.nsecEncode(key), session: null }), saveSecret: () => {},
		loadHealth: () => ({ queueDepth: 0, lastSuccessfulSyncAt: null, lastError: null }), saveHealth: () => {},
		loadContinuityGovernorState: () => governor, writeLog: () => {},
	});
	const lifecycle = manager();
	const upload = vi.spyOn(HostedOnlyBotsClient.prototype, "ingestColdMemory").mockResolvedValue({});
	const reflect = vi.spyOn(HostedOnlyBotsClient.prototype, "reflectContextPack").mockResolvedValue({});
	const command = async (...args: string[]) => JSON.parse(await contextFromCli([
		"dreams", "capture", ...args, "--home", home, "--profile", profile.name, "--workspace-root", home,
	]));
	const queue = () => JSON.parse(readFileSync(path.join(paths.state, "queue.json"), "utf8")).items;
	const event = {
		type: "turn.completed" as const, workspaceId: "repo:" + home, sessionId: "session", turnId: "turn", runtime: "codex",
		payload: { goal: "Repair the queue", summary: "Persist the queue before acknowledging capture.",
			transcript: [{ role: "user", content: "PRIVATE_TRANSCRIPT" }], newFact: "PRIVATE_SIGNAL",
			taskEvidence: { sources: [{ source: "README.md", content: "PRIVATE_SOURCE" }] } },
	};
	cleanups.push(async () => {
		await lifecycle.stop();
		await stopHotSyncManagers(paths.state);
		rmSync(home, { recursive: true, force: true });
	});
	return { home, paths, profile, governor, lifecycle, manager, upload, reflect, command, queue, event };
}

describe("scheduled dreaming from hot-sync turns", () => {
	it("prevents automatic readable archives of encrypted turns and holds outstanding uploads locally", async () => {
		const h = harness("auto");
		await h.lifecycle.handleEvent(h.event);
		const queued = h.queue().length;
		expect(queued).toBeGreaterThan(0);
		pinEncryptedHotSync(h.paths.state,h.profile.apiBase,h.profile.npub);
		h.profile.features.autoWarmPromotion = true;
		expect(await h.command("status")).toMatchObject({enabled:false, reason:expect.stringContaining("Encrypted")});
		await h.lifecycle.handleEvent({...h.event,turnId:"encrypted"});
		await h.lifecycle.flushDueItems();
		expect(h.upload).not.toHaveBeenCalled();
		expect(h.reflect).not.toHaveBeenCalled();
		expect(h.queue()).toHaveLength(queued);
		vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED","false");
		await expect(h.lifecycle.handleEvent({...h.event,turnId:"legacy"})).rejects.toThrow(/Encrypted memory/);
	});

	it("keeps assist opt-in local and sends only one bounded outcome per turn across Stop, restart and replay", async () => {
		const h = harness();
		expect(await h.command("status")).toMatchObject({ enabled: false, reason: expect.stringContaining("Assist") });
		await expect(h.command("enable")).rejects.toThrow(/one credit.*confirm-paid/);
		const first = await h.lifecycle.handleEvent({ ...h.event, turnId: "before" });
		expect(first.actions).toContainEqual(expect.objectContaining({ type: "context_reflect", status: "skipped", reason: expect.stringContaining("Assist") }));
		expect(h.queue()).toHaveLength(0);
		expect(await h.command("enable", "--confirm-paid")).toMatchObject({ enabled: true });
		const start = await h.lifecycle.handleEvent({ ...h.event, type: "turn.started" });
		expect(start.contextPack?.packId).toBeNull();
		await h.lifecycle.handleEvent(h.event);
		await h.lifecycle.handleEvent({ ...h.event, type: "session.ended" });
		await h.command("enable", "--confirm-paid");
		const resumed = h.manager();
		await resumed.handleEvent({ ...h.event, eventId: "host-retry" });
		expect(fetch).not.toHaveBeenCalled();
		const items = h.queue()[0].payload.items;
		expect(items).toHaveLength(1);
		expect(items[0].role).toBe("system");
		const outcome = parseRuntimeContinuityOutcomeContent(items[0].content)!;
		expect(outcome).toMatchObject({
			packId: expect.stringMatching(/^runtime-turn:[a-f0-9]{64}$/), goal: h.event.payload.goal,
			summary: h.event.payload.summary, minimumReflectionPayload: true, transcript: [],
			signalQuality: { score: 0, explicitSignalCount: 0, usedSummaryFallback: true },
		});
		expect(outcome.dedupeKey).toBe(outcome.packId);
		expect(items[0].content).not.toMatch(/PRIVATE_|dream-capture-|project-secret/);
		await resumed.flushDueItems();
		await resumed.handleEvent(h.event);
		await resumed.flushDueItems();
		expect(h.upload).toHaveBeenCalledExactlyOnceWith(items);
		expect(h.reflect).not.toHaveBeenCalled();
		await resumed.stop();
	});

	it("archives a completed turn once when its completion repeats", async () => {
		const h = harness("auto");
		const entries = () => h.queue().flatMap((item: { payload: { items: { role: string; content: string }[] } }) => item.payload.items)
			.filter((entry: { role: string }) => entry.role === "user");
		const manager = h.manager();
		await manager.handleEvent({ ...h.event, eventId: "first" });
		await h.manager().handleEvent({ ...h.event, eventId: "repeat" });
		expect(entries()).toHaveLength(1);
		await manager.handleEvent({ ...h.event, eventId: "same-words-later", turnId: "next" });
		expect(entries()).toHaveLength(2);
		await manager.stop();
	});

	it("keeps auto transcripts separate from the outcome and preserves a real pack's provenance", async () => {
		const h = harness("auto");
		const payload = { ...h.event.payload, packId: "verified-pack" };
		await h.lifecycle.handleEvent({ ...h.event, payload });
		await h.lifecycle.handleEvent({ ...h.event, type: "session.ended", payload });
		const items = h.queue()[0].payload.items;
		expect(items).toHaveLength(2);
		expect(JSON.parse(items[0].content)).toMatchObject({ packId: "verified-pack", transcript: [] });
		expect(items[1].content).toContain("PRIVATE_TRANSCRIPT");
		expect(h.reflect).not.toHaveBeenCalled();
		await h.command("disable");
		await h.lifecycle.flushDueItems();
		expect(h.upload).toHaveBeenCalledExactlyOnceWith([items[1]]);
	});

	it("never rebills a possibly accepted batch as a narrower archive after a crash and revocation", async () => {
		const h = harness("auto");
		await h.lifecycle.handleEvent(h.event);
		const file = path.join(h.paths.state, "queue.json");
		let beforeAck = "";
		h.upload.mockImplementationOnce(async () => {
			beforeAck = readFileSync(file, "utf8");
			return {};
		});
		await h.command("enable", "--confirm-paid");
		await h.lifecycle.flushDueItems();
		expect(JSON.parse(beforeAck).items[0]).toMatchObject({ sealed: true, attempts: 0 });
		writeFileSync(file, beforeAck);
		await h.command("disable");
		const resumed = h.manager();
		await resumed.flushDueItems();
		expect(h.upload).toHaveBeenCalledTimes(1);
		expect(h.queue()).toHaveLength(0);
		await resumed.stop();
	});

	it("accepts existing single-event approval and isolates failed turns from later events", async () => {
		const h = harness();
		await h.lifecycle.handleEvent({ ...h.event, type: "turn.failed", payload: {
			goal: "g".repeat(800), summary: "s".repeat(4000), allowColdSync: true, transcript: [],
		} });
		await h.lifecycle.handleEvent({ ...h.event, turnId: "two" });
		const items = h.queue()[0].payload.items;
		expect(items).toHaveLength(1);
		const outcome = JSON.parse(items[0].content);
		expect(outcome.taskSucceeded).toBe(false);
		expect(outcome.goal).toHaveLength(512);
		expect(outcome.summary).toHaveLength(2000);
	});

	it("redacts known credentials before truncating summary evidence", async () => {
		const h = harness();
		await h.command("enable", "--confirm-paid");
		await h.lifecycle.handleEvent({ ...h.event, payload: {
			prompt: "Trace ob_sess_fixture in staging", summary: "Bearer 12345678 and nsec1fakefake were removed.",
		} });
		const content = h.queue()[0].payload.items[0].content;
		expect(content).not.toMatch(/ob_sess_|nsec1|12345678/);
		expect(content).toContain("[redacted-session]");
		expect(content).toContain("[redacted-nsec]");
	});

	it("never promotes an archive recall approval into assist capture permission", async () => {
		const h = harness();
		await h.lifecycle.handleEvent({ ...h.event, payload: { ...h.event.payload, packId: "paid-recall-pack" } });
		expect(h.queue()).toHaveLength(0);
	});

	it.each(["revoke", "origin", "identity", "mode", "cold sync", "budget", "invalid preference"])("rechecks %s before sending", async change => {
		const h = harness();
		await h.command("enable", "--confirm-paid");
		await h.lifecycle.handleEvent(h.event);
		expect(h.queue()).toHaveLength(1);
		if (change === "revoke") {
			await h.command("disable");
			await h.command("enable", "--confirm-paid");
		}
		if (change === "origin") h.profile.apiBase = "http://127.0.0.1:8";
		if (change === "identity") h.profile.npub = nip19.npubEncode(getPublicKey(generateSecretKey()));
		if (change === "mode") h.profile.memoryMode = "manual";
		if (change === "cold sync") h.profile.features.coldSync = false;
		if (change === "budget") h.governor.effectivePolicy.governance.budgetCeilings.maxBudgetSats = 0;
		if (change === "invalid preference") {
			const dir = path.join(h.paths.state, "dream-capture");
			writeFileSync(path.join(dir, readdirSync(dir)[0]!), "{");
		}
		await h.lifecycle.flushDueItems();
		expect(h.upload).not.toHaveBeenCalled();
		expect(h.queue()).toHaveLength(0);
	});

	it("retains paused work and retries a paid request with identical bytes after another turn arrives", async () => {
		const h = harness();
		await h.command("enable", "--confirm-paid");
		await h.lifecycle.handleEvent(h.event);
		h.governor.paused = true;
		await h.lifecycle.flushDueItems();
		expect(h.upload).not.toHaveBeenCalled();
		h.governor.paused = false;
		h.upload.mockRejectedValueOnce(new Error("response lost"));
		await h.lifecycle.flushDueItems();
		const original = JSON.stringify(h.upload.mock.calls[0]);
		await h.lifecycle.handleEvent({ ...h.event, turnId: "two" });
		await h.lifecycle.flushDueItems();
		expect(h.upload).toHaveBeenCalledTimes(3);
		expect(JSON.stringify(h.upload.mock.calls[1])).toBe(original);
		expect(JSON.stringify(h.upload.mock.calls[2])).not.toBe(original);
	});

	it("rechecks approval after sign-in before sending any paid evidence", async () => {
		const h = harness();
		await h.command("enable", "--confirm-paid");
		await h.lifecycle.handleEvent(h.event);
		h.upload.mockRestore();
		const ingest = HostedOnlyBotsClient.prototype.ingestColdMemory;
		const auth = vi.fn(async () => {
			await h.command("disable");
			return { npub: h.profile.npub, sessionToken: "fixture", audience: h.profile.apiBase,
				expiresAt: "2099-01-01T00:00:00.000Z", scopes: [] };
		});
		// A parallel hot-sync probe uses its own client and must not consume this mock.
		vi.spyOn(HostedOnlyBotsClient.prototype, "ingestColdMemory").mockImplementationOnce(async function (
			this: HostedOnlyBotsClient, items
		) {
			vi.spyOn(this, "ensureSession").mockImplementationOnce(auth);
			return ingest.call(this, items);
		});
		const post = vi.spyOn(HostedOnlyBotsClient.prototype as any, "request");
		await h.lifecycle.flushDueItems(true);
		expect(auth).toHaveBeenCalledOnce();
		expect(post.mock.calls.map(([route]) => route)).not.toContain("/memory/cold/ingest");
		expect(h.queue()).toHaveLength(0);
	});

	it("blocks invalid configuration and does not treat generic approval as paid reflection consent", async () => {
		const h = harness("assist");
		await h.lifecycle.handleEvent({ ...h.event, payload: { ...h.event.payload, approved: true, transcript: [] } });
		expect(h.queue().filter((item: { kind: string }) => item.kind === "cold_batch")).toEqual([]);
		writeFileSync(path.join(h.paths.config, "continuity-policy.json"), "{");
		await expect(h.command("enable", "--confirm-paid")).rejects.toThrow(/Invalid continuity/);
	});

	it("rechecks an independent archive retry after dream revocation and rejects an oversized batch", async () => {
		const h = harness("auto");
		await h.lifecycle.handleEvent(h.event);
		await h.command("disable");
		h.upload.mockRejectedValueOnce(new Error("offline"));
		await h.lifecycle.flushDueItems(true);
		h.profile.apiBase = "http://127.0.0.1:19";
		await h.lifecycle.flushDueItems(true);
		expect(h.upload).toHaveBeenCalledTimes(1);
		h.governor.effectivePolicy.governance.budgetCeilings.maxBudgetSats = 1;
		await h.lifecycle.handleEvent({ ...h.event, turnId: "extra", payload: {
			...h.event.payload, transcript: [{ role: "assistant", content: "X".repeat(2048) }],
		} });
		expect(h.queue()).toEqual([]);
	});

	it("respects identity, workspace, policy and mode even with an approval on disk", async () => {
		const h = harness();
		await h.command("enable", "--confirm-paid");
		await h.lifecycle.handleEvent({ ...h.event, workspaceId: "repo:/somewhere-else" });
		await h.lifecycle.handleEvent({ ...h.event, payload: { ...h.event.payload, allowed_scope: { include_cold_memory: false } } });
		await h.lifecycle.handleEvent({ ...h.event, payload: { summary: "Missing goal" } });
		await h.lifecycle.handleEvent({ ...h.event, type: "tool.completed" });
		for (const mode of ["off", "manual"] as const) {
			h.profile.memoryMode = mode;
			await h.lifecycle.handleEvent(h.event);
		}
		h.profile.memoryMode = "assist";
		h.governor.paused = true;
		await h.lifecycle.handleEvent(h.event);
		h.governor.paused = false;
		h.governor.effectivePolicy.governance.budgetCeilings.maxColdItemsPerBatch = 0;
		await h.lifecycle.handleEvent(h.event);
		h.governor.effectivePolicy.governance.budgetCeilings.maxColdItemsPerBatch = 1;
		h.governor.effectivePolicy.memory.writeThreshold = "explicit_only";
		await h.lifecycle.handleEvent(h.event);
		h.governor.effectivePolicy.memory.writeThreshold = "auto";
		h.profile.apiBase = "http://127.0.0.1:0";
		await h.lifecycle.handleEvent(h.event);
		expect(h.queue().filter((item: { kind: string }) => item.kind === "cold_batch")).toHaveLength(0);
	});
});
