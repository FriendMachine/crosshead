import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { finishedTurns, isPersonRequest } from "../../src/runtime/finished-requests";
import { HostedOnlyBotsClient, HostedOnlyBotsRequestError } from "../../src/runtime/hosted-client";
import { setupRuntimeProfile } from "../../src/runtime/local-runtime";
import { lifecycleEventsFile, loadProfile, resolveRuntimePaths, saveProfile } from "../../src/runtime/runtime-persistence";
import { backfillFinishedRequests, prepareUsageSync, recordTokenUsageHook, setUsageEnabled, setUsageSync } from "../../src/runtime/token-usage";
import { syncTokenUsage } from "../../src/runtime/token-usage-sync";

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const setup = async (enabled = Date.now()) => {
	const root = mkdtempSync(path.join(tmpdir(), "finished-")); roots.push(root);
	const home = path.join(root, "runtime"), paths = resolveRuntimePaths(home), transcript = path.join(root, "t.jsonl");
	const key = generateSecretKey();
	await setupRuntimeProfile({ home, profileName: "default", npub: nip19.npubEncode(getPublicKey(key)), nsec: nip19.nsecEncode(key), apiBase: "http://127.0.0.1:0" });
	writeFileSync(transcript, "");
	const profile = { ...loadProfile(paths, "default")!, apiBase: "https://crosshead.sh" };
	vi.useFakeTimers({ now: enabled, toFake: ["Date"] });
	await setUsageEnabled(paths, profile, true);
	await setUsageSync(paths, profile, true);
	const hook = (phase: "start" | "stop", prompt?: string, session = "s") => {
		vi.setSystemTime(Date.now() + 1_000);
		return recordTokenUsageHook({ phase, prompt, paths, profileName: "default", host: "claude-code", hostHome: root, workspace: "w", session, file: transcript });
	};
	const counts = async () => (await prepareUsageSync(paths, profile, Date.now(), true))!.snapshot.requests;
	return { paths, profile, hook, counts };
};

describe("finished requests", () => {
	it("recognizes what a person typed", () => {
		for (const typed of ["fix the retry bug", "ok", `see this <pasted_content id="1">${"x".repeat(5_000)}</pasted_content id="1">`]) expect(isPersonRequest(typed)).toBe(true);
		for (const other of [undefined, null, " ", "<task-notification> done", "[SYSTEM NOTIFICATION] x", "You are a careful reviewer.", "Review the diff below", "x".repeat(1_501)]) expect(isPersonRequest(other)).toBe(false);
	});

	it("counts one finished request per turn, however many messages steered it", async () => {
		const { hook, counts } = await setup(Date.parse("2026-02-02T10:00:00Z"));
		await hook("start", "fix the bug"); await hook("start", "and add a test"); await hook("stop");
		await hook("start", "<task-notification> done"); await hook("stop");
		await hook("start", "never finished", "other");
		expect(await counts()).toEqual([{ day: "2026-02-02", harness: "claude-code", finished: 1 }]);
		await hook("start", "ship it"); await hook("stop"); await hook("stop");
		expect(await counts()).toEqual([{ day: "2026-02-02", harness: "claude-code", finished: 2 }]);
	});

	it("fills in earlier days once, without double counting or reaching past when counting was turned on", async () => {
		const start = Date.parse("2026-02-02T10:00:00Z"), minute = 60_000;
		const { paths, profile, hook, counts } = await setup(start);
		const event = (type: string, at: number, goal: string | null, extra = {}) => JSON.stringify({ type, runtime: "claude-code", profileName: "default", sessionId: "[redacted]", turnId: "t1", occurredAt: new Date(at).toISOString(), payload: { goal }, ...extra });
		mkdirSync(path.dirname(lifecycleEventsFile(paths)), { recursive: true });
		writeFileSync(lifecycleEventsFile(paths), [
			event("turn.started", start - 2 * minute, "before counting"), event("turn.completed", start - minute, null),
			event("turn.started", start + minute, "first"), event("turn.completed", start + 2 * minute, null),
			event("turn.started", start + 3 * minute, "<task-notification>", { turnId: "auto" }), event("turn.completed", start + 4 * minute, null, { turnId: "auto" }),
			// Two sessions at once, one steered mid-turn, and one that was interrupted.
			event("turn.started", start + 10 * minute, "second", { turnId: "t2" }), event("turn.started", start + 11 * minute, "third", { turnId: "t3" }), event("turn.started", start + 12 * minute, "interrupted", { turnId: "t4" }),
			event("turn.started", start + 13 * minute, "and also", { turnId: "t2" }), event("turn.completed", start + 14 * minute, null, { turnId: "t2" }), event("turn.completed", start + 15 * minute, null, { turnId: "t3" }),
			event("turn.started", start + 5 * minute, "someone else's", { profileName: "other" }), event("turn.completed", start + 6 * minute, null, { profileName: "other" }),
			'{"type":"turn.started", broken', event("turn.started", start + 60 * minute, "live", { turnId: "live" }), event("turn.completed", start + 61 * minute, null, { turnId: "live" }),
		].join("\n"));
		vi.setSystemTime(start + 59 * minute);
		await hook("start", "live"); await hook("stop");
		vi.setSystemTime(start + 90 * minute);
		await backfillFinishedRequests(paths, profile, Date.now());
		await backfillFinishedRequests(paths, profile, Date.now());
		expect(await counts()).toEqual([{ day: "2026-02-02", harness: "claude-code", finished: 4 }]);
		expect(await finishedTurns(path.join(paths.home, "missing.jsonl"))).toEqual([]);
	});

	it("still sends token totals to a server that doesn't accept request counts", async () => {
		const { paths, profile, hook } = await setup();
		await hook("start", "fix the bug"); await hook("stop");
		vi.spyOn(HostedOnlyBotsClient.prototype, "ensureSession").mockResolvedValue({ npub: profile.npub, audience: "https://crosshead.sh", sessionToken: "t", expiresAt: new Date(Date.now() + 1e7).toISOString(), scopes: [] } as never);
		saveProfile(paths, profile);
		const put = vi.spyOn(HostedOnlyBotsClient.prototype, "putTokenUsage").mockRejectedValueOnce(new HostedOnlyBotsRequestError({ status: 400, code: "bad_request", message: "old" })).mockResolvedValue({ stored: true });
		expect(await syncTokenUsage(paths, profile, true)).toBe(true);
		expect(put.mock.calls.map(([snapshot]) => "requests" in snapshot)).toEqual([true, false]);
		expect(await syncTokenUsage(paths, profile)).toBe(true);
		expect("requests" in put.mock.calls.at(-1)![0]).toBe(true);
		expect(await syncTokenUsage(paths, profile)).toBe(false);
	});
});
