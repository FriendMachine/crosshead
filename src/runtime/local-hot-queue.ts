import path from "path";
import { captureScope } from "./dream-capture";
import { parseJsonFile, type RuntimePaths } from "./runtime-persistence";
import { loadEffectiveContinuityGovernorState } from "./runtime-status";
import { workspaceHotScope } from "./workspace-hot-memory";
import type { RuntimeProfile } from "./local-runtime";

type Entry = Record<string, unknown>;
const updatedAt = (content: unknown): number => {
	try { return Date.parse((JSON.parse(String(content)) as { updatedAt?: string }).updatedAt ?? "") || 0; } catch { return 0; }
};

type Owner = Parameters<typeof captureScope>[0];

/**
 * Local memory plus the writes still queued for it. A finished turn waits briefly before it is
 * written, and another tool can open in that moment. Reads only: the daemon still does the writing.
 */
export const withQueuedHotWrites = (snapshot: Entry, paths: RuntimePaths, profile: RuntimeProfile): Entry => {
	const queue = parseJsonFile<{ items?: unknown }>(path.join(paths.state, "queue.json"), {});
	return Array.isArray(queue.items) && queue.items.length
		? overlayHotWrites(snapshot, queue.items, profile, () => loadEffectiveContinuityGovernorState(paths).governorState) : snapshot;
};

/** The same view for the daemon, which already holds the queue and the policy. */
export const overlayHotWrites = (snapshot: Entry, items: readonly any[], profile: Owner,
	policy: () => { paused: boolean; memoryScope: { includeHotMemory: boolean } }): Entry => {
	if (profile.memoryMode === "off") return snapshot;
	const queued = items.filter(item => item?.kind === "hot_write" && item.profileName === profile.name && item.payload?.hotState &&
		(!item.identityScope || item.identityScope === captureScope(profile, item.workspaceId ?? ""))) as Array<{ workspaceId?: string | null; payload: { scope?: string; hotState: Entry } }>;
	if (!queued.length) return snapshot;
	const governor = policy();
	if (governor.paused || !governor.memoryScope.includeHotMemory) return snapshot;
	const scopes: Entry[] | null = Array.isArray(snapshot.scopes) ? [...snapshot.scopes as Entry[]] : null;
	let single = snapshot;
	for (const { workspaceId, payload } of queued) {
		const content = JSON.stringify(payload.hotState, null, 2);
		// Both places the daemon will write it.
		for (const scope of new Set([workspaceHotScope(payload.scope, workspaceId ?? null), payload.scope])) {
			if (!scope) continue;
			if (!scopes) {
				if (single.scope === scope && updatedAt(single.content) <= updatedAt(content)) single = { ...single, content };
				continue;
			}
			const at = scopes.findIndex(entry => entry.scope === scope);
			if (at < 0) scopes.push({ scope, content });
			else if (updatedAt(scopes[at]!.content) <= updatedAt(content)) scopes[at] = { ...scopes[at], content };
		}
	}
	return scopes ? { ...snapshot, scopes } : single;
};
