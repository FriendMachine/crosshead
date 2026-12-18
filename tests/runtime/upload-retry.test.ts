import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildContinuityGovernorState } from "../../src/runtime/continuity-governor";
import { buildDefaultContinuityPolicy } from "../../src/runtime/continuity-policy";
import { captureScope } from "../../src/runtime/dream-capture";
import { HostedOnlyBotsClient, HostedOnlyBotsRequestError } from "../../src/runtime/hosted-client";
import { RuntimeLifecycleManager } from "../../src/runtime/lifecycle-engine";

const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture(maxQueueAttempts = 1) {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected network request")));
  const state = mkdtempSync(path.join(tmpdir(), "upload-retry-"));
  homes.push(state);
  const file = path.join(state, "queue.json");
  const identity = (name: string) => {
    const key = generateSecretKey();
    return {
      profile: { name, npub: nip19.npubEncode(getPublicKey(key)), apiBase: "http://localhost:8080",
        memoryMode: "auto" as const, features: { coldSync: true, autoWarmPromotion: true } },
      secret: { nsec: nip19.nsecEncode(key), session: {
        npub: nip19.npubEncode(getPublicKey(key)), audience: "http://localhost:8080",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(), sessionToken: "fixture", scopes: ["memory:*", "billing:*"],
      } },
    };
  };
  const agents = new Map([["first", identity("first")], ["second", identity("second")]]);
  const governor = buildContinuityGovernorState(buildDefaultContinuityPolicy(), []);
  let now = Date.now();
  const manager = () => new RuntimeLifecycleManager({
    paths: { state }, now: () => new Date(now), maxQueueAttempts,
    loadDefaultProfileName: () => "first", loadProfile: name => agents.get(name)!.profile,
    loadSecret: name => agents.get(name)!.secret, saveSecret: () => {},
    loadContinuityGovernorState: () => governor, writeLog: () => {},
    loadHealth: () => ({ queueDepth: 0, lastSuccessfulSyncAt: null, lastError: null }), saveHealth: () => {},
  });
  const queue = () => JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ items: [], processedEventIds: [] }));
  const add = (id: string, name = "first", warm = false) => {
    const q = queue();
    const timestamp = new Date(now).toISOString();
    q.items.push({
      id, key: id, profileName: name, eventId: id, workspaceId: id, sessionId: id,
      kind: warm ? "warm_commit" : "cold_batch", createdAt: timestamp, availableAt: timestamp, attempts: 0,
      identityScope: captureScope(agents.get(name)!.profile, id),
      payload: warm ? { candidate: { content: id, scoring: { explicit: false }, inferred: { confidence: 1 } } } : { items: [{ timestamp, role: "user", content: id }] },
    });
    writeFileSync(file, JSON.stringify(q));
  };
  const backlog = (size: number) => {
    const q = queue();
    q.items = Array.from({ length: size }, (_, i) => ({
      ...q.items[0], id: String(i), payload: { items: [{ ...q.items[0].payload.items[0], content: String(i) }] },
    }));
    writeFileSync(file, JSON.stringify(q));
  };
  const client = HostedOnlyBotsClient.prototype;
  const cold = vi.spyOn(client, "ingestColdMemory").mockResolvedValue({});
  const warm = vi.spyOn(client, "createWarmMemory").mockResolvedValue({});
  const balance = vi.spyOn(client, "getBillingAccount").mockResolvedValue({ balance: { available_credits: 0 } });
  return { manager, file, add, backlog, queue, cold, warm, balance, governor, agents, advance: (ms: number) => { now += ms; } };
}

const payment = new HostedOnlyBotsRequestError({ status: 402, code: "payment_required", message: "funding required" });

