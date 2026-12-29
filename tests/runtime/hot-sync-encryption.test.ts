import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { describe, expect, it, vi } from "vitest";
import { HOT_SYNC_VERSION, type HotSyncDocument } from "../../src/protocol/hot-sync";
import { signHotSync } from "../../src/runtime/hot-sync-signing";
import { encryptMemory, decryptMemory } from "../../src/runtime/hot-sync-encryption";
import { encryptedHotSyncRequired } from "../../src/runtime/hot-sync-privacy";
import { HotSyncManager } from "../../src/runtime/hot-sync-manager";
import { HostedOnlyBotsClient } from "../../src/runtime/hosted-client";
import { LocalRuntimeClient } from "../../src/runtime/local-client";
import { memoryFromCli } from "../../src/runtime/cli/memory";

const key = generateSecretKey(),
  npub = nip19.npubEncode(getPublicKey(key)),
  nsec = nip19.nsecEncode(key);
const next = { namespace: "test", scope: "codex", epoch: 3, revision: 7 };
const signed = (summary = "private-summary") => {
  const doc: HotSyncDocument = {
    version: HOT_SYNC_VERSION,
    namespace: next.namespace,
    scope: next.scope,
    epoch: next.epoch,
    checkpoints: [
      {
        id: "private-id",
        runtime: "codex",
        deviceId: "private-device",
        workspaceId: "private-repo",
        goal: "private-goal",
        summary,
        occurredAt: new Date().toISOString(),
        evidence: { file: "private-file" },
      },
    ],
  };
  return signHotSync(doc, nsec);
};

describe("encrypted hot-sync transport", () => {
  it("authenticates complete signed documents, including large notes and evidence, with fresh nonces", () => {
    const document = signed("private-" + "a".repeat(127 * 1024));
    const box = encryptMemory(key, npub, next, "write", document);
    expect(JSON.stringify(box)).not.toMatch(/private-|document|checkpoints|nsec1/);
    expect(encryptMemory(key, npub, next, "write", document).nonce).not.toBe(box.nonce);
    expect(decryptMemory(key, npub, { ...next, content: box }).content).toEqual(document);
  });
  it("rejects a substituted envelope, identity, boundary, ciphertext, status or key", () => {
    const doc = signed(),
      box = encryptMemory(key, npub, next, "write", doc);
    const row = { ...next, content: box };
    for (const patch of [
      { namespace: "other" },
      { scope: "pi" },
      { epoch: 4 },
      { revision: 8 },
      { content: null },
      { content: { ...box, operation: "reset" } },
      { content: { ...box, tag: "A".repeat(24) } },
      { content: { ...box, ciphertext: box.ciphertext.slice(4) } },
      { content: { ...box, signature: "f".repeat(128) } },
    ]) {
      expect(() => decryptMemory(key, npub, { ...row, ...patch } as typeof row)).toThrow(/could not be verified/);
    }
    expect(() => decryptMemory(generateSecretKey(), npub, row)).toThrow(/original profile key/);
    expect(() => encryptMemory(key, npub, next, "migrate", { ...doc, signature: "a".repeat(128) })).toThrow(
      /unverified/,
    );
    expect(() => encryptMemory(key, npub, { ...next, scope: "pi" }, "migrate", doc)).toThrow(/unverified/);
    expect(() => encryptMemory(key, npub, next, "write", null)).toThrow(/unverified/);
    for (const operation of ["reset", "migrate"] as const)
      expect(
        decryptMemory(key, npub, { ...next, content: encryptMemory(key, npub, next, operation, null) }).content,
      ).toBeNull();
  });
  it("previews before enabling and does not re-enable readable sync after failed setup or restart", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "sync-privacy-"));
    const config = { stateDir, origin: "https://example.com", npub, nsec, profileName: "test" };
    const client = {
      requireEncryptedHotSync: vi.fn().mockRejectedValue(new Error("lost response")),
      hotSyncCapabilities: vi.fn().mockResolvedValue({ enabled: true, version: 2 }),
      writeHotSync: vi.fn(),
      listHotSync: vi.fn(),
    };
    const profile = { apiBase: config.origin + "/v1/", npub };
    try {
      const manager = new HotSyncManager(config, client as unknown as HostedOnlyBotsClient);
      expect(await manager.enableEncryption(false)).toMatchObject({
        confirmed: false,
        keys: expect.stringContaining("Back up"),
      });
      expect(client.requireEncryptedHotSync).not.toHaveBeenCalled();
      expect(encryptedHotSyncRequired(stateDir, profile)).toBe(false);
      await expect(manager.enableEncryption(true)).rejects.toThrow(/No privacy setting changed/);
      expect(encryptedHotSyncRequired(stateDir, profile)).toBe(false);
      expect(client.requireEncryptedHotSync).not.toHaveBeenCalled();
      client.hotSyncCapabilities.mockResolvedValueOnce({enabled: true, version: 2, encryption: "available"});
      await expect(manager.enableEncryption(true)).rejects.toThrow(/Local work is preserved/);
      expect(encryptedHotSyncRequired(stateDir, profile)).toBe(true);
      expect(encryptedHotSyncRequired(stateDir, { ...profile, apiBase: "https://different.example.com" })).toBe(
        false,
      );
      await manager.stop();
      const restarted = new HotSyncManager(config, client as unknown as HostedOnlyBotsClient);
      await expect(restarted.flush()).rejects.toThrow(/encryption_setup_incomplete/);
      expect(restarted.status()).toMatchObject({ encryption: "encryption_required", state: "needs_attention" });
      expect(client.writeHotSync).not.toHaveBeenCalled();
      expect(client.listHotSync).not.toHaveBeenCalled();
      await restarted.stop();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
  it("binds the response to the requested namespace and scope before accepting a reset", async () => {
    const client = new HostedOnlyBotsClient({ apiBase:"https://example.com",npub,nsec,encryptedHotSync:()=>true });
    const transport = client as any;
    vi.spyOn(transport,"ensureSession").mockResolvedValue(undefined);
    const request = vi.spyOn(transport,"request");
    const reset = { ...next,content:encryptMemory(key,npub,next,"reset",null) };
    for (const data of [reset,{ ...next,epoch:0,revision:0,content:null }]) {
      request.mockResolvedValue({status:200,data});
      await expect(client.readHotSync(next.namespace,"other")).rejects.toThrow(/Unexpected hot-sync scope/);
      await expect(client.readHotSync("other",next.scope)).rejects.toThrow(/Unexpected hot-sync scope/);
    }
  });

  it("passes backup confirmation only for the explicit flag", async () => {
    const invoke = vi.spyOn(LocalRuntimeClient.prototype, "hotSyncControl").mockResolvedValue({});
    try {
      await memoryFromCli(["sync", "encrypt", "--profile", "work"]);
      await memoryFromCli(["sync", "encrypt", "--profile", "work", "--confirm-key-backup"]);
      expect(invoke.mock.calls.map(([request]) => request)).toEqual(
        [false, true].map((confirmed) => ({ action: "encrypt", profileName: "work", confirmed })),
      );
      await expect(memoryFromCli(["sync", "encrypt", "--confirm-key-backup", "false"])).rejects.toThrow(/Usage/);
    } finally {
      invoke.mockRestore();
    }
  });
});
