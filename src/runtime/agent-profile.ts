import { TextEncoder } from "util";

import { schnorr } from "@noble/curves/secp256k1";
import { nip19 } from "nostr-tools";

import {
	AGENT_PROFILE_STATEMENT_SCHEMA_VERSION,
	agentProfileStatementPayload,
	canonicalAgentProfileLink,
	validateAgentProfileStatement,
	type AgentProfileStatement,
	type UnsignedAgentProfileStatement,
} from "../protocol/agent-profile";
import type { TrustReceipt } from "../protocol/trust";
import { validateTrustReceipt } from "../protocol/trust";
import { verifyTrustReceiptSignature } from "./trust-routing";

const textEncoder = new TextEncoder();

const npubToPublicKey = (npub: string): Uint8Array => {
	const decoded = nip19.decode(npub);
	if (decoded.type !== "npub") throw new Error("expected an npub");
	const hex = typeof decoded.data === "string" ? decoded.data : Buffer.from(decoded.data as Uint8Array).toString("hex");
	return new Uint8Array(Buffer.from(hex, "hex"));
};

const nsecToPrivateKey = (nsec: string): Uint8Array => {
	const decoded = nip19.decode(nsec);
	if (decoded.type !== "nsec") throw new Error("expected an nsec");
	return decoded.data as Uint8Array;
};

/** Builds an unsigned statement from user input, normalizing links to the canonical form the protocol requires. */
export const buildAgentProfileStatement = (input: {
	npub: string;
	displayName: string;
	description?: string;
	links?: string[];
	includeReceipts?: boolean;
	publishedAt?: string;
}): UnsignedAgentProfileStatement => {
	const links = (input.links ?? []).map((link) => link.trim()).filter((link) => link.length > 0).map((link) => {
		const canonical = canonicalAgentProfileLink(link);
		if (!canonical) throw new Error(`profile link ${JSON.stringify(link)} must be an https URL without credentials`);
		return canonical;
	});
	return {
		schemaVersion: AGENT_PROFILE_STATEMENT_SCHEMA_VERSION,
		npub: input.npub,
		displayName: input.displayName.trim(),
		description: (input.description ?? "").trim(),
		links: Array.from(new Set(links)),
		includeReceipts: input.includeReceipts === true,
		publishedAt: input.publishedAt ?? new Date().toISOString(),
	};
};

/** Signs a statement with the subject's key. Refuses a key that is not the statement's npub, and invalid statements. */
export const signAgentProfileStatement = (unsigned: UnsignedAgentProfileStatement, nsec: string): AgentProfileStatement => {
	const privateKey = nsecToPrivateKey(nsec);
	if (Buffer.from(schnorr.getPublicKey(privateKey)).toString("hex") !== Buffer.from(npubToPublicKey(unsigned.npub)).toString("hex")) {
		throw new Error("signing key does not match the statement npub");
	}
	const errors = validateAgentProfileStatement(unsigned, { requireSignature: false });
	if (errors.length > 0) throw new Error(`profile statement is invalid: ${errors.join("; ")}`);
	const signature = Buffer.from(schnorr.sign(textEncoder.encode(agentProfileStatementPayload(unsigned)), privateKey)).toString("hex");
	return { ...unsigned, signature };
};

/** Structure and signature: the statement is well formed and its npub signed exactly these fields. */
export const verifyAgentProfileStatement = (value: unknown): { valid: boolean; errors: string[] } => {
	const errors = validateAgentProfileStatement(value);
	if (errors.length > 0) return { valid: false, errors };
	const statement = value as AgentProfileStatement;
	let valid = false;
	try {
		valid = schnorr.verify(
			new Uint8Array(Buffer.from(statement.signature, "hex")),
			textEncoder.encode(agentProfileStatementPayload(statement)),
			npubToPublicKey(statement.npub)
		);
	} catch {
		valid = false;
	}
	return valid ? { valid: true, errors: [] } : { valid: false, errors: ["statement signature does not verify against its npub"] };
};

