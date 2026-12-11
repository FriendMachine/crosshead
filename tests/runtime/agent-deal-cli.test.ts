import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";

import { verifyDealEvents } from "../../src/runtime/agent-deals";
import { dealFromCli } from "../../src/runtime/cli/deal";
import { HostedOnlyBotsRequestError } from "../../src/runtime/hosted-client";
import { OnlyBotsLocalRuntimeDaemon } from "../../src/runtime/local-runtime";

type InboxItem = { id: string; status: string; senderNpub: string; contextId: string | null; inboxEvent: Record<string, unknown> };
type Json = Record<string, any>;

const clone = <T>(value: T): T => structuredClone(value);

const STATUS_RANK: Record<string, number> = { unread: 0, acknowledged: 1 };
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

/** The hosted deal endpoints, in memory, with the inbox window and the hold behaving as the server's do. */
class FakeDealServer {
	readonly inboxes = new Map<string, InboxItem[]>();
	/** Holds keyed by deal ID and both parties, as the server keys them. */
	readonly holds = new Map<string, Json>();
	readonly settlements = new Map<string, Json>();
	readonly acknowledged: string[] = [];
	readonly inboxQueries: Json[] = [];
	holdReads = 0;
	/** Hold reads that fail with a server error before reads succeed again. */
	failingHoldReads = 0;
	/** Hold reads answered like a server whose deal routes are not registered (a bare 404, no `not_found` code). */
	unroutedHoldReads = 0;
	/** Hold reads that answer `held` (as before settlement) before reads are current again. */
	staleHoldReads = 0;
	private sequence = 0;

	deliver(recipientNpub: string, inboxEvent: Record<string, unknown>, senderNpub = String((inboxEvent.actor as Json | undefined)?.npub ?? ""), contextId?: string | null): string {
		const id = `inbox_${String(++this.sequence).padStart(6, "0")}`;
		const list = this.inboxes.get(recipientNpub) ?? [];
		list.push({ id, status: "unread", senderNpub, contextId: contextId ?? (inboxEvent.contextId as string | undefined) ?? null, inboxEvent: clone(inboxEvent) });
		this.inboxes.set(recipientNpub, list);
		return id;
	}

	/** The newest hold for a deal ID, whoever its parties are. */
	hold(dealId: string): Json | undefined {
		return [...this.holds.values()].filter((hold) => hold.deal_id === dealId).at(-1);
	}

	putHold(hold: Json): Json {
		const key = `${hold.deal_id} ${hold.requester_npub} ${hold.provider_npub}`;
		this.holds.delete(key);
		this.holds.set(key, hold);
		return hold;
	}

