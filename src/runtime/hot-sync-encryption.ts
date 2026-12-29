import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1";
import { nip19 } from "nostr-tools";
import {
  HOT_SYNC_MAX_BYTES,
  hotSyncCounter,
  hotSyncName,
  type HotSyncEnvelope,
  type HotSyncSnapshot,
} from "../protocol/hot-sync";
import { verifyHotSync } from "./hot-sync-signing";

export const ENCRYPTED_HOT_SYNC = 3;
const VERSION = "crosshead_encrypted_memory_v1";
type Operation = "write" | "reset" | "migrate";
type Boundary = Omit<HotSyncSnapshot, "content">;
export type EncryptedMemory = {
  version: typeof VERSION;
  operation: Operation;
  nonce: string;
  ciphertext: string;
  tag: string;
  signature: string;
};
export type EncryptedSnapshot = Boundary & { content: EncryptedMemory | null };

function digest(values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest();
}

export function signEncryptionChoice(secret: Uint8Array, npub: string) {
  const hash = digest(["crosshead_enable_encrypted_hot_sync_v1", npub]);
  return Buffer.from(schnorr.sign(hash, secret)).toString("hex");
}

function parameters(secret: Uint8Array, npub: string, b: Boundary, operation: Operation) {
  if (
    nip19.npubEncode(Buffer.from(schnorr.getPublicKey(secret)).toString("hex")) !== npub ||
    !hotSyncName(b.namespace) ||
    !hotSyncName(b.scope) ||
    !hotSyncCounter(b.epoch) ||
    !hotSyncCounter(b.revision) ||
    b.revision === 0 ||
    !["write", "reset", "migrate"].includes(operation)
  )
    throw new Error("Invalid encrypted hot-sync boundary or profile key");
  const fields = [VERSION, npub, b.namespace, b.scope, b.epoch, b.revision, operation];
  const aad = Buffer.from(JSON.stringify(fields));
  // Domain separation from authentication, mail and other scopes. Concurrent writers at
  // the same revision always choose independent random 96-bit GCM nonces.
  const key = Buffer.from(hkdfSync("sha256", secret, Buffer.from(VERSION), aad, 32));
  return { fields, aad, key };
}

export function encryptMemory(
  secret: Uint8Array,
  npub: string,
  next: Boundary,
  operation: Operation,
  content: HotSyncEnvelope | null,
): EncryptedMemory {
  const { fields, aad, key } = parameters(secret, npub, next, operation);
  if (
    content === null
      ? operation === "write"
      : operation === "reset" || !verifyHotSync(content, npub, next.namespace, next.scope, next.epoch)
  )
    throw new Error("Cannot encrypt an unverified memory document");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(content), "utf8"), cipher.final()]).toString(
    "base64",
  );
  const tag = cipher.getAuthTag().toString("base64");
  const iv = nonce.toString("base64");
  const signature = Buffer.from(schnorr.sign(digest([...fields, iv, ciphertext, tag]), secret)).toString("hex");
  return { version: VERSION, operation, nonce: iv, ciphertext, tag, signature };
}

export function decryptMemory(secret: Uint8Array, npub: string, row: EncryptedSnapshot): HotSyncSnapshot {
  try {
    if (row.content === null && row.epoch === 0 && row.revision === 0) return { ...row, content: null };
    const box = row.content;
    if (
      !box ||
      box.version !== VERSION ||
      typeof box.nonce !== "string" ||
      typeof box.tag !== "string" ||
      typeof box.ciphertext !== "string" ||
      box.ciphertext.length > Math.ceil(HOT_SYNC_MAX_BYTES / 3) * 4 ||
      typeof box.signature !== "string" ||
      !/^[0-9a-f]{128}$/.test(box.signature)
    )
      throw new Error();
    const { fields, aad, key } = parameters(secret, npub, row, box.operation);
    const hash = digest([...fields, box.nonce, box.ciphertext, box.tag]);
    if (!schnorr.verify(box.signature, hash, schnorr.getPublicKey(secret))) throw new Error();
    const iv = Buffer.from(box.nonce, "base64"),
      tag = Buffer.from(box.tag, "base64");
    if (iv.length !== 12 || tag.length !== 16) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const content = JSON.parse(
      Buffer.concat([decipher.update(box.ciphertext, "base64"), decipher.final()]).toString("utf8"),
    );
    if (
      content === null
        ? box.operation === "write"
        : box.operation === "reset" || !verifyHotSync(content, npub, row.namespace, row.scope, row.epoch)
    )
      throw new Error();
    return { ...row, content };
  } catch {
    throw new Error(
      "Encrypted memory could not be verified. Check the original profile key and migration status. Local work is preserved.",
    );
  }
}
