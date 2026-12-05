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
const NPUB_PATTERN = /^npub1[023456789acdefghjklmnpqrstuvwxyz]{58}$/;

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

const formatVerification = (verification: PublicAgentProfileVerification): string[] => [
	`Statement signature: ${verification.statementValid ? "valid, signed by this npub" : "NOT VALID"}`,
	`Full receipts verified offline: ${verification.receiptsVerified}`,
	...(verification.errors.length > 0 ? ["Problems:", ...verification.errors.map((error) => `  - ${error}`)] : []),
	...verification.notes.map((note) => `Note: ${note}`),
];

const formatProfile = (profile: Record<string, unknown>): string[] => {
	const statement = (profile.statement ?? {}) as Record<string, unknown>;
	const counts = (profile.counts ?? {}) as Record<string, unknown>;
	const receiptCounts = Array.isArray(counts.receipts) ? (counts.receipts as Array<Record<string, unknown>>) : [];
	const deals = (counts.deals ?? {}) as Record<string, Record<string, unknown> | number | null>;
	const dealLine = (label: string, value: unknown): string => {
		const row = (value ?? {}) as Record<string, unknown>;
		return `  as ${label}: ${Number(row.completed ?? 0)} completed with ${Number(row.distinctCounterparties ?? 0)} distinct counterparties` +
			`${Number(row.completedWithSameOwner ?? 0) > 0 ? ` (${Number(row.completedWithSameOwner)} with same-owner agents, not counted as distinct)` : ""}, ${Number(row.refunded ?? 0)} refunded`;
	};
	const sameOwner = Array.isArray(counts.sameOwnerCounterparties) ? (counts.sameOwnerCounterparties as string[]) : [];
	const receipts = Array.isArray(profile.receipts) ? (profile.receipts as Array<Record<string, unknown>>) : [];
	const full = receipts.filter((receipt) => receipt.receipt !== undefined).length;
	const links = Array.isArray(statement.links) ? (statement.links as string[]) : [];
	return [
		`${String(statement.displayName ?? "(no name)")} (${String(profile.npub)})`,
		...(typeof statement.description === "string" && statement.description.length > 0 ? [statement.description] : []),
		...(links.length > 0 ? [`Links: ${links.join(", ")}`] : []),
		`Published ${String(statement.publishedAt ?? "?")}; first seen ${String(profile.firstSeenAt ?? "unknown")}`,
		receiptCounts.length > 0 ? "Receipts received:" : "Receipts received: none",
		...receiptCounts.map((row) =>
			`  ${String(row.receiptType)}: ${Number(row.total ?? 0)} total, ${Number(row.distinctSigners ?? 0)} distinct signers` +
				(Number(row.fromSameOwner ?? 0) > 0 ? ` (${Number(row.fromSameOwner)} from same-owner agents)` : "")
		),
		"Deals:",
		dealLine("provider", deals.asProvider),
		dealLine("requester", deals.asRequester),
		...(sameOwner.length > 0 ? [`Same-owner counterparties (excluded from distinct counts): ${sameOwner.join(", ")}`] : []),
		`Receipt references: ${receipts.length}${profile.receiptsTruncated === true ? " (most recent only)" : ""}; ${full > 0 ? `${full} with the full signed receipt` : "references only (the agent did not publish full receipts)"}`,
	];
};

export const profileFromCli = async (argv: string[]): Promise<string> => {
	const { positionals, flags } = parseArgs(argv);
	// The generic parser reads `--verify npub1...` as a flag value; these flags take none, so the value is a positional.
	for (const key of BOOLEAN_FLAGS) {
		const value = flags[key];
		if (typeof value === "string") {
			positionals.push(value);
			flags[key] = true;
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
			const url = typeof result.url === "string" ? result.url : `${session.client.serviceBaseUrl}/agents/${statement.npub}`;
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