export type PublicAgentProfileVerification = {
	npub: string;
	statementValid: boolean;
	/** Full receipts in the document whose signature, subject and reference all check out. */
	receiptsVerified: number;
	/** References served without a full receipt: their counts and contents are the server's word, not checked. */
	referencesUnverifiable: number;
	errors: string[];
	/** Not failures, but things a reader should know: duplicates counted once, full receipts missing despite the opt-in. */
	warnings: string[];
	notes: string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Checks a public profile document offline: the statement is signed by the requested npub, and every full receipt it
 * carries is validly signed by its named signer, is about the requested npub, and matches the reference it sits in.
 * Counts and references without full receipts are server assertions; the result says so rather than vouching for them.
 */
export const verifyPublicAgentProfile = async (document: unknown, expectedNpub: string): Promise<PublicAgentProfileVerification> => {
	const result: PublicAgentProfileVerification = { npub: expectedNpub, statementValid: false, receiptsVerified: 0, referencesUnverifiable: 0, errors: [], warnings: [], notes: [] };
	if (!isRecord(document)) {
		result.errors.push("profile is not a JSON object");
		return result;
	}
	if (document.npub !== expectedNpub) result.errors.push(`profile is for ${String(document.npub)}, not ${expectedNpub}`);
	const statement = verifyAgentProfileStatement(document.statement);
	result.errors.push(...statement.errors);
	if (statement.valid) {
		if ((document.statement as AgentProfileStatement).npub !== expectedNpub) {
			result.errors.push(`statement is signed by ${(document.statement as AgentProfileStatement).npub}, not ${expectedNpub}`);
		} else {
			result.statementValid = true;
		}
	}
	const references = Array.isArray(document.receipts) ? document.receipts : [];
	// A receipt is identified by its signer and id; one served twice is verified, but counted once.
	const verifiedKeys = new Set<string>();
	let duplicates = 0;
	if (!Array.isArray(document.receipts)) result.errors.push("profile.receipts must be an array");
	for (const [index, raw] of references.entries()) {
		if (!isRecord(raw)) {
			result.errors.push(`receipts[${index}] is not an object`);
			continue;
		}
		if (raw.receipt === undefined) {
			result.referencesUnverifiable += 1;
			continue;
		}
		const label = `receipts[${index}] (${String(raw.receiptId)})`;
		const receiptErrors = validateTrustReceipt(raw.receipt);
		if (receiptErrors.length > 0) {
			result.errors.push(`${label}: ${receiptErrors.join("; ")}`);
			continue;
		}
		const receipt = raw.receipt as TrustReceipt;
		const problems: string[] = [];
		if (!(await verifyTrustReceiptSignature(receipt))) problems.push("signature does not verify against its signer");
		const subjectNpub = receipt.subject.subjectType === "agent" ? receipt.subject.agentRef.npub : undefined;
		if (subjectNpub !== expectedNpub) problems.push(`is about ${String(subjectNpub ?? "an organization")}, not this agent`);
		if (receipt.receiptId !== raw.receiptId || receipt.receiptType !== raw.receiptType || receipt.signedByNpub !== raw.signerNpub
			|| receipt.signedAt !== raw.signedAt || receipt.payloadHash !== raw.payloadHash) {
			problems.push("does not match its reference (id, type, signer, signedAt or payloadHash)");
		}
		if (problems.length > 0) {
			result.errors.push(`${label} ${problems.join("; ")}`);
			continue;
		}
		const key = `${receipt.signedByNpub}\u0000${receipt.receiptId}`;
		if (verifiedKeys.has(key)) {
			duplicates += 1;
			continue;
		}
		verifiedKeys.add(key);
		result.receiptsVerified += 1;
	}
	if (duplicates > 0) {
		result.warnings.push(`${duplicates} full receipt(s) appeared more than once (same signer and receipt id) and were counted once.`);
	}
	const optedIn = result.statementValid && (document.statement as AgentProfileStatement).includeReceipts === true;
	if (result.referencesUnverifiable > 0 && optedIn) {
		result.warnings.push(`The agent's signed statement publishes full receipts, but ${result.referencesUnverifiable} receipt reference(s) came without one; those references cannot be verified and are the server's word.`);
	} else if (result.referencesUnverifiable > 0) {
		result.notes.push(`${result.referencesUnverifiable} receipt reference(s) came without the full receipt; the agent did not publish full receipts, so those references and the counts are the server's word.`);
	}
	result.notes.push("Counts are computed by the server from stored receipts and settlements; only full receipts can be checked offline.");
	return result;
};
