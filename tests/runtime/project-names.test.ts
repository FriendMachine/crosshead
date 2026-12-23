import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { getPublicKey, nip19 } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HotSyncEnvelope, HotSyncSnapshot } from "../../src/protocol/hot-sync";
import type { HostedOnlyBotsClient } from "../../src/runtime/hosted-client";
import { HotSyncManager, projectDisplayName } from "../../src/runtime/hot-sync-manager";

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const setup = (send: (names: Array<{ workspace_id: string; name: string }>) => Promise<void>) => {
	const secret = new Uint8Array(32).fill(7), rows = new Map<string, HotSyncSnapshot>();
	const read = async (namespace: string, scope: string) => structuredClone(rows.get(scope) ?? { namespace, scope, epoch: 0, revision: 0, content: null });
	const client = {
		hotSyncCapabilities: async () => ({ version: 2, enabled: true }), listHotSync: async () => ({ scopes: [], next_cursor: null }), readHotMemory: async () => ({ scopes: [] }), readHotSync: read,
		writeHotSync: async (base: HotSyncSnapshot, content: HotSyncEnvelope) => { const next = { ...base, revision: base.revision + 1, content }; rows.set(base.scope, next); return structuredClone(next); },
		suggestProjectNames: send, setSession: () => undefined,
	} as unknown as HostedOnlyBotsClient;
	const stateDir = mkdtempSync(path.join(tmpdir(), "names-")); dirs.push(stateDir);
	const open = () => new HotSyncManager({ origin: "https://crosshead.sh", npub: nip19.npubEncode(getPublicKey(secret)), nsec: nip19.nsecEncode(secret), profileName: "default", stateDir }, client);
	return { open, manager: open() };
};
const step = (id: string, workspaceId: string) => ({ id, deviceId: "device", runtime: "codex", workspaceId, goal: "g", summary: `s ${id}`, occurredAt: new Date().toISOString() });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("project names", () => {
	it("uses a folder name or label, never a path or the home folder", () => {
		expect(projectDisplayName("repo:/work/shop")).toBe("shop");
		expect(projectDisplayName("repo:/work/shop", "My shop")).toBe("My shop");
		for (const raw of [`repo:${homedir()}`, `repo:${homedir()}/`, `repo:${homedir().toUpperCase()}`, "repo:/", "repo:relative/dir", "custom-id"]) expect(projectDisplayName(raw)).toBeNull();
		expect(projectDisplayName("repo:/work/shop", "a/b")).toBeNull();
	});
	it("names only projects with synced steps, once, and again after a restart only if they changed", async () => {
		const sent: Array<Array<{ workspace_id: string; name: string }>> = [];
		const { open, manager } = setup(async (names) => { sent.push(names); });
		manager.workspace("repo:/work/never-captured");
		manager.capture("codex", step("a", "repo:/work/shop"));
		await manager.flush(); await settle(); await manager.flush(); await settle();
		expect(sent).toEqual([[{ workspace_id: manager.workspace("repo:/work/shop"), name: "shop" }]]);
		expect(JSON.stringify(sent)).not.toContain("/work");
		const again = open();
		await again.flush(); await settle();
		expect(sent).toHaveLength(1);
		again.capture("codex", step("b", "repo:/work/api"));
		(again as unknown as { nextNames: number }).nextNames = 0;
		await again.flush(); await settle();
		expect(sent[1]!.map((entry) => entry.name).sort()).toEqual(["api", "shop"]);
	});
	it("doesn't hold up sync or shutdown while a name request hangs", async () => {
		const { manager } = setup(() => new Promise(() => undefined));
		manager.capture("codex", step("a", "repo:/work/shop"));
		await manager.flush();
		manager.capture("codex", step("b", "repo:/work/shop"));
		await manager.flush();
		expect(manager.status()).toMatchObject({ pendingCount: 0, error: null });
		await manager.stop();
	}, 3_000);
	it("keeps syncing when the server refuses names, and sends none when turned off", async () => {
		const send = vi.fn(async () => { throw new Error("404"); });
		const { manager } = setup(send);
		manager.capture("codex", step("a", "repo:/work/shop"));
		await manager.flush(); await settle(); await manager.flush(); await settle();
		expect(send).toHaveBeenCalledTimes(1);
		expect(manager.status()).toMatchObject({ pendingCount: 0, error: null });
		vi.stubEnv("CROSSHEAD_SHARE_PROJECT_NAMES", "false");
		const quiet = vi.fn(async () => undefined), other = setup(quiet).manager;
		other.capture("codex", step("a", "repo:/work/shop"));
		await other.flush(); await settle();
		expect(quiet).not.toHaveBeenCalled();
	});
});
