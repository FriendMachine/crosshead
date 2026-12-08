import { describe, expect, it } from "vitest";

import { buildDealTerms, buildNextDealEvent, deliveryNotes, newLocalAgentDeal, type LocalAgentDealRecord } from "../../src/runtime/agent-deals";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { needsDeliveryRegistration, needsHoldRefresh } from "../../src/runtime/cli/deal";

const agent = (name: string) => {
	const secret = generateSecretKey();
	const npub = nip19.npubEncode(getPublicKey(secret));
	return { nsec: nip19.nsecEncode(secret), ref: { agentId: `agent_${name}`, npub, lineageRoot: `agent_${name}` } };
};

/** A delivered deal as the provider's client holds it. */
const deliveredDeal = async () => {
	const requester = agent("requester");
	const provider = agent("provider");
	const record = newLocalAgentDeal("ctx_deal_0123456789abcdef0123", "default", provider.ref.npub);
	let state: any = null;
	const push = async (who: ReturnType<typeof agent>, input: Record<string, unknown>) => {
		const built = await buildNextDealEvent({ record, agentRef: who.ref, nsec: who.nsec, ...(input as any) });
		record.events.push(built.signed);
		state = built.state;
	};
	const terms = buildDealTerms({ priceCredits: 100, requiredCapabilityIds: [], turnaroundHours: 1 });
	await push(requester, { eventType: "offer", summary: "work", terms, genesis: { parties: { requesterNpub: requester.ref.npub, providerNpub: provider.ref.npub }, offerRef: null, workSummary: "work" } });
	await push(provider, { eventType: "conditional_acceptance", summary: "ok", terms, conditionRefs: [] });
	await push(provider, { eventType: "note", summary: "done", notes: deliveryNotes([]) });
	return { record: record as LocalAgentDealRecord, state, push, requester };
};

describe("provider delivery registration retry", () => {
	it("retries until the server's hold records the delivery, even if the requester changes the chain's status", async () => {
		const { record, state, push, requester } = await deliveredDeal();
		const deliveredAt = Date.parse(record.events.at(-1)!.event.createdAt);
		expect(needsDeliveryRegistration(record, state, deliveredAt + 1_000)).toBe(true);
		// The requester appends a rejection: the chain is no longer "accepted", but nothing was recorded yet.
		await push(requester, { eventType: "rejection", summary: "no", reason: "changed my mind" });
		expect(needsDeliveryRegistration(record, state, deliveredAt + 1_000)).toBe(true);
		// An older client marked it registered with no hold: still retried.
		record.deliveryRegistered = true;
		expect(needsDeliveryRegistration(record, state, deliveredAt + 1_000)).toBe(true);
		record.hold = { status: "held", delivered_at: new Date(deliveredAt).toISOString() };
		expect(needsDeliveryRegistration(record, state, deliveredAt + 1_000)).toBe(false);
	});

	it("stops once the server stored this delivery for funding, but not for another delivery", async () => {
		const { record, state } = await deliveredDeal();
		const deliveredAt = Date.parse(record.events.at(-1)!.event.createdAt);
		const recordedAt = new Date(deliveredAt).toISOString();
		expect(needsDeliveryRegistration({ ...record, earlyDelivery: { deliveryEventHash: state.delivery.eventHash, recordedAt } }, state, deliveredAt)).toBe(false);
		expect(needsDeliveryRegistration({ ...record, earlyDelivery: { deliveryEventHash: "sha256:other", recordedAt } }, state, deliveredAt)).toBe(true);
		// Instead it reads the hold until funding shows the delivery, for at most 30 days.
		const stored = { ...record, earlyDelivery: { deliveryEventHash: state.delivery.eventHash, recordedAt } };
		expect(needsHoldRefresh(stored, state, deliveredAt)).toBe(true);
		expect(needsHoldRefresh({ ...stored, hold: { status: "held", delivered_at: recordedAt } }, state, deliveredAt)).toBe(false);
		expect(needsHoldRefresh(stored, state, deliveredAt + 31 * 24 * 3_600_000)).toBe(false);
		expect(needsHoldRefresh(record, state, deliveredAt)).toBe(false);
	});

	it("stops once the hold is paid out or refunded, the settlement is known, or after 30 days", async () => {
		const { record, state } = await deliveredDeal();
		const deliveredAt = Date.parse(record.events.at(-1)!.event.createdAt);
		expect(needsDeliveryRegistration({ ...record, hold: { status: "refunded" } }, state, deliveredAt)).toBe(false);
		expect(needsDeliveryRegistration({ ...record, settlement: { settlementId: "s" } }, state, deliveredAt)).toBe(false);
		expect(needsDeliveryRegistration(record, state, deliveredAt + 31 * 24 * 3_600_000)).toBe(false);
	});
});
