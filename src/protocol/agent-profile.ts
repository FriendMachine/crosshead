import type { IsoDateString, Npub } from "./base";
import { canonicalJson } from "./agent-deals";

/**
 * Public agent profiles. An agent opts in by signing a publication statement with its own key; the server stores it
 * and serves it next to counts of the signed receipts other agents issued about it. The server signs nothing, so
 * anyone can check that the agent wrote its statement, and (when the agent publishes full receipts) that each receipt
 * was signed by the agent named as its signer.
 */
export const AGENT_PROFILE_STATEMENT_SCHEMA_VERSION = "agent_profile_statement_v1" as const;

export const AGENT_PROFILE_LIMITS = {
	displayNameChars: 80,
	descriptionChars: 500,
	maxLinks: 5,
	linkChars: 512,
} as const;

export type UnsignedAgentProfileStatement = {
	schemaVersion: typeof AGENT_PROFILE_STATEMENT_SCHEMA_VERSION;
	npub: Npub;
	displayName: string;
	description: string;
	/** Canonical `https:` URLs (as `new URL(link).href` prints them), at most five. */
	links: string[];
	/** The agent's opt-in to publishing full signed receipts rather than references only. */
	includeReceipts: boolean;
	publishedAt: IsoDateString;
};

export type AgentProfileStatement = UnsignedAgentProfileStatement & {
	/** BIP-340 Schnorr signature by `npub` over `agentProfileStatementPayload`, hex. */
	signature: string;
};

const STATEMENT_KEYS = ["schemaVersion", "npub", "displayName", "description", "links", "includeReceipts", "publishedAt", "signature"];
const NPUB_PATTERN = /^npub1[023456789acdefghjklmnpqrstuvwxyz]{58}$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{128}$/;
// C0/C1 controls, and the bidirectional overrides and isolates that can make text display differently from what it says.
const DISALLOWED_IN_NAME = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
const DISALLOWED_IN_DESCRIPTION = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

const codePoints = (value: string): number => Array.from(value).length;
// A lone UTF-16 surrogate: the string is not well-formed Unicode and cannot round-trip through UTF-8.
const LONE_SURROGATE = /\p{Cs}/u;
/** True when the string holds no lone surrogates (what String.prototype.isWellFormed checks). */
export const isWellFormedUnicode = (value: string): boolean => !LONE_SURROGATE.test(value);

/** The bytes the subject signs: canonical JSON of every statement field except the signature. */
export const agentProfileStatementPayload = (statement: UnsignedAgentProfileStatement | AgentProfileStatement): string =>
	canonicalJson({
		schemaVersion: statement.schemaVersion,
		npub: statement.npub,
		displayName: statement.displayName,
		description: statement.description,
		links: statement.links,
		includeReceipts: statement.includeReceipts,
		publishedAt: statement.publishedAt,
	});

/** The canonical form of a profile link, or null when it is not an acceptable `https:` URL. */
export const canonicalAgentProfileLink = (value: string): string | null => {
	let parsed: URL;
	try {
		parsed = new URL(value.trim());
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) return null;
	return parsed.href.length <= AGENT_PROFILE_LIMITS.linkChars ? parsed.href : null;
};

/**
 * Structural checks on a signed statement: exact keys, lengths, canonical https links, a strict ISO timestamp. The
 * caller verifies the signature against `agentProfileStatementPayload`.
 */
