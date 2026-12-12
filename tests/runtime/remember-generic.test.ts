import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";

import { decideFromCli } from "../../src/runtime/cli/decide";
import { rememberFromCli } from "../../src/runtime/cli/remember";
import { memoryFromCli } from "../../src/runtime/cli/memory";
import { stopHotSyncManagers } from "../../src/runtime/hot-sync-manager";
import { LocalRuntimeClient } from "../../src/runtime/local-client";
import { OnlyBotsLocalRuntimeDaemon, setupRuntimeProfile } from "../../src/runtime/local-runtime";

// A profile set up with `crosshead quickstart --adapter none`: a runtime home, a profile and a
// daemon, and no Claude Code or Codex adapter. The agent saves memory with the plain CLI.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

// Host adapter configs are read from CLAUDE_CONFIG_DIR and CODEX_HOME (else ~/.claude and ~/.codex);
// point both at an empty directory so the developer's real adapters do not count as set up here.
const clearHostEnv = () => {
	const emptyHostHome = mkdtempSync(path.join(os.tmpdir(), "crosshead-remember-hosts-"));
	cleanups.push(async () => rmSync(emptyHostHome, { recursive: true, force: true }));
	for (const name of ["CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDE_CODE_HOME", "CROSSHEAD_PROFILE", "ONLYBOTS_PROFILE"]) vi.stubEnv(name, "");
	vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(emptyHostHome, "claude"));
	vi.stubEnv("CODEX_HOME", path.join(emptyHostHome, "codex"));
};

const genericAgent = async (apiBase: string) => {
	const home = mkdtempSync(path.join(os.tmpdir(), "crosshead-remember-generic-"));
	const project = mkdtempSync(path.join(os.tmpdir(), "crosshead-remember-project-"));
	const secret = generateSecretKey();
	await setupRuntimeProfile({ home, profileName: "default", apiBase, npub: nip19.npubEncode(getPublicKey(secret)), nsec: nip19.nsecEncode(secret), makeDefault: true });
	const daemon = new OnlyBotsLocalRuntimeDaemon(home);
	await daemon.start();
	cleanups.push(async () => {
		await daemon.stop();
		await stopHotSyncManagers(path.join(home, "state"));
		rmSync(home, { recursive: true, force: true });
		rmSync(project, { recursive: true, force: true });
	});
	return { home, project, client: new LocalRuntimeClient({ home, timeoutMs: 30_000 }) };
};

// The hot write can be debounced, so poll until a reader sees it.
const eventually = async (read: () => Promise<string>, expected: string): Promise<string> => {
	let value = "";
	for (let attempt = 0; attempt < 40; attempt++) {
		value = await read();
		if (value.includes(expected)) break;
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	return value;
};

it("previews, saves and revisits a project decision through the local daemon", async () => {
	clearHostEnv();
	const { home, project, client } = await genericAgent("http://127.0.0.1:0");
	const run = async (...args: string[]) => JSON.parse(await decideFromCli([...args,"--home",home,"--workspace-root",project]));
	const flags = ["Keep polling","--scope","sync latency,src/vendor.ts","--rejected","webhook",
		"--because","Delivery dropped events","--revisit-if","Replay works","--origin","user","--evidence","ref:issue-42"];
	expect(await run(...flags)).toMatchObject({saved:false,scope:["sync latency","src/vendor.ts"],evidence:["ref:issue-42"]});
	expect((await run("list")).decisions).toEqual([]);
	const saved = await run(...flags,"--approve");
	expect(saved).toMatchObject({saved:true,origin:"user",workspace:"repo:"+project});
	const request = {workspaceId:"repo:"+project,sessionId:"fresh",payload:{goal:"reduce sync latency"}};
	for (const runtime of ["codex","claude-code"]) {
		const out = await client.emitEvent({...request,runtime,type:"turn.started"});
		expect(out.decisionNotices?.[0]).toContain("Delivery dropped events");
		expect(JSON.stringify(out.contextPack)).not.toContain("Delivery dropped events");
		const silent = await client.emitEvent({...request,runtime,type:"turn.started",payload:{goal:"reduce sync latency",allowedScope:{includeHotMemory:false}}});
		expect(silent.decisionNotices).toBeUndefined();
	}
	const newer = await run("revisit",saved.id,"--reaffirm","--origin","observation","--evidence","ref:issue-55","--because","Replay still fails","--approve");
	expect((await run("show",saved.id)).history).toMatchObject([{id:newer.id,status:"reaffirmed"},{id:saved.id,status:"superseded"}]);
	await expect(run(...flags,"--approve=false")).rejects.toThrow(/approve/);
});

const fact = "Parcel batches hold at most 37 items; split larger orders before submitting.";

describe("crosshead remember for an agent without a coding host", () => {
	it("saves with no --host, and memory hot, memory search and a later host session all show it (local-only profile)", async () => {
		clearHostEnv();
		const agent = await genericAgent("http://127.0.0.1:0");
		const out = await rememberFromCli([fact, "--home", agent.home, "--workspace-root", agent.project]);
		expect(out).toContain("Remembered");

		expect(await eventually(() => memoryFromCli(["hot", "--home", agent.home]), fact)).toContain(fact);
		const search = JSON.parse(await eventually(() => memoryFromCli(["search", "parcel batches", "--home", agent.home, "--json"]), fact));
		expect(search).toMatchObject({ scope: "local_hot_memory" });
		expect(JSON.stringify(search.results)).toContain(fact);
		const workspaceSearch = await memoryFromCli(["search-workspace", "parcel batches", "--home", agent.home, "--profile", "default", "--workspace-root", agent.project, "--json"]);
		expect(workspaceSearch).toContain(fact);

		// Memory is per project: another workspace's search does not return it, and a Claude Code
		// session in this project receives it as explicitly saved memory.
		const other = await memoryFromCli(["search-workspace", "parcel batches", "--home", agent.home, "--profile", "default", "--workspace-root", agent.home, "--json"]);
		expect(other).not.toContain(fact);
		const context = JSON.stringify((await agent.client.emitEvent({
			runtime: "claude-code", type: "turn.started", workspaceId: `repo:${agent.project}`, sessionId: "later",
			payload: { goal: "Submit the parcel order." },
		})).contextPack);
		expect(context).toContain(fact);
		expect(context).toContain("Explicitly saved memory (generic)");
	});

	it("saves with --host none for a hosted profile while offline, and memory hot shows it", async () => {
		clearHostEnv();
		const realFetch = globalThis.fetch;
		// Only the local daemon is reachable; every hosted request fails as it does with no network.
		vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
			String(input instanceof Request ? input.url : input).startsWith("http://127.0.0.1:")
				? realFetch(input, init)
				: Promise.reject(Object.assign(new Error("offline"), { name: "TimeoutError" })));
		const agent = await genericAgent("https://crosshead.example");
		const out = JSON.parse(await rememberFromCli(["--host", "none", "--content", fact, "--home", agent.home, "--workspace-root", agent.project, "--json"]));
		expect(out).toMatchObject({ remembered: true, host: "generic" });
		// Hosted `memory search` reads the hosted warm index; the explicit save is queued for it.
		const actions = readFileSync(path.join(agent.home, "state", "memory-actions.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		expect(actions).toEqual(expect.arrayContaining([expect.objectContaining({ type: "warm_commit", status: "queued" })]));
		expect(await eventually(() => memoryFromCli(["hot", "--home", agent.home]), fact)).toContain(fact);
		expect(await memoryFromCli(["search-workspace", "parcel batches", "--home", agent.home, "--profile", "default", "--workspace-root", agent.project, "--json"])).toContain(fact);
	});
});