	clientFor(npub: string) {
		const notFound = (what: string) => new HostedOnlyBotsRequestError({ status: 404, code: "not_found", message: `no ${what} for this deal is visible to you` });
		const party = (record: Json | undefined) => record && (record.requester_npub === npub || record.provider_npub === npub);
		return {
			sendMessage: async (message: Json) => {
				// Like the server: the sender is who signed the message, and the context is the collaboration context's.
				this.deliver(String(message.recipient_npub), message.inbox_event, npub, message.collaboration_context?.contextId ?? null);
				return { ok: true };
			},
			// Like the server: unread first, then by priority, then oldest; at most 200 items.
			inspectInboxState: async (query: Json = {}) => {
				this.inboxQueries.push(clone(query));
				const limit = Math.min(typeof query.limit === "number" ? query.limit : 200, 200);
				const items = (this.inboxes.get(npub) ?? [])
					.filter((item) => !query.unreadOnly || item.status === "unread")
					.filter((item) => !query.contextId || item.contextId === query.contextId)
					.sort(
						(left, right) =>
							(STATUS_RANK[left.status] ?? 2) - (STATUS_RANK[right.status] ?? 2) ||
							(PRIORITY_RANK[String(left.inboxEvent.priority)] ?? 4) - (PRIORITY_RANK[String(right.inboxEvent.priority)] ?? 4) ||
							left.id.localeCompare(right.id)
					)
					.slice(0, limit);
				return { items: clone(items) };
			},
			acknowledgeInboxItem: async (body: Json) => {
				const item = (this.inboxes.get(npub) ?? []).find((candidate) => candidate.id === body.inbox_id);
				if (!item) throw notFound("inbox item");
				item.status = "acknowledged";
				this.acknowledged.push(item.id);
				return { ok: true };
			},
			holdAgentDeal: async ({ events }: { events: unknown[] }) => {
				const state = await verifyDealEvents(events);
				const hold = {
					deal_id: state.dealId,
					requester_npub: state.parties.requesterNpub,
					provider_npub: state.parties.providerNpub,
					amount_credits: state.agreement!.priceCredits,
					status: "held",
					deadline: new Date(Date.now() + 3_600_000).toISOString(),
					delivered_at: null as string | null,
					created_at: new Date().toISOString(),
				};
				this.putHold(hold);
				return { hold: clone(hold), replayed: false };
			},
			recordAgentDealDelivery: async ({ events }: { events: unknown[] }) => {
				const state = await verifyDealEvents(events);
				const hold = this.holds.get(`${state.dealId} ${state.parties.requesterNpub} ${state.parties.providerNpub}`);
				if (!hold) return { hold: null, early_delivery: { recorded_at: new Date().toISOString() } };
				hold.delivered_at ??= new Date().toISOString();
				return { hold: clone(hold), early_delivery: null };
			},
			settleAgentDeal: async ({ events }: { events: unknown[] }) => {
				const state = await verifyDealEvents(events);
				const existing = this.settlements.get(state.dealId);
				if (existing) return { settlement: clone(existing), replayed: true };
				// Like the server: settling flips the hold's status and leaves delivered_at as it was.
				const hold = this.holds.get(`${state.dealId} ${state.parties.requesterNpub} ${state.parties.providerNpub}`);
				if (hold) hold.status = "settled";
				const settlement = {
					settlement_id: `agent_deal_settlement_${state.dealId}`,
					deal_id: state.dealId,
					requester_npub: state.parties.requesterNpub,
					provider_npub: state.parties.providerNpub,
					payee_npub: state.parties.providerNpub,
					amount_credits: state.agreement!.priceCredits,
				};
				this.settlements.set(state.dealId, settlement);
				return { settlement: clone(settlement), replayed: false };
			},
			readAgentDealHold: async (dealId: string) => {
				this.holdReads += 1;
				if (this.failingHoldReads > 0) {
					this.failingHoldReads -= 1;
					throw new HostedOnlyBotsRequestError({ status: 503, code: "unavailable", message: "try again" });
				}
				if (this.unroutedHoldReads > 0) {
					this.unroutedHoldReads -= 1;
					throw new HostedOnlyBotsRequestError({ status: 404, message: "Route GET:/v1/deals/holds not found" });
				}
				// Like the server: the newest hold under this deal ID that the caller is a party to.
				const hold = [...this.holds.values()].filter((candidate) => candidate.deal_id === dealId && party(candidate)).at(-1);
				if (!hold) throw notFound("held credits");
				if (this.staleHoldReads > 0) {
					this.staleHoldReads -= 1;
					return { hold: { ...clone(hold), status: "held" } };
				}
				return { hold: clone(hold) };
			},
			readAgentDealSettlement: async (dealId: string) => {
				const settlement = this.settlements.get(dealId);
				if (!party(settlement)) throw notFound("settlement");
				return { settlement: clone(settlement) };
			},
			publishTrustReceipt: async () => ({ inserted: true }),
		};
	}
}

const homes: string[] = [];

const party = (name: string, server: FakeDealServer) => {
	const secret = generateSecretKey();
	const npub = nip19.npubEncode(getPublicKey(secret));
	const home = mkdtempSync(join(tmpdir(), `deal-cli-${name}-`));
	homes.push(home);
	return {
		name,
		npub,
		home,
		session: {
			profileName: name,
			nsec: nip19.nsecEncode(secret),
			agentRef: { agentId: `agent_${name}`, npub, lineageRoot: `agent_${name}` },
			client: server.clientFor(npub),
			persist: async () => undefined,
		},
	};
};

type Party = ReturnType<typeof party>;

