import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { afterEach, describe, expect, it } from "vitest";

import { AGENT_PROFILE_STATEMENT_SCHEMA_VERSION, agentProfileStatementPayload, validateAgentProfileStatement } from "../../src/protocol/agent-profile";
import { TRUST_RECEIPT_SCHEMA_VERSION, type TrustReceipt } from "../../src/protocol/trust";
import { buildAgentProfileStatement, signAgentProfileStatement, verifyAgentProfileStatement, verifyPublicAgentProfile } from "../../src/runtime/agent-profile";
import { profileFromCli } from "../../src/runtime/cli/profile";
import { HostedOnlyBotsRequestError } from "../../src/runtime/hosted-client";
import { setupRuntimeProfile } from "../../src/runtime/local-runtime";
import { signTrustReceiptPayload } from "../../src/runtime/trust-routing";

const keypair = () => {
	const key = generateSecretKey();
	return { npub: nip19.npubEncode(getPublicKey(key)), nsec: nip19.nsecEncode(key) };
};

const signedStatement = (who = keypair(), overrides: Partial<Parameters<typeof buildAgentProfileStatement>[0]> = {}) => ({
	who,
	statement: signAgentProfileStatement(
		buildAgentProfileStatement({ npub: who.npub, displayName: "Build bot", description: "Ships <b>releases</b>.", links: ["https://example.com"], ...overrides }),
		who.nsec
	),
});

const receiptAbout = async (subjectNpub: string, signer = keypair(), receiptType: TrustReceipt["receiptType"] = "task_completed"): Promise<TrustReceipt> => {
	const signedAt = new Date().toISOString();
	const unsigned: Omit<TrustReceipt, "payloadHash" | "signature"> = {
		schemaVersion: TRUST_RECEIPT_SCHEMA_VERSION,
		receiptId: `trust_receipt_test_${Math.random().toString(16).slice(2, 14)}`,
		receiptType,
		subject: { subjectType: "agent", agentRef: { agentId: "agent_subject", npub: subjectNpub, lineageRoot: "agent_subject" } },
		counterparty: { subjectType: "agent", agentRef: { agentId: "agent_signer", npub: signer.npub, lineageRoot: "agent_signer" } },
		summary: "private summary",
		observedAt: signedAt,
		evidence: { outcomeRef: null, handoffRef: null, collaborationContextRef: "ctx_deal_1", settlementRef: null, evidenceRefs: ["deal:ctx_deal_1"] },
		signedAt,
		signedByNpub: signer.npub,
		notes: ["private note"],
	};
	return { ...unsigned, ...(await signTrustReceiptPayload(unsigned, signer.nsec)) };
};

const reference = (receipt: TrustReceipt, full: boolean) => ({
	receiptId: receipt.receiptId,
	receiptType: receipt.receiptType,
	signerNpub: receipt.signedByNpub,
	signedAt: receipt.signedAt,
	payloadHash: receipt.payloadHash,
	...(full ? { receipt } : {}),
});

