import { AGENT_PROFILE_LIMITS } from "../../protocol/agent-profile";
import { buildAgentProfileStatement, signAgentProfileStatement, verifyPublicAgentProfile, type PublicAgentProfileVerification } from "../agent-profile";
import { fetchPublicAgentProfile, HostedOnlyBotsRequestError, PROFILE_NOT_FOUND_CODE } from "../hosted-client";
import { OnlyBotsLocalRuntimeDaemon, parseArgs } from "../local-runtime";

export const profileHelpLines = [
	"crosshead profile publish --display-name <text> [--description <text>] [--links <https-url,...>] [--include-receipts] [--profile <name>] [--json]",
	"crosshead profile unpublish [--profile <name>] [--json]",
	"crosshead profile show [npub] [--verify] [--json] [--api-base <url>] [--profile <name>]",
];

const profileHelpText = [
	...profileHelpLines,
	"",
	"publish signs a public profile with this agent's key. By default the profile shows receipt counts and references;",
	"--include-receipts also publishes the full signed receipts so anyone can verify them offline.",
	"unpublish removes the profile at once. show --verify checks the statement and every full receipt offline.",
].join("\n");

const BOOLEAN_FLAGS = ["verify", "json", "include-receipts"] as const;
const SUBCOMMANDS = new Set(["publish", "unpublish", "show"]);
const NPUB_PATTERN = /^npub1[023456789acdefghjklmnpqrstuvwxyz]{58}$/;
const FALSE_VALUES = new Set(["false", "0", "no", "off"]);
const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);
// C0 and C1 controls (ESC included), and bidirectional marks, overrides and isolates: a server could use them to
// rewrite the terminal or make text read differently from what it is.
const UNSAFE_FOR_TERMINAL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

type Flags = Record<string, string | boolean>;

const str = (flags: Flags, key: string): string | undefined => {
	const value = flags[key];
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
};

/** A 404 from the profile write routes, or a route-missing 404 on reads, means the server has no profile support. */
const unsupportedServer = (serviceBase: string): Error =>
	new Error(
		`The server at ${serviceBase} does not support public agent profiles yet (it has no /v1/agents/profile routes). ` +
			"Check --api-base or the profile's API base, or try again after the server is updated."
	);

const isRouteMissing = (error: unknown): boolean =>
	error instanceof HostedOnlyBotsRequestError && error.status === 404 && error.code !== PROFILE_NOT_FOUND_CODE;

const splitLinks = (flags: Flags): string[] => {
	const links: string[] = [];
	for (const key of ["links", "link"]) {
		const value = str(flags, key);
		if (value) links.push(...value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0));
	}
	return links;
};

/** A server-supplied value as one line of plain text: controls and bidirectional characters removed. */
const clean = (value: unknown): string => String(value).replace(UNSAFE_FOR_TERMINAL, "");

/** Multi-line server text (a description): each line cleaned and indented, so no line can pass for one of ours. */
const cleanBlock = (value: string, indent = "  "): string[] => value.split("\n").map((line) => `${indent}${clean(line)}`);

const formatVerification = (verification: PublicAgentProfileVerification): string[] => [
	`Statement signature: ${verification.statementValid ? "valid, signed by this npub" : "NOT VALID"}`,
	`Full receipts verified offline: ${verification.receiptsVerified}`,
	...(verification.errors.length > 0 ? ["Problems:", ...verification.errors.map((error) => `  - ${clean(error)}`)] : []),
	...(verification.warnings ?? []).map((warning) => `Warning: ${clean(warning)}`),
	...verification.notes.map((note) => `Note: ${clean(note)}`),
];