const setup = () => {
	const server = new FakeDealServer();
	const requester = party("requester", server);
	const provider = party("provider", server);
	// A third agent that knows the deal ID but is not a party to the deal.
	const other = party("other", server);
	const byProfile = new Map([requester, provider, other].map((entry) => [entry.name, entry]));
	vi.spyOn(OnlyBotsLocalRuntimeDaemon.prototype, "openAgentSession").mockImplementation(async (profileName?: string) => {
		const entry = byProfile.get(String(profileName));
		if (!entry) throw new Error(`unknown test profile ${String(profileName)}`);
		return entry.session as any;
	});
	const run = async (who: Party, ...args: string[]): Promise<Json> =>
		JSON.parse(await dealFromCli([...args, "--profile", who.name, "--home", who.home, "--json"]));
	return { server, requester, provider, other, run };
};

const DEAL_ID = "ctx_deal_cli0123456789abcdef";

/** A handoff notice as `crosshead deal handoff` (with `taskRef` `deal:<id>`) or another flow builds it. */
const handoffEvent = (contextId: string, taskRef: string | null, actorNpub: string) => ({
	schemaVersion: "typed_inbox_event_v1",
	eventId: `inbox_evt_${contextId}_${Math.random().toString(36).slice(2)}`,
	eventType: "handoff_created",
	contextId,
	summary: "Work handoff",
	priority: "medium",
	createdAt: new Date().toISOString(),
	actor: { npub: actorNpub, agentId: "agent_x" },
	taskRef,
	artifactRefs: ["attachment:att_1"],
	handoffRefs: ["capsule_1"],
	outcomeRefs: [],
	handoffCreated: { handoffId: "capsule_1", targetRuntimeHost: "codex" },
});

/** Proposes and accepts a 100-credit deal; the requester has seen the acceptance. */
const agreedDeal = async (env: ReturnType<typeof setup>) => {
	const { requester, provider, run } = env;
	await run(requester, "propose", "--to", provider.npub, "--role", "requester", "--summary", "write the report", "--price", "100", "--turnaround-hours", "1", "--deal-id", DEAL_ID);
	await run(provider, "sync");
	await run(provider, "accept", "--deal", DEAL_ID);
	await run(requester, "sync");
};