describe("paid upload backoff", () => {
  it.each(["true", "false"])("persists one pause per identity and drains only after funding, hot sync %s", async enabled => {
    vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED", enabled);
    const h = fixture();
    const manager = h.manager();
    h.add("a");
    h.add("b");
    h.add("other", "second");
    h.cold.mockRejectedValueOnce(payment);
    await manager.flushDueItems(false);
    expect(h.cold).toHaveBeenCalledTimes(2);
    expect(h.cold.mock.calls[1][0][0].content).toBe("other");
    expect(h.queue().items.map((i: { id: string }) => i.id)).toEqual(["a", "b"]);
    expect(h.queue().items[0].sealed).toBe(true);
    expect(h.queue().items[1].sealed).toBeUndefined();
    h.add("new");
    h.add("warm", "first", true);
    const restarted = h.manager();
    await restarted.flushDueItems(true);
    expect(h.cold).toHaveBeenCalledTimes(2);
    expect(h.warm).not.toHaveBeenCalled();
    expect(h.balance).not.toHaveBeenCalled();
    h.advance(300_000);
    await restarted.flushDueItems(false);
    expect(h.balance).toHaveBeenCalledTimes(1);
    expect(h.cold).toHaveBeenCalledTimes(2);
    expect(h.queue().items).toHaveLength(4);
    expect(h.queue().items[0].sealed).toBe(true);
    expect(h.queue().items[1].sealed).toBeUndefined();
    h.balance.mockResolvedValue({ balance: { available_credits: 50 } });
    h.advance(300_000);
    await restarted.flushDueItems(false);
    expect(h.cold).toHaveBeenCalledTimes(3);
    expect(h.cold.mock.calls[2]).toEqual(h.cold.mock.calls[0]);
    for (let i = 0; i < 4; i++) {
      h.advance(3_000);
      await restarted.flushDueItems(false);
    }
    expect(h.queue().items).toHaveLength(0);
    expect(h.cold).toHaveBeenCalledTimes(5);
    expect(h.warm).toHaveBeenCalledOnce();
  });

  it("honors Retry-After across queued work, forced flushes, restarts and new captures", async () => {
    const h = fixture();
    h.add("one");
    h.add("two");
    h.cold.mockRejectedValueOnce(new HostedOnlyBotsRequestError({ status: 429, retryAfterMs: 95_000, message: "slow down" }));
    await h.manager().flushDueItems();
    h.add("three");
    h.advance(94_999);
    await h.manager().flushDueItems(true);
    expect(h.cold).toHaveBeenCalledOnce();
    expect(h.queue().items).toHaveLength(3);
    h.advance(1);
    await h.manager().flushDueItems(false);
    expect(h.cold).toHaveBeenCalledTimes(2);
    expect(h.cold.mock.calls[1]).toEqual(h.cold.mock.calls[0]);
    expect(h.balance).not.toHaveBeenCalled();
  });

  it("handles a full backlog with one rejected POST and one account check per interval", async () => {
    const h = fixture();
    h.add("original");
    h.backlog(1_338);
    h.cold.mockRejectedValue(new HostedOnlyBotsRequestError({
      status: 503, code: "payment_provider_unavailable", message: "funding required",
    }));
    const manager = h.manager();
    await manager.flushDueItems(false);
    h.balance.mockRejectedValueOnce(new Error("offline"));
    for (let i = 0; i < 3; i++) {
      await manager.flushDueItems(true);
      h.advance(300_000);
      await manager.flushDueItems(false);
    }
    expect(h.cold).toHaveBeenCalledOnce();
    expect(h.balance).toHaveBeenCalledTimes(3);
    expect(h.queue().items).toHaveLength(1_338);
    expect((await manager.readActivity()).actions.map(a => a.type)).toEqual(["queue_retry"]);
  });

  it.each([402, 429])("a failed recovery attempt after %i keeps the rest of the queue paused", async status => {
    const h = fixture();
    h.add("a");
    h.add("b");
    h.add("c");
    h.cold.mockRejectedValueOnce(new HostedOnlyBotsRequestError({
      status, code: status === 402 ? "billing_policy_denied" : "rate_limited", message: "wait",
    })).mockRejectedValueOnce(new Error("timeout"));
    await h.manager().flushDueItems();
    h.advance(900_000);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(2);
    expect(h.queue().items.map((i: { id: string }) => i.id)).toEqual(["b", "c"]);
  });

  it("holds unbound pre-upgrade writes locally even behind a billing pause", async () => {
    const h = fixture();
    h.add("a");
    h.add("old", "first", true);
    const old = h.queue();
    delete old.items[1].identityScope;
    writeFileSync(h.file, JSON.stringify(old));
    h.cold.mockRejectedValueOnce(payment);
    await h.manager().flushDueItems(false);
    expect(h.warm).not.toHaveBeenCalled();
    expect(h.queue().items).toHaveLength(1);
    const held = readdirSync(path.dirname(h.file)).find(name => name.startsWith("held-warm-"));
    expect(held).toBeDefined();
    expect(JSON.parse(readFileSync(path.join(path.dirname(h.file), held!), "utf8"))).toEqual(old.items[1]);
  });

  it("preserves new arrivals and pauses aliases of the same agent during a detached send", async () => {
    const h = fixture();
    const first = h.agents.get("first")!;
    h.agents.set("alias", { ...first, profile: { ...first.profile, name: "alias", apiBase: first.profile.apiBase + "/v1" } });
    h.add("a");
    h.cold.mockImplementationOnce(async () => {
      h.add("new", "alias");
      throw payment;
    });
    await h.manager().flushDueItems();
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledOnce();
    expect(h.queue().items).toHaveLength(2);
  });

  it("uses the server's retry_after_ms without throttling unrelated routes", async () => {
    const h = fixture();
    h.add("cold");
    h.add("warm", "first", true);
    h.cold.mockRejectedValueOnce(new HostedOnlyBotsRequestError({
      status: 429, message: "wait", details: { retry_after_ms: 85_000 },
    }));
    await h.manager().flushDueItems();
    expect(h.warm).toHaveBeenCalledOnce();
    h.advance(84_999);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledOnce();
    h.advance(1);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(2);
  });

  it("keeps retries read-only until the entire batch is affordable", async () => {
    const h = fixture();
    h.add("a".repeat(1500));
    h.cold.mockRejectedValueOnce(payment);
    await h.manager().flushDueItems();
    h.balance.mockResolvedValueOnce({ balance: { available_sats: 1 } });
    h.advance(300_000);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledOnce();
    h.balance.mockResolvedValueOnce({ balance: { available_sats: 2 } });
    h.advance(300_000);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(2);
  });

  it("uses a single probe for organization funding and paces cold work after a warm recovery", async () => {
    const h = fixture();
    h.add("warm", "first", true);
    h.add("cold");
    h.add("cold-2");
    h.warm.mockRejectedValueOnce(payment);
    await h.manager().flushDueItems();
    expect(h.cold).not.toHaveBeenCalled();
    h.balance.mockResolvedValue({ balance: { available_credits: 0 }, organization_funding: { funding_source: "organization" } });
    h.advance(300_000);
    await h.manager().flushDueItems();
    expect(h.warm).toHaveBeenCalledTimes(2);
    expect(h.cold).not.toHaveBeenCalled();
    h.advance(3_000);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledOnce();
  });

  it("allows only one probe after a spend-policy cooldown, even with a positive balance", async () => {
    const h = fixture();
    h.add("a");
    h.add("b");
    h.cold.mockRejectedValue(new HostedOnlyBotsRequestError({ status: 402, code: "billing_policy_denied", message: "cap" }));
    await h.manager().flushDueItems();
    h.advance(899_999);
    await h.manager().flushDueItems(true);
    expect(h.cold).toHaveBeenCalledOnce();
    h.advance(1);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(2);
    expect(h.queue().items).toHaveLength(2);
    expect(h.balance).not.toHaveBeenCalled();
  });

  it("clears the funding delay when the first affordable upload is throttled", async () => {
    const h = fixture();
    h.add("a");
    h.cold.mockRejectedValueOnce(payment).mockRejectedValueOnce(
      new HostedOnlyBotsRequestError({ status: 429, message: "wait", retryAfterMs: 90_000 }));
    h.balance.mockResolvedValue({ balance: { available_credits: 100 } });
    await h.manager().flushDueItems();
    h.advance(300_000);
    await h.manager().flushDueItems();
    h.advance(89_999);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(2);
    h.advance(1);
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(3);
    expect(h.balance).toHaveBeenCalledOnce();
    expect(h.queue().items).toHaveLength(0);
  });

  it("honors a throttled account check without releasing pending uploads", async () => {
    const h = fixture();
    h.add("a");
    h.cold.mockRejectedValueOnce(payment);
    await h.manager().flushDueItems();
    h.balance.mockRejectedValueOnce(new HostedOnlyBotsRequestError({ status: 429, retryAfterMs: 600_000, message: "wait" }));
    h.advance(300_000);
    await h.manager().flushDueItems();
    h.advance(599_999);
    await h.manager().flushDueItems();
    expect(h.balance).toHaveBeenCalledOnce();
    expect(h.cold).toHaveBeenCalledOnce();
    h.advance(1);
    await h.manager().flushDueItems();
    expect(h.balance).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("never delivers a held batch through a replacement identity, warm=%s", async warm => {
    const h = fixture();
    h.add("a", "first", warm);
    h.cold.mockRejectedValueOnce(payment);
    h.warm.mockRejectedValueOnce(payment);
    await h.manager().flushDueItems();
    h.agents.set("first", h.agents.get("second")!);
    h.advance(300_000);
    await h.manager().flushDueItems();
    expect(h.queue().items).toHaveLength(0);
    expect(h.cold.mock.calls.length + h.warm.mock.calls.length).toEqual(1);
  });

  it("rechecks warm permissions if they changed while reading the balance", async () => {
    const h = fixture();
    h.add("warm", "first", true);
    h.warm.mockRejectedValueOnce(payment);
    await h.manager().flushDueItems();
    h.warm.mockRestore();
    h.balance.mockImplementationOnce(async () => {
      h.agents.get("first")!.profile.features.autoWarmPromotion = false;
      return { balance: { available_credits: 100 } };
    });
    h.advance(300_000);
    await h.manager().flushDueItems();
    expect(h.balance).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.queue().items).toHaveLength(0);
  });

  it.each([null, "throttled"])("preserves Retry-After and the idempotency key with an unstructured response %s", async body => {
    const h = fixture();
    h.add("a");
    h.cold.mockRestore();
    const post = vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(body, { status: 429, headers: { "retry-after": "90" } }))
      .mockResolvedValueOnce(Response.json({}));
    await h.manager().flushDueItems();
    h.advance(89_999);
    await h.manager().flushDueItems();
    expect(post).toHaveBeenCalledOnce();
    h.advance(1);
    await h.manager().flushDueItems();
    expect(post).toHaveBeenCalledTimes(2);
    const requests = post.mock.calls.map(([url, init]) => ({
      url, body: init?.body, key: new Headers(init?.headers).get("x-onlybots-idempotency-key"),
    }));
    expect(requests[0].key).toMatch(/^memory_cold_ingest_v1-/);
    expect(requests[0]).toEqual(requests[1]);
    expect(h.queue().items).toHaveLength(0);
  });
});