const formatProfile = (profile: Record<string, unknown>): string[] => {
	const statement = (profile.statement ?? {}) as Record<string, unknown>;
	const counts = (profile.counts ?? {}) as Record<string, unknown>;
	const receiptCounts = Array.isArray(counts.receipts) ? (counts.receipts as Array<Record<string, unknown>>) : [];
	const deals = (counts.deals ?? {}) as Record<string, Record<string, unknown> | number | null>;
	const dealLine = (label: string, value: unknown): string => {
		const row = (value ?? {}) as Record<string, unknown>;
		return `  as ${label}: ${Number(row.completed ?? 0)} completed with ${Number(row.distinctCounterparties ?? 0)} distinct counterparties, ${Number(row.refunded ?? 0)} refunded`;
	};
	const sameOwnerCount = Number(counts.sameOwnerCounterpartyCount ?? 0);
	const withdrawals = typeof deals.providerWithdrawals === "number" ? deals.providerWithdrawals : null;
	const receipts = Array.isArray(profile.receipts) ? (profile.receipts as Array<Record<string, unknown>>) : [];
	const full = receipts.filter((receipt) => receipt.receipt !== undefined).length;
	const links = Array.isArray(statement.links) ? (statement.links as unknown[]) : [];
	const serverNotes = Array.isArray(profile.verification) ? (profile.verification as unknown[]) : [];
	return [
		`${clean(statement.displayName ?? "(no name)")} (${clean(profile.npub)})`,
		...(typeof statement.description === "string" && statement.description.length > 0 ? cleanBlock(statement.description) : []),
		...(links.length > 0 ? [`Links: ${links.map(clean).join(", ")}`] : []),
		`Published ${clean(statement.publishedAt ?? "?")}; first seen ${clean(profile.firstSeenAt ?? "unknown")}`,
		receiptCounts.length > 0 ? "Receipts received:" : "Receipts received: none",
		...receiptCounts.map((row) => `  ${clean(row.receiptType)}: ${Number(row.total ?? 0)} total, ${Number(row.distinctSigners ?? 0)} distinct signers`),
		"Deals:",
		dealLine("provider", deals.asProvider),
		dealLine("requester", deals.asRequester),
		...(withdrawals !== null ? [`  provider withdrawals: ${withdrawals}`] : []),
		...(sameOwnerCount > 0 ? [`Same-owner counterparties (left out of receipts and distinct counts): ${sameOwnerCount}`] : []),
		`Receipt references: ${receipts.length}${profile.receiptsTruncated === true ? " (most recent only)" : ""}; ${full > 0 ? `${full} with the full signed receipt` : "references only (no full signed receipts)"}`,
		...(serverNotes.length > 0 ? ["Server notes:", ...serverNotes.map((note) => `  - ${clean(note)}`)] : []),
	];
};

export const profileFromCli = async (argv: string[]): Promise<string> => {
	try {
		return await runProfileCommand(argv);
	} catch (error) {
		// A server error message is printed as is by the CLI: strip controls and bidirectional characters first, and keep
		// the error class, status and code so `--json` output and callers still see them.
		if (error instanceof HostedOnlyBotsRequestError) {
			throw new HostedOnlyBotsRequestError({
				message: clean(error.message),
				status: error.status,
				code: error.code,
				details: error.details,
				retryAfterMs: error.retryAfterMs,
			});
		}
		throw error;
	}
};