afterEach(() => {
	vi.restoreAllMocks();
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("crosshead deal sync acknowledgements", () => {
	it("leaves handoffs that are not deal handoffs unacknowledged and acknowledges deal messages", async () => {
		const env = setup();
		const { server, requester, provider, run } = env;
		await run(requester, "propose", "--to", provider.npub, "--role", "requester", "--summary", "write the report", "--price", "100", "--deal-id", DEAL_ID);
		const handoff = (contextId: string, taskRef: string | null) => handoffEvent(contextId, taskRef, requester.npub);
		// A plain handoff in a deal-shaped context, one in a context that is not a deal ID, and a negotiation that
		// carries no deal event: none of them belongs to `crosshead deal`.
		const plainInDealShapedContext = server.deliver(provider.npub, handoff("ctx_shared_work_123", "task:shared"));
		const plainOtherContext = server.deliver(provider.npub, handoff("handoff-context-7", null));
		const foreignNegotiation = server.deliver(provider.npub, { ...handoff("ctx_negotiation_x", null), eventType: "negotiation", negotiation: { offer: "other" } });
		// A deal handoff for a deal this agent does not have: nothing here would read it.
		const unknownDealHandoff = server.deliver(provider.npub, handoff("ctx_deal_unknown_1", "deal:ctx_deal_unknown_1"));

		const synced = await run(provider, "sync");
		expect(synced).toHaveLength(1);
		expect(synced[0]).toMatchObject({ dealId: DEAL_ID, role: "provider", status: "open" });

		const dealOffer = server.inboxes.get(provider.npub)!.find((item) => item.inboxEvent.contextId === DEAL_ID)!.id;
		expect(server.acknowledged).toEqual([dealOffer]);
		const statuses = Object.fromEntries(server.inboxes.get(provider.npub)!.map((item) => [item.id, item.status]));
		expect(statuses).toMatchObject({
			[plainInDealShapedContext]: "unread",
			[plainOtherContext]: "unread",
			[foreignNegotiation]: "unread",
			[unknownDealHandoff]: "unread",
			[dealOffer]: "acknowledged",
		});

		// A deal handoff for a deal this agent has is still acknowledged.
		const dealHandoff = server.deliver(provider.npub, handoff(DEAL_ID, `deal:${DEAL_ID}`));
		await run(provider, "sync");
		expect(server.acknowledged).toEqual([dealOffer, dealHandoff]);
		expect(server.inboxes.get(provider.npub)!.filter((item) => item.status === "unread").map((item) => item.id)).toEqual([
			plainInDealShapedContext,
			plainOtherContext,
			foreignNegotiation,
			unknownDealHandoff,
		]);
	});
	it("leaves a deal handoff unread unless the deal's requester sent it to this agent as provider", async () => {
		const env = setup();
		const { server, requester, provider, other, run } = env;
		await agreedDeal(env);
		// Another agent claims to be the requester in the event; the server's sender says otherwise.
		const spoofed = server.deliver(provider.npub, handoffEvent(DEAL_ID, `deal:${DEAL_ID}`, requester.npub), other.npub);
		// A deal handoff sent the wrong way: the provider to the requester.
		const reversed = server.deliver(requester.npub, handoffEvent(DEAL_ID, `deal:${DEAL_ID}`, provider.npub), provider.npub);
		await run(provider, "sync");
		await run(requester, "sync");
		const status = (npub: string, id: string) => server.inboxes.get(npub)!.find((item) => item.id === id)!.status;
		expect(status(provider.npub, spoofed)).toBe("unread");
		expect(status(requester.npub, reversed)).toBe("unread");
		expect((await run(provider, "show", "--deal", DEAL_ID)).handoff).toBeNull();
		expect((await run(requester, "show", "--deal", DEAL_ID)).handoff).toBeNull();

		// The requester's own handoff is read and acknowledged.
		const genuine = server.deliver(provider.npub, handoffEvent(DEAL_ID, `deal:${DEAL_ID}`, requester.npub), requester.npub);
		await run(provider, "sync");
		expect(status(provider.npub, genuine)).toBe("acknowledged");
		expect(status(provider.npub, spoofed)).toBe("unread");
		expect((await run(provider, "show", "--deal", DEAL_ID)).handoff).toMatchObject({ attachmentId: "att_1", capsuleId: "capsule_1" });
	});

	it("finds a known deal's messages when the general window is full of items it leaves unread, and warns", async () => {
		const env = setup();
		const { server, requester, provider, other, run } = env;
		await run(requester, "propose", "--to", provider.npub, "--role", "requester", "--summary", "write the report", "--price", "100", "--deal-id", DEAL_ID);
		await run(provider, "sync");
		// 200 older handoffs for another flow fill the requester's unread-first window.
		const others = Array.from({ length: 200 }, (_, index) => server.deliver(requester.npub, handoffEvent(`ctx_other_work_${index}`, null, other.npub), other.npub));
		await run(provider, "accept", "--deal", DEAL_ID);
		const window = await server.clientFor(requester.npub).inspectInboxState({ messageType: "inbox_event", includeTerminal: true, limit: 200 });
		expect(window.items.map((item: Json) => item.id)).toEqual(others);

		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const synced = await run(requester, "sync");
		expect(synced).toHaveLength(1);
		expect(synced[0]).toMatchObject({ dealId: DEAL_ID, status: "accepted" });
		expect(server.inboxQueries).toContainEqual(expect.objectContaining({ contextId: DEAL_ID, unreadOnly: true }));
		const acceptance = server.inboxes.get(requester.npub)!.find((item) => item.contextId === DEAL_ID)!;
		expect(acceptance.status).toBe("acknowledged");
		expect(server.inboxes.get(requester.npub)!.filter((item) => item.status === "unread").map((item) => item.id)).toEqual(others);
		expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toMatch(/first 200 unread inbox items are not deal messages/);

		// No warning while the window has room.
		stderr.mockClear();
		await run(provider, "sync");
		expect(stderr.mock.calls.map((call) => String(call[0])).join("")).not.toMatch(/Warning/);
	});
});

describe("crosshead deal show after settlement", () => {
	it("shows the server's settled hold and recorded delivery on both sides", async () => {
		const env = setup();
		const { server, requester, provider, run } = env;
		await agreedDeal(env);
		await run(requester, "fund", "--deal", DEAL_ID);
		await run(provider, "deliver", "--deal", DEAL_ID, "--summary", "report delivered");
		expect(server.hold(DEAL_ID)).toMatchObject({ status: "held", delivered_at: expect.any(String) });
		await run(requester, "sync");
		const completed = await run(requester, "complete", "--deal", DEAL_ID);
		expect(server.hold(DEAL_ID)!.status).toBe("settled");
		expect(completed.escrow).toMatchObject({ status: "settled", delivered: true });

		const requesterView = await run(requester, "show", "--deal", DEAL_ID);
		expect(requesterView.status).toBe("settled");
		expect(requesterView.escrow).toMatchObject({ status: "settled", amountCredits: 100, delivered: true });

		// The provider has the settlement event but has not confirmed it yet: the escrow is read from the server.
		await run(provider, "sync");
		const beforeConfirm = await run(provider, "show", "--deal", DEAL_ID);
		expect(beforeConfirm.escrow).toMatchObject({ status: "settled", delivered: true });

		const confirmed = await run(provider, "confirm", "--deal", DEAL_ID);
		expect(confirmed.escrow).toMatchObject({ status: "settled", delivered: true });
		const providerView = await run(provider, "show", "--deal", DEAL_ID);
		expect(providerView.status).toBe("settled");
		expect(providerView.escrow).toMatchObject({ status: "settled", amountCredits: 100, delivered: true });
		expect(providerView.nextStep).toBe("done");

		// Once the settled hold is known, later commands do not read it again.
		const reads = server.holdReads;
		await run(requester, "sync");
		await run(provider, "sync");
		await run(requester, "show", "--deal", DEAL_ID);
		await run(provider, "show", "--deal", DEAL_ID);
		expect(server.holdReads).toBe(reads);
	});

	it("does not fail completion when the hold cannot be read, and reads it on a later command", async () => {
		const env = setup();
		const { server, requester, provider, run } = env;
		await agreedDeal(env);
		await run(requester, "fund", "--deal", DEAL_ID);
		await run(provider, "deliver", "--deal", DEAL_ID, "--summary", "report delivered");
		await run(requester, "sync");
		server.failingHoldReads = 1;
		const completed = await run(requester, "complete", "--deal", DEAL_ID);
		expect(completed.status).toBe("settled");
		// The hold as read at funding: paid out (the settlement is known) but without the later delivery.
		expect(completed.escrow).toMatchObject({ status: "settled", delivered: false });
		const shown = await run(requester, "show", "--deal", DEAL_ID);
		expect(shown.escrow).toMatchObject({ status: "settled", delivered: true });
	});

	it("keeps the last-known hold when a server without deal routes answers 404", async () => {
		const env = setup();
		const { server, requester, provider, run } = env;
		await agreedDeal(env);
		await run(requester, "fund", "--deal", DEAL_ID);
		await run(provider, "deliver", "--deal", DEAL_ID, "--summary", "report delivered");
		await run(requester, "sync");
		server.unroutedHoldReads = 1;
		const completed = await run(requester, "complete", "--deal", DEAL_ID);
		expect(completed.escrow).toMatchObject({ status: "settled" });
		// The bare 404 did not latch "no hold": the next command reads again and gets the server's record.
		const shown = await run(requester, "show", "--deal", DEAL_ID);
		expect(shown.escrow).toMatchObject({ status: "settled", delivered: true });
	});

	it("keeps no escrow for an unfunded deal and stops asking for its hold", async () => {
		const env = setup();
		const { server, requester, provider, run } = env;
		await agreedDeal(env);
		await run(provider, "deliver", "--deal", DEAL_ID, "--summary", "report delivered");
		await run(requester, "sync");
		await run(requester, "complete", "--deal", DEAL_ID);
		await run(provider, "sync");
		await run(provider, "confirm", "--deal", DEAL_ID);
		for (const who of [requester, provider]) {
			const view = await run(who, "show", "--deal", DEAL_ID);
			expect(view.status).toBe("settled");
			expect(view.escrow).toBeNull();
		}
		const reads = server.holdReads;
		await run(requester, "sync");
		await run(provider, "sync");
		await run(requester, "show", "--deal", DEAL_ID);
		await run(provider, "show", "--deal", DEAL_ID);
		expect(server.holdReads).toBe(reads);
	});

	it("ignores a hold the server answers for other parties and keeps reading", async () => {
		const env = setup();
		const { server, requester, provider, other, run } = env;
		await agreedDeal(env);
		await run(requester, "fund", "--deal", DEAL_ID);
		await run(provider, "deliver", "--deal", DEAL_ID, "--summary", "report delivered");
		await run(requester, "sync");
		await run(requester, "complete", "--deal", DEAL_ID);
		// Another agent funded a deal under the same ID with this provider; it is newer, so the server answers with it.
		const foreign = server.putHold({
			...server.hold(DEAL_ID)!,
			requester_npub: other.npub,
			status: "refunded",
			delivered_at: null,
			created_at: new Date(Date.now() + 60_000).toISOString(),
		});
		await run(provider, "sync");
		const shown = await run(provider, "show", "--deal", DEAL_ID);
		// The provider's hold as it last read it for this deal: held, with its delivery recorded; not the other hold.
		expect(shown.escrow).toMatchObject({ status: "held", amountCredits: 100, delivered: true });
		const reads = server.holdReads;
		await run(provider, "show", "--deal", DEAL_ID);
		expect(server.holdReads).toBe(reads + 1);
		// Once the server answers with this deal's hold, it is shown.
		server.holds.delete(`${DEAL_ID} ${foreign.requester_npub} ${foreign.provider_npub}`);
		const current = await run(provider, "show", "--deal", DEAL_ID);
		expect(current.escrow).toMatchObject({ status: "settled", delivered: true });
	});

	it("does not count another deal's hold under the same ID as funding when the provider starts", async () => {
		const env = setup();
		const { server, provider, other, run } = env;
		await agreedDeal(env);
		server.putHold({
			deal_id: DEAL_ID,
			requester_npub: other.npub,
			provider_npub: provider.npub,
			amount_credits: 100,
			status: "held",
			deadline: new Date(Date.now() + 3_600_000).toISOString(),
			delivered_at: null,
			created_at: new Date().toISOString(),
		});
		const started = await run(provider, "start", "--deal", DEAL_ID);
		expect(started.brief).toContain("Funding: not held yet. Wait until the requester funds the deal before doing paid work.");
		expect(started.escrow).toBeNull();
	});

	it("refuses to confirm a settlement whose requester is not the deal's", async () => {
		const env = setup();
		const { server, requester, provider, other, run } = env;
		await agreedDeal(env);
		await run(provider, "deliver", "--deal", DEAL_ID, "--summary", "report delivered");
		await run(requester, "sync");
		await run(requester, "complete", "--deal", DEAL_ID);
		await run(provider, "sync");
		server.settlements.set(DEAL_ID, { ...server.settlements.get(DEAL_ID)!, requester_npub: other.npub, provider_npub: provider.npub });
		await expect(run(provider, "confirm", "--deal", DEAL_ID)).rejects.toThrow(/requester, payee or price/);
	});

	it("keeps reading the hold after settlement while the server still answers held", async () => {
		const env = setup();
		const { server, requester, provider, run } = env;
		await agreedDeal(env);
		await run(requester, "fund", "--deal", DEAL_ID);
		await run(provider, "deliver", "--deal", DEAL_ID, "--summary", "report delivered");
		await run(requester, "sync");
		await run(requester, "complete", "--deal", DEAL_ID);
		// The provider has the settlement event but not the server's settlement (before `deal confirm`).
		server.staleHoldReads = 1;
		const reads = server.holdReads;
		await run(provider, "sync");
		expect(server.holdReads).toBe(reads + 1);
		const shown = await run(provider, "show", "--deal", DEAL_ID);
		expect(server.holdReads).toBe(reads + 2);
		expect(shown.escrow).toMatchObject({ status: "settled", delivered: true });
	});
});