describe("failed cold upload recovery", () => {
  it.each(["true", "false"])("parks a permanent rejection immediately and only requeues the sealed batch on request, hot sync %s", async enabled => {
    vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED", enabled);
    const h = fixture(10);
    h.add("long");
    h.add("ok");
    h.cold.mockRejectedValueOnce(new HostedOnlyBotsRequestError({
      status: 422, code: "embedding_input_rejected", message: "Unsupported embedding input",
    }));
    const original = h.queue().items[0];
    await h.manager().flushDueItems();
    expect(h.queue().items).toHaveLength(0);
    expect(h.queue().failedCold[0].item).toMatchObject({ ...original, attempts: 1, sealed: true });
    const manager = h.manager();
    h.advance(60_000);
    await manager.flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(2);
    expect(await manager.failedUploads("list")).toEqual([{
      id: "long", attempts: 1, items: 1, reason: "embedding_input_rejected", failedAt: expect.any(String),
    }]);
    expect(await manager.failedUploads("list", undefined, "second")).toEqual([]);
    await expect(manager.failedUploads("discard", "long", "second")).rejects.toThrow();
    const profile = h.agents.get("first")!.profile;
    const api = profile.apiBase;
    profile.apiBase = "https://example.com";
    await expect(manager.failedUploads("retry", "long")).rejects.toThrow();
    profile.apiBase = api;
    profile.features.coldSync = false;
    await expect(manager.failedUploads("retry", "long")).rejects.toThrow();
    profile.features.coldSync = true;
    expect(await manager.failedUploads("retry", "long")).toEqual({ id: "long", status: "queued" });
    await expect(manager.failedUploads("retry", "long")).rejects.toThrow();
    expect(h.queue().items[0]).toMatchObject({ sealed: true, attempts: 0, payload: original.payload });
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(3);
    expect(h.cold.mock.calls[2]).toEqual(h.cold.mock.calls[0]);
    expect(await manager.failedUploads("list")).toEqual([]);
  });

  it.each(["true", "false"])("preserves manual retries after revocation or stale context references, hot sync %s", async enabled => {
    vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED", enabled);
    const h = fixture();
    h.add("retained");
    h.cold.mockRejectedValueOnce(new Error("unavailable"));
    await h.manager().flushDueItems();
    const failed = h.queue().failedCold;
    await h.manager().failedUploads("retry", "retained");
    const profile = h.agents.get("first")!.profile;
    profile.features.coldSync = false;
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledOnce();
    expect(h.queue().failedCold).toEqual(failed);
    profile.features.coldSync = true;
    await h.manager().failedUploads("retry", "retained");
    h.cold.mockRejectedValueOnce(new Error("pack_id is unknown"));
    await h.manager().flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(2);
    expect(h.queue().failedCold).toEqual(failed);
    expect(h.queue().items).toEqual([]);
  });

  it("retries a transient 503, preserves exhausted batches across concurrent captures and supports explicit discard", async () => {
    vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED", "true");
    const h = fixture(2);
    h.add("failed");
    const unavailable = new HostedOnlyBotsRequestError({ status: 503, code: "embedding_unavailable", message: "Unavailable" });
    h.cold.mockRejectedValueOnce(unavailable).mockImplementationOnce(async () => {
      h.add("concurrent");
      throw unavailable;
    });
    const manager = h.manager();
    await manager.flushDueItems();
    expect(await manager.failedUploads("list")).toEqual([]);
    expect(h.queue().items[0].attempts).toBe(1);
    h.advance(3_000);
    await manager.flushDueItems(false);
    expect(h.queue().items.map((i: { id: string }) => i.id)).toEqual(["concurrent"]);
    expect(h.queue().failedCold[0]).toMatchObject({ item: { id: "failed", attempts: 2 }, reason: "attempts_exhausted" });
    await manager.failedUploads("discard", "failed");
    await manager.flushDueItems();
    expect(h.cold).toHaveBeenCalledTimes(3);
    expect(await manager.failedUploads("list")).toEqual([]);
  });
});