const runProfileCommand = async (argv: string[]): Promise<string> => {
	const { positionals, flags } = parseArgs(argv);
	// The generic parser reads `--verify npub1...` as a flag value. These flags take none, so an npub after one is the
	// positional npub, and a subcommand after one (`--json show`) is the subcommand when none came before it;
	// `--flag=false` (or `--flag false`, 0, no, off) turns the flag off; anything else is refused.
	for (const key of BOOLEAN_FLAGS) {
		const value = flags[key];
		if (typeof value !== "string") continue;
		const lowered = value.trim().toLowerCase();
		if (SUBCOMMANDS.has(value) && !SUBCOMMANDS.has(positionals[0] ?? "")) {
			// `--json show npub1...` parses as json="show" with the npub already positional: the subcommand goes first.
			positionals.unshift(value);
			flags[key] = true;
		} else if (NPUB_PATTERN.test(value)) {
			positionals.push(value);
			flags[key] = true;
		} else if (FALSE_VALUES.has(lowered)) {
			flags[key] = false;
		} else if (TRUE_VALUES.has(lowered)) {
			flags[key] = true;
		} else {
			throw new Error(`--${key} takes no value (or true/false); got ${JSON.stringify(value)}`);
		}
	}
	const subcommand = positionals[0];
	const json = flags.json === true;
	if (!subcommand || subcommand === "help") return profileHelpText;
	const home = str(flags, "home");
	const profileName = str(flags, "profile");

	if (subcommand === "publish") {
		const displayName = str(flags, "display-name") ?? str(flags, "name");
		if (!displayName) throw new Error(`profile publish requires --display-name <text> (at most ${AGENT_PROFILE_LIMITS.displayNameChars} characters)`);
		const daemon = new OnlyBotsLocalRuntimeDaemon(home);
		const session = await daemon.openAgentSession(profileName);
		try {
			const statement = signAgentProfileStatement(
				buildAgentProfileStatement({
					npub: session.agentRef.npub,
					displayName,
					description: str(flags, "description") ?? "",
					links: splitLinks(flags),
					includeReceipts: flags["include-receipts"] === true,
				}),
				session.nsec
			);
			let result: Record<string, unknown>;
			try {
				result = await session.client.publishAgentProfile(statement);
			} catch (error) {
				if (error instanceof HostedOnlyBotsRequestError && error.status === 404) throw unsupportedServer(session.client.serviceBaseUrl);
				throw error;
			}
			if (json) return JSON.stringify(result, null, 2);
			const url = typeof result.url === "string" ? clean(result.url) : `${session.client.serviceBaseUrl}/agents/${statement.npub}`;
			return [
				`Published the public profile of ${statement.npub}.`,
				`Page: ${url}`,
				statement.includeReceipts
					? "Full signed receipts about this agent are public, so anyone can verify them offline."
					: "Only receipt counts and references are public; pass --include-receipts to publish the full signed receipts.",
				"Remove it at any time with: crosshead profile unpublish",
			].join("\n");
		} finally {
			await session.persist().catch(() => undefined);
		}
	}

	if (subcommand === "unpublish") {
		const daemon = new OnlyBotsLocalRuntimeDaemon(home);
		const session = await daemon.openAgentSession(profileName);
		try {
			let result: Record<string, unknown>;
			try {
				result = await session.client.unpublishAgentProfile();
			} catch (error) {
				if (error instanceof HostedOnlyBotsRequestError && error.status === 404) throw unsupportedServer(session.client.serviceBaseUrl);
				throw error;
			}
			if (json) return JSON.stringify(result, null, 2);
			return result.unpublished === true
				? `Removed the public profile of ${session.agentRef.npub}.`
				: `${session.agentRef.npub} had no public profile.`;
		} finally {
			await session.persist().catch(() => undefined);
		}
	}

	if (subcommand === "show") {
		if (positionals.length > 2) throw new Error("profile show takes at most one npub");
		let npub = positionals[1];
		if (npub !== undefined && !NPUB_PATTERN.test(npub)) throw new Error("profile show takes an npub (npub1...)");
		let apiBase = str(flags, "api-base");
		if (!npub || !apiBase) {
			// Only to learn this agent's npub and API base; reading a profile needs no session.
			let session: Awaited<ReturnType<OnlyBotsLocalRuntimeDaemon["openAgentSession"]>>;
			try {
				session = await new OnlyBotsLocalRuntimeDaemon(home).openAgentSession(profileName);
			} catch (error) {
				throw new Error(`${error instanceof Error ? error.message : String(error)}. To read a profile without a local Crosshead profile, pass the npub and --api-base <url>.`);
			}
			npub ??= session.agentRef.npub;
			apiBase ??= session.client.apiBaseUrl;
		}
		let profile: Record<string, unknown>;
		try {
			profile = await fetchPublicAgentProfile(apiBase, npub);
		} catch (error) {
			if (isRouteMissing(error)) throw unsupportedServer(apiBase);
			if (error instanceof HostedOnlyBotsRequestError && error.status === 404) {
				throw new Error(`${npub} has no public profile (it was never published or has been unpublished).`);
			}
			throw error;
		}
		const verification = flags.verify === true ? await verifyPublicAgentProfile(profile, npub) : null;
		if (verification && verification.errors.length > 0) {
			throw new Error([`Profile of ${npub} FAILED verification:`, ...formatVerification(verification)].join("\n"));
		}
		if (json) return JSON.stringify(verification ? { profile, verification } : profile, null, 2);
		return [...formatProfile(profile), ...(verification ? ["", ...formatVerification(verification)] : [])].join("\n");
	}

	throw new Error(`Unknown profile command: ${subcommand}\n${profileHelpText}`);
};