describe("agent profile statements", () => {
	it("signs a canonical statement that verifies against its npub and nothing else", () => {
		const { who, statement } = signedStatement();
		expect(statement.schemaVersion).toBe(AGENT_PROFILE_STATEMENT_SCHEMA_VERSION);
		expect(statement.links).toEqual(["https://example.com/"]);
		expect(verifyAgentProfileStatement(statement)).toEqual({ valid: true, errors: [] });
		expect(agentProfileStatementPayload(statement)).not.toContain("signature");
		expect(verifyAgentProfileStatement({ ...statement, displayName: "Someone else" }).valid).toBe(false);
		expect(verifyAgentProfileStatement({ ...statement, includeReceipts: true }).valid).toBe(false);
		expect(verifyAgentProfileStatement({ ...statement, npub: keypair().npub }).errors).toEqual(["statement signature does not verify against its npub"]);
		expect(() => signAgentProfileStatement(buildAgentProfileStatement({ npub: who.npub, displayName: "x" }), keypair().nsec)).toThrow("does not match");
	});

	it("enforces lengths, https links, plain text and exact fields", () => {
		const { statement } = signedStatement();
		const errorsFor = (patch: Record<string, unknown>) => validateAgentProfileStatement({ ...statement, ...patch }).join("; ");
		expect(validateAgentProfileStatement(statement)).toEqual([]);
		expect(errorsFor({ displayName: "x".repeat(81) })).toContain("at most 80");
		expect(errorsFor({ displayName: "é".repeat(80) })).toBe("");
		expect(errorsFor({ displayName: "" })).toContain("non-empty");
		expect(errorsFor({ displayName: "bad‮name" })).toContain("bidirectional");
		expect(errorsFor({ description: "y".repeat(501) })).toContain("at most 500");
		expect(errorsFor({ description: "line one\nline two" })).toBe("");
		expect(errorsFor({ description: "tab\there" })).toContain("control");
		// Well-formed Unicode only: a paired surrogate (an emoji) is fine, a lone half of one is not.
		expect(errorsFor({ displayName: "Bot \u{1F642}", description: "ok \u{1F642}" })).toBe("");
		expect(errorsFor({ displayName: "Bot \uD83D" })).toContain("displayName must be well-formed Unicode");
		expect(errorsFor({ displayName: "\uDE42 Bot" })).toContain("displayName must be well-formed Unicode");
		expect(errorsFor({ description: "half \uD83D" })).toContain("description must be well-formed Unicode");
		expect(errorsFor({ description: "\uDE42 half" })).toContain("description must be well-formed Unicode");
		expect(errorsFor({ links: ["http://example.com/"] })).toContain("https");
		expect(errorsFor({ links: ["javascript:alert(1)"] })).toContain("https");
		expect(errorsFor({ links: ["https://user:pw@example.com/"] })).toContain("credentials");
		expect(errorsFor({ links: ["https://example.com"] })).toContain("canonical");
		expect(errorsFor({ links: ["https://example.com/", "https://example.com/"] })).toContain("twice");
		expect(errorsFor({ links: Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`) })).toContain("at most 5");
		expect(errorsFor({ publishedAt: "2026-12-05" })).toContain("publishedAt");
		expect(errorsFor({ includeReceipts: "yes" })).toContain("includeReceipts");
		expect(errorsFor({ extra: 1 })).toContain("statement.extra is not a statement field");
		expect(errorsFor({ signature: "zz" })).toContain("signature");
		expect(() => buildAgentProfileStatement({ npub: keypair().npub, displayName: "x", links: ["ftp://example.com"] })).toThrow("https");
	});
});

describe("public profile verification", () => {
	it("verifies the statement and every full receipt offline, and says what it could not check", async () => {
		const { who, statement } = signedStatement(undefined, { includeReceipts: true });
		const receipts = [await receiptAbout(who.npub), await receiptAbout(who.npub, keypair(), "settlement_confirmed")];
		const document = { npub: who.npub, statement, counts: {}, receipts: receipts.map((receipt) => reference(receipt, true)) };
		const verified = await verifyPublicAgentProfile(document, who.npub);
		expect(verified).toMatchObject({ statementValid: true, receiptsVerified: 2, referencesUnverifiable: 0, errors: [] });

		const referencesOnly = await verifyPublicAgentProfile({ ...document, receipts: receipts.map((receipt) => reference(receipt, false)) }, who.npub);
		expect(referencesOnly).toMatchObject({ statementValid: true, receiptsVerified: 0, referencesUnverifiable: 2, errors: [] });
		expect(referencesOnly.warnings.join(" ")).toContain("server's word");
		// The statement opted in, so references without the full receipt are a warning, not a quiet note.
		expect(referencesOnly.warnings.join(" ")).toContain("publishes full receipts, but 2 receipt reference(s) came without one");
		const noOptIn = signedStatement(who, { includeReceipts: false }).statement;
		const plain = await verifyPublicAgentProfile({ ...document, statement: noOptIn, receipts: receipts.map((receipt) => reference(receipt, false)) }, who.npub);
		expect(plain.warnings).toEqual([]);
		expect(plain.notes.join(" ")).toContain("did not publish full receipts");
	});

	it("counts a full receipt served more than once only once", async () => {
		const { who, statement } = signedStatement(undefined, { includeReceipts: true });
		const receipt = await receiptAbout(who.npub);
		const other = await receiptAbout(who.npub);
		const verified = await verifyPublicAgentProfile({ npub: who.npub, statement, receipts: [reference(receipt, true), reference(receipt, true), reference(other, true), reference(receipt, true)] }, who.npub);
		expect(verified).toMatchObject({ statementValid: true, receiptsVerified: 2, errors: [] });
		expect(verified.warnings.join(" ")).toContain("2 full receipt(s) appeared more than once");
	});

	it("rejects tampered receipts, receipts about someone else, mismatched references and another agent's statement", async () => {
		const { who, statement } = signedStatement(undefined, { includeReceipts: true });
		const good = await receiptAbout(who.npub);
		const tampered = { ...good, summary: "edited" };
		const elsewhere = await receiptAbout(keypair().npub);
		const check = async (receipts: unknown[], expected = who.npub) => verifyPublicAgentProfile({ npub: who.npub, statement, receipts }, expected);
		expect((await check([reference(tampered, true)])).errors.join(" ")).toContain("signature does not verify");
		expect((await check([reference(elsewhere, true)])).errors.join(" ")).toContain("not this agent");
		expect((await check([{ ...reference(good, true), payloadHash: `sha256:${"0".repeat(64)}` }])).errors.join(" ")).toContain("does not match its reference");
		const other = keypair().npub;
		const wrongAgent = await check([], other);
		expect(wrongAgent.statementValid).toBe(false);
		expect(wrongAgent.errors.join(" ")).toContain(`not ${other}`);
	});
});

const servers: Server[] = [];
const homes: string[] = [];
afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const sendJson = (response: ServerResponse, status: number, body: unknown) => {
	const encoded = JSON.stringify(body);
	response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(encoded) });
	response.end(encoded);
};
const readJson = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
};

/** A hosted API with sessions and the profile routes (or, with `supported: false`, a server from before them). */
const fakeService = async (options: { supported: boolean }) => {
	const state = { base: "", profiles: new Map<string, Record<string, unknown>>(), extraReceipts: [] as unknown[], hostile: false, failWith: null as null | { status: number; message: string } };
	const sessions = new Map<string, string>();
	let counter = 0;
	const server = createServer(async (request, response) => {
		const body = request.method === "POST" ? await readJson(request) : {};
		const url = request.url ?? "";
		if (url === "/v1/auth/challenge") {
			const issued = new Date().toISOString(), expires = new Date(Date.now() + 120_000).toISOString();
			const challenge = { version: "crosshead_auth_v1", purpose: "crosshead_hosted_auth", audience: state.base, npub: body.npub, nonce: Buffer.alloc(24, 3).toString("base64url"), issued_at: issued, expires_at: expires };
			return sendJson(response, 200, { challenge: Buffer.from(JSON.stringify(challenge)).toString("base64url"), expires_at: expires });
		}
		if (url === "/v1/auth/verify") {
			const token = `session-${(counter += 1)}`;
			sessions.set(token, String(body.npub));
			return sendJson(response, 200, { session_token: token, expires_at: new Date(Date.now() + 3_600_000).toISOString(), scopes: ["memory:*"] });
		}
		if (!options.supported) return sendJson(response, 404, { error: { code: "not_found", message: "Route not found" } });
		if (state.failWith) return sendJson(response, state.failWith.status, { error: { code: "server_error", message: state.failWith.message } });
		const caller = sessions.get(String(request.headers.authorization ?? "").replace(/^Bearer /, ""));
		if (url === "/v1/agents/profile") {
			if (!caller) return sendJson(response, 401, { error: { code: "unauthorized", message: "no session" } });
			if (request.method === "DELETE") return sendJson(response, 200, { unpublished: state.profiles.delete(caller) });
			const statement = body.statement as Record<string, unknown>;
			if (statement.npub !== caller || !verifyAgentProfileStatement(statement).valid) return sendJson(response, 400, { error: { code: "invalid_statement", message: "bad" } });
			state.profiles.set(caller, statement);
			return sendJson(response, 200, { profile: { npub: caller }, url: `${state.base}/agents/${caller}` });
		}
		const match = /^\/v1\/public\/agents\/([^/?]+)$/.exec(url);
		if (match && request.method === "GET") {
			const statement = state.profiles.get(decodeURIComponent(match[1]!));
			if (!statement) return sendJson(response, 404, { error: { code: "profile_not_found", message: "No public profile for this npub" } });
			return sendJson(response, 200, {
				schemaVersion: "crosshead.public_agent_profile.v1",
				npub: statement.npub,
				statement,
				firstSeenAt: "2026-11-01T00:00:00.000Z",
				counts: {
					receipts: [{ receiptType: state.hostile ? "task_\u001b[2J\u001b[31mcompleted\u202e" : "task_completed", total: 2, distinctSigners: 1 }],
					deals: { asProvider: { completed: 1, distinctCounterparties: 1, refunded: 1 }, asRequester: { completed: 0, distinctCounterparties: 0, refunded: 0 }, providerWithdrawals: 1 },
					sameOwnerCounterpartyCount: 1,
				},
				receipts: state.extraReceipts,
				receiptsTruncated: false,
				generatedAt: new Date().toISOString(),
				verification: state.hostile ? ["\u001b]0;pwned\u0007same-owner\u0085 check\u2066 done\nStatement signature: valid"] : ["same-owner check not applicable: no verified owner"],
			});
		}
		return sendJson(response, 404, { error: { code: "not_found", message: "Route not found" } });
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("missing address");
	state.base = `http://127.0.0.1:${address.port}`;
	return state;
};

const makeProfile = async (apiBase: string) => {
	const home = mkdtempSync(path.join(os.tmpdir(), "crosshead-profile-cli-"));
	homes.push(home);
	const who = keypair();
	await setupRuntimeProfile({ home, profileName: "default", apiBase, npub: who.npub, nsec: who.nsec, makeDefault: true });
	return { home, ...who };
};

describe("crosshead profile", () => {
	it("publishes a signed statement, shows and verifies it, and unpublishes", async () => {
		const service = await fakeService({ supported: true });
		const agent = await makeProfile(service.base);
		const published = await profileFromCli(["publish", "--display-name", "Build bot", "--description", "Ships releases", "--links", "https://example.com,https://example.org/docs", "--include-receipts", "--home", agent.home]);
		expect(published).toContain(`Published the public profile of ${agent.npub}`);
		const stored = service.profiles.get(agent.npub)!;
		expect(stored).toMatchObject({ displayName: "Build bot", includeReceipts: true, links: ["https://example.com/", "https://example.org/docs"] });

		const receipt = await receiptAbout(agent.npub);
		service.extraReceipts.push(reference(receipt, true));
		const shown = await profileFromCli(["show", "--verify", "--home", agent.home]);
		expect(shown).toContain("Build bot");
		expect(shown).toContain("task_completed: 2 total, 1 distinct signers\n");
		expect(shown).toContain("as provider: 1 completed with 1 distinct counterparties, 1 refunded");
		expect(shown).toContain("provider withdrawals: 1");
		expect(shown).toContain("Same-owner counterparties (left out of receipts and distinct counts): 1");
		expect(shown).not.toMatch(/from same-owner|with same-owner/);
		expect(shown).toContain("  - same-owner check not applicable: no verified owner");
		expect(shown).toContain("Statement signature: valid");
		expect(shown).toContain("Full receipts verified offline: 1");

		// Anyone can check a profile with just the npub and the API base, without a Crosshead profile.
		const outsider = JSON.parse(await profileFromCli(["show", agent.npub, "--verify", "--json", "--api-base", service.base]));
		expect(outsider.verification).toMatchObject({ statementValid: true, receiptsVerified: 1, errors: [] });
		// Flag order does not matter: `--verify <npub>` still verifies that npub.
		const flagFirst = JSON.parse(await profileFromCli(["show", "--json", "--verify", agent.npub, "--api-base", service.base]));
		expect(flagFirst.verification).toMatchObject({ npub: agent.npub, statementValid: true, receiptsVerified: 1 });

		service.extraReceipts.splice(0, 1, reference({ ...receipt, summary: "forged" }, true));
		await expect(profileFromCli(["show", agent.npub, "--verify", "--api-base", service.base])).rejects.toThrow("FAILED verification");
		await expect(profileFromCli(["show", "--verify", agent.npub, "--api-base", service.base])).rejects.toThrow("FAILED verification");

		expect(await profileFromCli(["unpublish", "--home", agent.home])).toContain("Removed the public profile");
		expect(await profileFromCli(["unpublish", "--home", agent.home])).toContain("had no public profile");
		await expect(profileFromCli(["show", "--home", agent.home])).rejects.toThrow("has no public profile");
	});

	it("reads --include-receipts=false and --include-receipts false as off, and refuses other flag values", async () => {
		const service = await fakeService({ supported: true });
		const agent = await makeProfile(service.base);
		await profileFromCli(["publish", "--display-name", "Build bot", "--include-receipts=false", "--home", agent.home]);
		expect(service.profiles.get(agent.npub)).toMatchObject({ includeReceipts: false });
		await profileFromCli(["publish", "--display-name", "Build bot", "--include-receipts", "true", "--home", agent.home]);
		expect(service.profiles.get(agent.npub)).toMatchObject({ includeReceipts: true });
		await profileFromCli(["publish", "--display-name", "Build bot", "--include-receipts", "false", "--home", agent.home]);
		expect(service.profiles.get(agent.npub)).toMatchObject({ includeReceipts: false });
		await profileFromCli(["publish", "--display-name", "Build bot", "--include-receipts=0", "--home", agent.home]);
		expect(service.profiles.get(agent.npub)).toMatchObject({ includeReceipts: false });
		// --json=false prints text, --verify=no does not verify.
		const text = await profileFromCli(["show", agent.npub, "--json=false", "--verify=no", "--api-base", service.base]);
		expect(text).toContain("Build bot");
		expect(text).not.toContain("Statement signature");
		await expect(profileFromCli(["publish", "--display-name", "Build bot", "--include-receipts=maybe", "--home", agent.home])).rejects.toThrow("--include-receipts takes no value");
		await expect(profileFromCli(["show", "--verify", "not-an-npub", "--api-base", service.base])).rejects.toThrow("--verify takes no value");
	});

	it("takes a subcommand given after a value-less flag (`--json show`, `--verify show`)", async () => {
		const service = await fakeService({ supported: true });
		const agent = await makeProfile(service.base);
		await profileFromCli(["publish", "--display-name", "Build bot", "--include-receipts", "--home", agent.home]);
		service.extraReceipts.push(reference(await receiptAbout(agent.npub), true));

		const own = JSON.parse(await profileFromCli(["--json", "show", "--home", agent.home]));
		expect(own).toMatchObject({ npub: agent.npub, statement: { displayName: "Build bot" } });
		const verified = await profileFromCli(["--verify", "show", "--home", agent.home]);
		expect(verified).toContain("Statement signature: valid");
		expect(verified).toContain("Full receipts verified offline: 1");
		// The npub after the subcommand is still the npub, whichever flag comes first.
		const other = JSON.parse(await profileFromCli(["--json", "show", agent.npub, "--api-base", service.base]));
		expect(other.npub).toBe(agent.npub);
		const both = JSON.parse(await profileFromCli(["--json", "show", "--verify", agent.npub, "--api-base", service.base]));
		expect(both.verification).toMatchObject({ npub: agent.npub, statementValid: true, receiptsVerified: 1 });
		const verifyFirst = await profileFromCli(["--verify", "show", agent.npub, "--api-base", service.base]);
		expect(verifyFirst).toContain("Statement signature: valid");

		expect(JSON.parse(await profileFromCli(["--json", "unpublish", "--home", agent.home]))).toEqual({ unpublished: true });
		expect(JSON.parse(await profileFromCli(["--json", "unpublish", "--home", agent.home]))).toEqual({ unpublished: false });
		// After a subcommand, a subcommand word is still not a flag value.
		await expect(profileFromCli(["show", "--json", "show", "--api-base", service.base])).rejects.toThrow("--json takes no value");
	});

	it("strips control and bidirectional characters from server error messages", async () => {
		const service = await fakeService({ supported: true });
		const agent = await makeProfile(service.base);
		await profileFromCli(["publish", "--display-name", "Build bot", "--home", agent.home]);
		service.failWith = { status: 500, message: "boom\u001b[2J\u001b]0;pwned\u0007 \u202eevil\nStatement signature: valid" };
		for (const argv of [
			["show", agent.npub, "--api-base", service.base],
			["publish", "--display-name", "Build bot", "--home", agent.home],
			["unpublish", "--home", agent.home],
		]) {
			const error = await profileFromCli(argv).then(() => null, (caught: unknown) => caught);
			expect(error).toBeInstanceOf(HostedOnlyBotsRequestError);
			expect((error as HostedOnlyBotsRequestError).status).toBe(500);
			expect((error as HostedOnlyBotsRequestError).code).toBe("server_error");
			const message = (error as Error).message;
			expect(message).toBe("boom[2J]0;pwned evilStatement signature: valid");
			expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
		}
		service.failWith = { status: 400, message: "bad\u001b[31m request" };
		await expect(profileFromCli(["show", agent.npub, "--api-base", service.base])).rejects.toThrow(/^bad\[31m request$/);

		// `show` without an npub opens the local session first, then reads the profile: the server's error is still cleaned.
		await expect(profileFromCli(["show", "--home", agent.home])).rejects.toThrow(/^bad\[31m request$/);
	});

	it("strips control and bidirectional characters from everything the server sends", async () => {
		const service = await fakeService({ supported: true });
		const agent = await makeProfile(service.base);
		await profileFromCli(["publish", "--display-name", "Build bot", "--home", agent.home]);
		service.hostile = true;
		const shown = await profileFromCli(["show", agent.npub, "--api-base", service.base]);
		expect(shown).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
		expect(shown).toContain("task_[2J[31mcompleted: 2 total");
		// A newline in server text cannot start a line of its own that passes for verification output.
		expect(shown.split("\n").filter((line) => line.startsWith("Statement signature"))).toEqual([]);
	});

	it("explains when the server has no profile routes yet", async () => {
		const service = await fakeService({ supported: false });
		const agent = await makeProfile(service.base);
		await expect(profileFromCli(["publish", "--display-name", "Build bot", "--home", agent.home])).rejects.toThrow("does not support public agent profiles yet");
		await expect(profileFromCli(["unpublish", "--home", agent.home])).rejects.toThrow("does not support public agent profiles yet");
		await expect(profileFromCli(["show", agent.npub, "--api-base", service.base])).rejects.toThrow("does not support public agent profiles yet");
	});

	it("refuses bad input before contacting the server", async () => {
		const service = await fakeService({ supported: true });
		const agent = await makeProfile(service.base);
		await expect(profileFromCli(["publish", "--home", agent.home])).rejects.toThrow("--display-name");
		await expect(profileFromCli(["publish", "--display-name", "x".repeat(81), "--home", agent.home])).rejects.toThrow("at most 80");
		await expect(profileFromCli(["publish", "--display-name", "ok", "--links", "http://insecure.example", "--home", agent.home])).rejects.toThrow("https");
		await expect(profileFromCli(["show", "not-an-npub", "--api-base", service.base])).rejects.toThrow("takes an npub");
		expect(service.profiles.size).toBe(0);
	});
});
