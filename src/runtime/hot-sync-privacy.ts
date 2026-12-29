import { statSync } from "node:fs";
import path from "node:path";
import { hotSyncTenantDirectory, writeHotSyncState } from "./hot-sync-replica";

// One persistent floor across profile aliases, API base spellings and process restarts.
// The local runtime never removes it, even after a timeout or a server rollback.
function marker(stateDir: string, apiBase: string, npub: string) {
  const url = new URL(apiBase);
  const origin = url.origin + url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return path.join(hotSyncTenantDirectory(stateDir, origin, npub), "encryption.json");
}
export function encryptedHotSyncRequired(stateDir: string, profile: { apiBase: string; npub: string }): boolean {
  return !!statSync(marker(stateDir, profile.apiBase, profile.npub), { throwIfNoEntry: false });
}
export function pinEncryptedHotSync(stateDir: string, apiBase: string, npub: string) {
  const file = marker(stateDir, apiBase, npub);
  if (!statSync(file, { throwIfNoEntry: false })) writeHotSyncState(file, { version: 1, required: true });
}