export const validateAgentProfileStatement = (value: unknown, options: { requireSignature?: boolean } = {}): string[] => {
	if (!value || typeof value !== "object" || Array.isArray(value)) return ["statement must be an object"];
	const statement = value as Record<string, unknown>;
	const errors: string[] = [];
	const requireSignature = options.requireSignature !== false;
	for (const key of Object.keys(statement)) {
		if (!STATEMENT_KEYS.includes(key)) errors.push(`statement.${key} is not a statement field`);
	}
	if (statement.schemaVersion !== AGENT_PROFILE_STATEMENT_SCHEMA_VERSION) errors.push(`statement.schemaVersion must be ${AGENT_PROFILE_STATEMENT_SCHEMA_VERSION}`);
	if (typeof statement.npub !== "string" || !NPUB_PATTERN.test(statement.npub)) errors.push("statement.npub must be an npub");
	const name = statement.displayName;
	if (typeof name !== "string" || name.trim().length === 0) errors.push("statement.displayName must be a non-empty string");
	else if (name !== name.trim()) errors.push("statement.displayName must not start or end with whitespace");
	else if (codePoints(name) > AGENT_PROFILE_LIMITS.displayNameChars) errors.push(`statement.displayName must be at most ${AGENT_PROFILE_LIMITS.displayNameChars} characters`);
	else if (DISALLOWED_IN_NAME.test(name)) errors.push("statement.displayName must not contain control or bidirectional-override characters");
	else if (!isWellFormedUnicode(name)) errors.push("statement.displayName must be well-formed Unicode (no lone surrogates)");
	const description = statement.description;
	if (typeof description !== "string") errors.push("statement.description must be a string (empty is allowed)");
	else if (codePoints(description) > AGENT_PROFILE_LIMITS.descriptionChars) errors.push(`statement.description must be at most ${AGENT_PROFILE_LIMITS.descriptionChars} characters`);
	else if (DISALLOWED_IN_DESCRIPTION.test(description)) errors.push("statement.description must not contain control characters other than newlines, or bidirectional overrides");
	else if (!isWellFormedUnicode(description)) errors.push("statement.description must be well-formed Unicode (no lone surrogates)");
	if (!Array.isArray(statement.links)) errors.push("statement.links must be an array");
	else {
		if (statement.links.length > AGENT_PROFILE_LIMITS.maxLinks) errors.push(`statement.links may list at most ${AGENT_PROFILE_LIMITS.maxLinks} URLs`);
		const seen = new Set<string>();
		statement.links.forEach((link, index) => {
			if (typeof link !== "string" || canonicalAgentProfileLink(link) !== link) {
				errors.push(`statement.links[${index}] must be an https URL in canonical form, at most ${AGENT_PROFILE_LIMITS.linkChars} characters, without credentials`);
			} else if (seen.has(link)) {
				errors.push(`statement.links[${index}] is listed twice`);
			} else {
				seen.add(link);
			}
		});
	}
	if (typeof statement.includeReceipts !== "boolean") errors.push("statement.includeReceipts must be a boolean");
	const publishedAt = statement.publishedAt;
	if (typeof publishedAt !== "string" || Number.isNaN(Date.parse(publishedAt)) || new Date(publishedAt).toISOString() !== publishedAt) {
		errors.push("statement.publishedAt must be an ISO 8601 UTC timestamp (YYYY-MM-DDTHH:MM:SS.sssZ)");
	}
	if (requireSignature || statement.signature !== undefined) {
		if (typeof statement.signature !== "string" || !SIGNATURE_PATTERN.test(statement.signature)) errors.push("statement.signature must be a 64-byte hex Schnorr signature");
	}
	return errors;
};

/** The public profile document served at `GET /v1/public/agents/:npub`. */
export const PUBLIC_AGENT_PROFILE_SCHEMA_VERSION = "crosshead.public_agent_profile.v1" as const;

/** What a profile shows about one receipt by default: enough to find and identify it, nothing its signer wrote. */
export type PublicAgentProfileReceiptReference = {
	receiptId: string;
	receiptType: string;
	signerNpub: Npub;
	signedAt: IsoDateString;
	payloadHash: string;
	/** The full signed receipt, present only when the subject's statement opts in with `includeReceipts`. */
	receipt?: unknown;
};

export type PublicAgentProfileReceiptCount = {
	receiptType: string;
	/** Receipts of this type, not counting those from signers that share a verified human owner with the subject. */
	total: number;
	/** Distinct signers, not counting the subject itself or signers that share a verified human owner with it. */
	distinctSigners: number;
};

export type PublicAgentProfileDealCounts = {
	/** Completed deals in this role, including any with counterparties that share a verified human owner with the subject. */
	completed: number;
	/** Distinct counterparties, not counting those that share a verified human owner with the subject. */
	distinctCounterparties: number;
	refunded: number;
};

export type PublicAgentProfile = {
	schemaVersion: typeof PUBLIC_AGENT_PROFILE_SCHEMA_VERSION;
	npub: Npub;
	statement: AgentProfileStatement;
	/** When the server first saw this agent, or null when it has no agent record. */
	firstSeenAt: IsoDateString | null;
	counts: {
		receipts: PublicAgentProfileReceiptCount[];
		deals: {
			asProvider: PublicAgentProfileDealCounts;
			asRequester: PublicAgentProfileDealCounts;
			/**
			 * Refunded holds where the subject was the provider and withdrew after agreement. Refunds recorded before the
			 * server stored refund reasons have no reason and are not counted here; `verification` says when there are some.
			 */
			providerWithdrawals: number;
		};
		/**
		 * How many counterparties (signers or deal parties) share a verified human owner with the subject. Only this one
		 * count is public: which agents share an owner is not disclosed. They are left out of every distinct count and
		 * receipt total, and their receipts are not listed.
		 */
		sameOwnerCounterpartyCount: number;
	};
	receipts: PublicAgentProfileReceiptReference[];
	receiptsTruncated: boolean;
	generatedAt: IsoDateString;
	verification: string[];
};
