import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { HostRuntimeAdapterBase, type HostAdapterIdentity } from "../../src/runtime/host-adapter-base";
import { RuntimeLifecycleManager } from "../../src/runtime/lifecycle-engine";
import { getHotSyncManager, stopHotSyncManagers } from "../../src/runtime/hot-sync-manager";
import { buildContinuityGovernorState } from "../../src/runtime/continuity-governor";
import { buildDefaultContinuityPolicy } from "../../src/runtime/continuity-policy";
import { HOT_REQUEST_ONLY, inProgressSummary, isRequestOnly, readProgressSummary, renderHotCheckpoints, selectHotCheckpoints, updateHotCheckpoints, type HotContinuityCheckpoint } from "../../src/runtime/hot-continuity";
import { editedFiles, readLastAssistantMessage, readTurnNotes } from "../../src/runtime/hook-transcript";
import { retainHotSync } from "../../src/runtime/hot-sync-replica";
import { isNotificationPrompt } from "../../src/runtime/finished-requests";
import { readLocalHotMemory } from "../../src/runtime/local-hot-memory";
import type { LocalRuntimeClient } from "../../src/runtime/local-client";

// A usage limit ends a turn with no final response. Claude Code reports it as StopFailure and
// Codex reports nothing, so everything the next tool needs has to be saved before that.

const homes: string[] = [], managers: RuntimeLifecycleManager[] = [];
const temp = (): string => { const dir = mkdtempSync(path.join(os.tmpdir(), "xhd-limit-")); homes.push(dir); return dir; };
afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.stop();
	for (const home of homes.splice(0)) { await stopHotSyncManagers(home); rmSync(home, { recursive: true, force: true }); }
	vi.unstubAllEnvs(); vi.unstubAllGlobals();
});

const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const entry = (over: Partial<HotContinuityCheckpoint>): HotContinuityCheckpoint => ({
	runtime: "claude-code", workspaceId: "repo:/p", sessionId: "s1", turnId: "t1", goal: "Fix the parser", summary: "The parser drops tabs.", occurredAt: at(5), ...over,
});
const request = (over: Partial<HotContinuityCheckpoint>) => entry({ summary: HOT_REQUEST_ONLY, ...over });
const snapshot = (entries: HotContinuityCheckpoint[]) => ({ continuityCheckpoints: entries });

describe("a request saved before any work", () => {
	it("is replaced by the turn's own result, and never replaces it", () => {
		const started = updateHotCheckpoints([], request({}));
		const done = updateHotCheckpoints(started, entry({ occurredAt: at(1) }));
		expect(done.map(e => e.summary)).toEqual(["The parser drops tabs."]);
		// A message typed mid-turn can arrive with the same turn id.
		expect(updateHotCheckpoints(done, request({ occurredAt: at(0) }))).toEqual(done);
	});
	it("does not hide evidence recorded earlier for the same words", () => {
		const sources = [{ source: "spec.md", text: "Tabs are significant.", sha256: "", truncated: false }];
		const first = updateHotCheckpoints([], entry({ goal: "continue", evidence: { version: 1, sources, coverage: "bounded", omitted: 0 } }));
		const again = updateHotCheckpoints(updateHotCheckpoints(first, request({ goal: "continue", turnId: "t2" })), entry({ goal: "continue", turnId: "t2", summary: "Done." }));
		expect(again.at(-1)!.evidence?.sources[0]?.text).toBe("Tabs are significant.");
	});
	it("survives a retry until that session finishes a turn, and another session never drops it", () => {
		const open = updateHotCheckpoints([], request({}));
		const retried = updateHotCheckpoints(open, entry({ turnId: "t2", goal: "continue", summary: inProgressSummary({ notes: ["Reading."], files: [] }) }));
		expect(retried.map(e => e.goal)).toEqual(["Fix the parser"]);
		expect(updateHotCheckpoints(open, entry({ sessionId: "s2", turnId: "x" })).some(isRequestOnly)).toBe(true);
		expect(updateHotCheckpoints(retried, entry({ turnId: "t3", occurredAt: at(1) })).some(isRequestOnly)).toBe(false);
	});
	it("neither displaces findings nor is displaced by them when history is full", () => {
		let entries = updateHotCheckpoints([], request({ sessionId: "stuck", occurredAt: at(61) }));
		for (let i = 0; i < 12; i++) entries = updateHotCheckpoints(entries, entry({ sessionId: `s${i}`, turnId: `t${i}`, goal: `Task ${i}`, summary: `Finding ${i}`, occurredAt: at(60 - i) }));
		for (let i = 0; i < 4; i++) entries = updateHotCheckpoints(entries, request({ sessionId: `w${i}`, turnId: `w${i}`, goal: `Waiting ${i}`, occurredAt: at(9 - i) }));
		expect(entries.filter(e => !isRequestOnly(e))).toHaveLength(12);
		expect(entries.filter(isRequestOnly).map(e => e.goal)).toEqual(["Waiting 2", "Waiting 3"]);
	});
	it("does the same in the synced document, even beside a finding near its size limit", () => {
		const row = (id: string, e: HotContinuityCheckpoint) => ({ ...e, id, deviceId: "d", workspaceId: "w", sessionId: e.sessionId!, turnId: e.turnId! });
		const document = { version: 1, namespace: "n", scope: "ws-codex-1", epoch: 0, checkpoints: [
			row("big", entry({ summary: "x".repeat(28_000), occurredAt: at(20) })), row("ask", request({ sessionId: "s2", goal: "y".repeat(6000), occurredAt: at(1) })),
			...[2, 3, 4].map(n => row(`old${n}`, request({ sessionId: `o${n}`, occurredAt: at(n * 10) }))) ] } as never;
		expect(retainHotSync(document).checkpoints.map(c => c.id)).toEqual(["ask", "big", "old2"]);
	});
});

describe("offering unfinished work to the next session", () => {
	const finding = entry({ sessionId: "old", turnId: "old", goal: "Write the lexer", summary: "The lexer is done.", occurredAt: at(30) });
	const offered = (entries: HotContinuityCheckpoint[], goal: string, sessionId = "new") => selectHotCheckpoints(snapshot(entries), goal, "repo:/p", { sessionId }).map(e => e.goal);
	it("puts it before the finding a first prompt would get anyway, and leaves later prompts alone", () => {
		const saved = [finding, request({ occurredAt: at(2) })];
		expect(offered(saved, "continue")).toEqual(["Fix the parser", "Write the lexer"]);
		expect(selectHotCheckpoints(snapshot(saved), "continue", "repo:/p").map(e => e.goal)).toEqual(["Write the lexer"]);
	});
	it("keeps the original request through retries, before and after tools ran", () => {
		const asked = request({ goal: "Fix retries. Do not change the public API.", occurredAt: at(4) });
		const working = entry({ turnId: "t2", goal: "continue", summary: inProgressSummary({ notes: ["Read the policy."], files: [] }), occurredAt: at(3) });
		const again = request({ turnId: "t3", goal: "keep going", occurredAt: at(2) });
		const [first] = selectHotCheckpoints(snapshot([asked, working, again]), "continue", "repo:/p", { sessionId: "new" });
		expect(first!.goal).toBe("Fix retries. Do not change the public API.");
		expect(first!.summary).toContain("Read the policy.");
	});
	it("still offers it when another session finished something since", () => {
		const other = entry({ sessionId: "busy", turnId: "b", goal: "Update the docs, then continue", summary: "Docs updated.", occurredAt: at(1) });
		expect(offered([request({ occurredAt: at(5) }), other], "continue")[0]).toBe("Fix the parser");
		expect(offered([request({ occurredAt: at(5) }), other], "finish the parser")[0]).toBe("Fix the parser");
		expect(offered([request({ occurredAt: at(5) }), other], "Add a logo")).not.toContain("Fix the parser");
	});
	it("ignores its own session, old requests, and a session that has since finished a turn", () => {
		expect(offered([request({})], "continue", "s1")).toEqual([]);
		expect(offered([request({ occurredAt: at(8 * 24 * 60) })], "continue")).toEqual([]);
		expect(offered([entry({ summary: inProgressSummary({ notes: [], files: ["old.ts"] }), occurredAt: at(9) }), entry({ turnId: "t2", goal: "Something else", occurredAt: at(3) })], "continue")).toEqual(["Something else"]);
	});
	it("says when it was saved and that the session may still be running", () => {
		const when = at(2);
		expect(renderHotCheckpoints(selectHotCheckpoints(snapshot([request({ occurredAt: when })]), "continue", "repo:/p", {}))).toContain(`Unfinished when last saved at ${when}. That session may still be running.`);
	});
});

describe("a task interrupted more than once", () => {
	const sources = (name: string, text: string) => ({ version: 1 as const, coverage: "bounded" as const, omitted: 0, sources: [{ source: name, text, sha256: "", truncated: false }] });
	const task = "Fix retries. Do not change the public API.";
	const run = (steps: Array<Partial<HotContinuityCheckpoint>>) => steps.reduce<HotContinuityCheckpoint[]>((entries, step, i) => updateHotCheckpoints(entries, entry({ occurredAt: at(30 - i), ...step })), []);
	it("keeps the task through any number of retries that got nowhere", () => {
		const entries = run([task, "continue", "keep going", "continue", "please resume", "continue"].map((goal, i) => ({ turnId: `t${i}`, goal, summary: HOT_REQUEST_ONLY })));
		expect(entries).toHaveLength(1);
		expect(entries[0]!.goal.startsWith(task)).toBe(true);
	});
	it("keeps the edits, notes and sources of every attempt", () => {
		const work = (turnId: string, goal: string, name: string) => [{ turnId, goal, summary: HOT_REQUEST_ONLY },
			{ turnId, goal, summary: inProgressSummary({ notes: [`Changed ${name}.`], files: [name] }), evidence: sources(`spec-${name}`, `Rules for ${name}`) }];
		const entries = run([...work("t1", task, "x.ts"), ...work("t2", "continue", "y.ts"), { turnId: "t3", goal: "continue", summary: HOT_REQUEST_ONLY }]);
		const [offered, ...rest] = selectHotCheckpoints(snapshot(entries), "continue", "repo:/p", { sessionId: "new" });
		expect(rest).toEqual([]);
		expect(offered!.goal.startsWith(task)).toBe(true);
		expect(readProgressSummary(offered!.summary)).toEqual({ notes: ["Changed x.ts.", "Changed y.ts."], files: ["x.ts", "y.ts"] });
		expect(offered!.evidence!.sources.map(s => s.source).sort()).toEqual(["spec-x.ts", "spec-y.ts"]);
		const finished = updateHotCheckpoints(entries, entry({ turnId: "t3", goal: "continue", summary: "All done.", occurredAt: at(1) }));
		expect(finished.map(e => [e.goal.startsWith(task), e.summary])).toEqual([[true, "All done."]]);
	});
	it("keeps what a retry added, however small, through later bare retries and an edit", () => {
		for (const added of ["continue, but DO NOT deploy", "continue, no PR", "ok keep going but use v2", "continue with Go", "continue, go with A", "continue, can't work on that"]) for (const long of ["Fix auth", "y".repeat(5992)]) {
			const goals = [long, added, "keep going", "continue"].map((goal, i) => ({ turnId: `t${i}`, goal, summary: HOT_REQUEST_ONLY }));
			const [record, ...rest] = run([...goals, { turnId: "t3", goal: "continue", summary: inProgressSummary({ notes: [], files: ["a.ts"] }) }]);
			expect(rest).toEqual([]);
			expect(record!.goal).toBe(`${long}\n\n[next message]\n${added}`);
		}
	});
	it("treats only complete stock phrases as adding nothing", () => {
		for (const bare of ["continue", "Continue.", "please continue", "ok, keep going!", "carry on with it", "continue from where you left off", "pick it back up", "finish the job", "just finish it please"])
			expect([bare, run([{ goal: "Fix auth", summary: HOT_REQUEST_ONLY }, { turnId: "t2", goal: bare, summary: HOT_REQUEST_ONLY }]).map(e => e.goal)]).toEqual([bare, ["Fix auth"]]);
	});
	it("ends with the user's last word when they change their mind and back", () => {
		const said = ["Fix auth", "continue, no PR", "continue, open a PR", "continue, no PR"];
		const [record] = run([...said.map((goal, i) => ({ turnId: `t${i}`, goal, summary: HOT_REQUEST_ONLY })), { turnId: "t3", goal: said[3]!, summary: inProgressSummary({ notes: [], files: ["a.ts"] }) }]);
		expect(record!.goal.split("\n\n[next message]\n")).toEqual(["Fix auth", "continue, open a PR", "continue, no PR"]);
		const again = run(["Fix auth, no PR", "continue, open a PR", "Fix auth, no PR", "continue"].map((goal, i) => ({ turnId: `t${i}`, goal, summary: HOT_REQUEST_ONLY })));
		expect(again.at(-1)!.goal.endsWith("Fix auth, no PR")).toBe(true);
		const restated = run(["continue, no PR", "continue, open a PR", "continue, no PR", "continue"].map((goal, i) => ({ turnId: `t${i}`, goal, summary: HOT_REQUEST_ONLY })));
		expect(restated[0]!.goal.split("\n\n[next message]\n")).toEqual(["continue, no PR", "continue, open a PR", "continue, no PR"]);
	});
	it("takes a message typed while the agent works as the user's latest word", () => {
		const progress = (n: number) => ({ summary: inProgressSummary({ notes: [], files: [`f${n}.ts`] }) });
		const said = (goal: string) => ({ goal, summary: HOT_REQUEST_ONLY });
		const [a, b] = ["Fix auth, no PR", "Open a PR"];
		const steps = [said(a), { goal: a, ...progress(1) }, said(b), { goal: b, ...progress(2) }, said(a), { goal: a, ...progress(3) }];
		const working = run(steps);
		expect(working).toHaveLength(1);
		expect(working[0]!.goal.split("\n\n[next message]\n")).toEqual([a, b, a]);
		expect(readProgressSummary(working[0]!.summary).files).toEqual(["f1.ts", "f2.ts", "f3.ts"]);
		expect(run([...steps, { goal: a, summary: "Done." }])[0]!.goal.endsWith(a)).toBe(true);
		// A limit right after the message, before anything else is saved.
		expect(run([...steps.slice(0, 2), said("Do not deploy")])[0]!.goal).toContain("Do not deploy");
		const done = run([said(a), { goal: a, summary: "Done." }]);
		expect(updateHotCheckpoints(done, request({ goal: "late" }))).toEqual(done);
	});
	it("finds the task by the file it edited", () => {
		const step = (turnId: string, goal: string, file: string) => ({ turnId, goal, summary: inProgressSummary({ notes: [], files: [file] }) });
		const [offered] = selectHotCheckpoints(snapshot(run([step("t1", "Fix invoices. Do not deploy.", "billing.ts"), step("t2", "Investigate cache", "cache.ts")])), "continue billing", "repo:/p", {});
		expect(offered!.goal.startsWith("Fix invoices. Do not deploy.")).toBe(true);
	});
	it("puts the task asked for first, so long ones beside it cannot hide it", () => {
		const step = (turnId: string, goal: string, file: string) => ({ turnId, goal, summary: inProgressSummary({ notes: [], files: [file] }) });
		const done = [1, 2].map(n => entry({ sessionId: `done${n}`, turnId: `done${n}`, goal: `Billing report ${n}`, summary: `Billing report ${n} written.`, occurredAt: at(90 + n) }));
		const entries = [...done, ...run([step("t1", `Investigate cache. ${"c".repeat(5500)}`, "cache.ts"), step("t2", `Tune search. ${"s".repeat(5500)}`, "search.ts"), step("t3", "Fix billing. Do not deploy.", "bill.ts")])];
		const brief = renderHotCheckpoints(selectHotCheckpoints(snapshot(entries), "continue billing", "repo:/p", {}), 80_000);
		for (const text of ["Fix billing. Do not deploy.", "Investigate cache.", "Tune search.", "bill.ts"]) expect(brief).toContain(text);
		expect(brief.indexOf("Fix billing")).toBeLessThan(brief.indexOf("Tune search."));
	});
	it("keeps every message when they fit, and shortens only the long one when they do not", () => {
		const parts = (goal: string) => goal.split("\n\n[next message]\n");
		const said = (goal: string) => ({ goal, summary: HOT_REQUEST_ONLY });
		const spec = `Fix billing and deploy. ${"s".repeat(5476)}`;
		const fits = [spec, "Do not deploy.", "l".repeat(3450)];
		expect(parts(run(fits.map(said))[0]!.goal)).toEqual(fits);
		for (const log of ["l".repeat(3500), "l".repeat(4200), "l".repeat(20_000)]) for (const order of [["Do not deploy.", log], [log, "Do not deploy."], [log, "No PR.", `x${log}`, "Do not deploy."]]) {
			const steps = [spec, ...order].map(said);
			const [record] = run([...steps, { goal: order.at(-1)!, summary: inProgressSummary({ notes: [], files: ["a.ts"] }) }]);
			const kept = parts(record!.goal);
			expect(record!.goal.length).toBeLessThanOrEqual(9000);
			expect(kept[0]).toBe(spec);
			expect(kept).toHaveLength(order.length + 1);
			for (const [i, text] of order.entries()) if (text.length < 100) expect(kept[i + 1]).toBe(text); else expect(kept[i + 1]).toMatch(/^x?l{500,}\n\[(message shortened|request incomplete)\]/);
		}
	});
	it("marks what it had to leave out", () => {
		const more = Array.from({ length: 60 }, (_, n) => `continue ${`more${n} `.repeat(80)}`.slice(0, 480));
		const [record] = run(["Fix auth", ...more].map((goal, i) => ({ turnId: `t${i}`, goal, summary: HOT_REQUEST_ONLY })));
		expect(record!.goal.startsWith("Fix auth\n\n[an earlier message was left out]")).toBe(true);
		expect(record!.goal.match(/left out/g)).toHaveLength(1);
		expect(record!.goal).toContain("more59");
		expect(record!.goal.length).toBeLessThanOrEqual(9000);
		const huge = run([{ goal: "z".repeat(9000), summary: HOT_REQUEST_ONLY }, { turnId: "t2", goal: "continue", summary: HOT_REQUEST_ONLY }])[0]!;
		expect(huge.goal).toMatch(/\[request incomplete\]$/);
		expect(renderHotCheckpoints([{ ...huge, goalTruncated: undefined }], 40_000).match(/request incomplete/g)).toHaveLength(1);
	});
	it("does not let a late report about a turn take over the one that carried it on", () => {
		const a = { turnId: "a", goal: "continue billing", startedAt: at(9) }, b = { turnId: "b", goal: "continue, do not deploy" };
		const file = (name: string) => inProgressSummary({ notes: [], files: [name] });
		const entries = run([{ ...a, summary: HOT_REQUEST_ONLY, occurredAt: at(9) }, { ...a, summary: file("first.ts"), occurredAt: at(8) }, { ...b, summary: HOT_REQUEST_ONLY, occurredAt: at(7) }, { ...b, summary: file("second.ts"), occurredAt: at(6) }, { ...a, summary: "First change done.", occurredAt: at(5) }]);
		const [offered] = selectHotCheckpoints(snapshot(entries), "continue billing", "repo:/p", {});
		expect(offered!.goal).toBe("continue billing\n\n[next message]\ncontinue, do not deploy");
		expect(readProgressSummary(offered!.summary).files).toEqual(["first.ts", "second.ts"]);
	});
	it("tells the next session every interrupted task, including the one it asked for", () => {
		const step = (turnId: string, goal: string, file?: string) => ({ turnId, goal, summary: file ? inProgressSummary({ notes: [], files: [file] }) : HOT_REQUEST_ONLY });
		const entries = run([step("t1", "Investigate cache misses", "cache.ts"), step("t2", "Fix billing. Do not deploy.", "bill.ts"), step("t3", "continue"), step("t4", "keep going")]);
		const brief = renderHotCheckpoints(selectHotCheckpoints(snapshot(entries), "continue billing", "repo:/p", {}), 40_000);
		for (const text of ["Investigate cache misses", "Fix billing. Do not deploy.", "cache.ts", "bill.ts"]) expect(brief).toContain(text);
	});
	it("does not let a late or repeated completion answer a newer request", () => {
		const a = { turnId: "a", goal: "Task A" }, b = { turnId: "b", goal: "Task B", summary: HOT_REQUEST_ONLY };
		const late = run([{ ...a, summary: HOT_REQUEST_ONLY, occurredAt: at(9) }, { ...b, occurredAt: at(5) }, { ...a, summary: "A done.", occurredAt: at(6) }]);
		expect(late.map(e => e.goal)).toContain("Task B");
		const again = updateHotCheckpoints(late, entry({ ...a, summary: "A done again.", occurredAt: at(1) }));
		expect(selectHotCheckpoints(snapshot(again), "continue", "repo:/p", {})[0]!.goal).toBe("Task B");
	});
	it("still offers newer work that has progress after a late completion", () => {
		const a = { turnId: "a", goal: "Task A", startedAt: at(9) };
		const entries = run([{ ...a, summary: HOT_REQUEST_ONLY, occurredAt: at(9) }, { turnId: "b", goal: "Investigate billing", summary: HOT_REQUEST_ONLY, occurredAt: at(7) },
			{ turnId: "b", goal: "Investigate billing", summary: inProgressSummary({ notes: [], files: ["billing.ts"] }), occurredAt: at(6) }, { ...a, summary: "A done.", occurredAt: at(5) }]);
		expect(selectHotCheckpoints(snapshot(entries), "continue billing", "repo:/p", {})[0]!.goal).toBe("Investigate billing");
	});
	it("orders a turn by when it started, not by its latest capture", () => {
		const started = { turnId: "a", goal: "Task A", startedAt: at(9) }, b = { turnId: "b", goal: "Task B", summary: HOT_REQUEST_ONLY, occurredAt: at(5) };
		const entries = run([{ ...started, summary: HOT_REQUEST_ONLY, occurredAt: at(9) }, b, { ...started, summary: inProgressSummary({ notes: [], files: ["a.ts"] }), occurredAt: at(4) }, { ...started, summary: "A done.", occurredAt: at(3) }]);
		expect(selectHotCheckpoints(snapshot(entries), "continue", "repo:/p", {})[0]!.goal).toBe("Task B");
		expect(JSON.stringify(entries)).not.toContain("startedAt");
	});
	it("never shortens the task to make room for a retry", () => {
		const long = `${"x".repeat(5980)} DO NOT PUSH`;
		expect(run([{ goal: long, summary: HOT_REQUEST_ONLY }, { turnId: "t2", goal: "continue", summary: HOT_REQUEST_ONLY }])[0]!.goal).toContain("DO NOT PUSH");
	});
	it("does not join a new task, or a session that has finished since", () => {
		expect(run([{ goal: task, summary: HOT_REQUEST_ONLY }, { turnId: "t2", goal: "Write the changelog", summary: HOT_REQUEST_ONLY }]).map(e => e.goal)).toEqual([task, "Write the changelog"]);
		expect(run([{ goal: task }, { turnId: "t2", goal: "continue", summary: HOT_REQUEST_ONLY }]).map(e => e.goal)).toEqual([task, "continue"]);
	});
	it("does not lend one session's sources to another that also said continue", () => {
		const entries = run([{ goal: "continue", evidence: sources("a.md", "Session one") }, { sessionId: "s2", turnId: "u", goal: "continue", summary: "Other work.", evidence: sources("b.md", "Session two") }]);
		expect(entries.at(-1)!.evidence!.sources.map(s => s.source)).toEqual(["b.md"]);
		expect(selectHotCheckpoints(snapshot(entries), "other work", "repo:/p", {})[0]!.evidence!.sources.map(s => s.source)).toEqual(["b.md"]);
	});
	it("keeps this computer's request when another's clock runs ahead", () => {
		const ahead = [1, 2].map(n => request({ sessionId: `far${n}`, turnId: `far${n}`, goal: `Far ${n}`, occurredAt: at(-n) }));
		for (const others of [ahead, [entry({ sessionId: "z", turnId: "z" }), ...ahead]]) expect(updateHotCheckpoints(others, request({ goal: "Mine", occurredAt: at(0) })).at(-1)!.goal).toBe("Mine");
	});
	it("matches on the work, not on its fixed wording, and offers no more than it chose", () => {
		const open = (n: number, goal: string) => entry({ sessionId: `o${n}`, turnId: `o${n}`, goal, summary: inProgressSummary({ notes: [], files: [`f${n}.ts`] }), occurredAt: at(40 - n) });
		const saved = snapshot([open(1, "Refactor billing"), open(2, "Add a logo"), open(3, "Tune the cache"), entry({ sessionId: "d", turnId: "d", goal: "Update homepage", summary: "Homepage updated.", occurredAt: at(2) })]);
		const goals = (prompt: string) => selectHotCheckpoints(saved, prompt, "repo:/p", {}).map(e => e.goal);
		expect(goals("Do not limit HTTP request headers in session files")).toEqual(["Update homepage"]);
		expect(goals("continue")).toEqual(["Tune the cache", "Add a logo", "Update homepage"]);
		expect(goals("continue the billing work, do not touch other files")).toEqual(["Refactor billing", "Update homepage"]);
	});
});

describe("progress of an unfinished turn", () => {
	it("accumulates, so a later capture or a parallel call cannot erase it", () => {
		const first = inProgressSummary({ notes: ["Found the bug.", "Fixing it."], files: ["src/a.ts"] });
		const second = inProgressSummary({ notes: ["Fixing it.", "Now the tests."], files: ["src/b.ts"] }, first);
		expect(readProgressSummary(inProgressSummary({ notes: [], files: [] }, second))).toEqual({ notes: ["Found the bug.", "Fixing it.", "Now the tests."], files: ["src/a.ts", "src/b.ts"] });
	});
	it("keeps the newest notes within its limit", () => {
		const notes = readProgressSummary(inProgressSummary({ notes: ["old ".repeat(600), "new ".repeat(600)].map(n => n.trim()), files: [] })).notes;
		expect(notes).toEqual(["new ".repeat(600).trim()]);
	});
	const write = (rows: unknown[]): string => { const file = path.join(temp(), "t.jsonl"); writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n"); return file; };
	const claude = (role: string, content: unknown, extra = {}) => ({ type: role, sessionId: "s", timestamp: at(1), message: { role, content }, ...extra });
	it.each([["with the prompt time", at(10)], ["without it", null]])("reads Claude Code notes from this turn only, %s", (_name, since) => {
		const file = write([
			claude("assistant", [{ type: "text", text: "Old turn." }], { timestamp: at(50) }),
			claude("user", "Fix it", { timestamp: at(9) }),
			claude("assistant", [{ type: "text", text: "The bug is in retry." }, { type: "tool_use", id: "1", name: "Edit", input: { file_path: "/p/src/retry.ts" } }]),
			claude("user", [{ type: "tool_result", tool_use_id: "1", content: "ok" }]),
			claude("assistant", [{ type: "text", text: "Helper chatter." }], { isSidechain: true }),
			claude("assistant", [{ type: "text", text: "You've hit your limit" }], { isApiErrorMessage: true }),
		]);
		expect(readTurnNotes(file, "s", since)).toEqual(["The bug is in retry."]);
	});
	it("stops at the typed message even when earlier records have no usable time", () => {
		const file = write([claude("assistant", "Earlier turn.", { timestamp: undefined }), claude("user", "Fix it"), claude("assistant", "This turn.")]);
		expect(readTurnNotes(file, "s", at(10))).toEqual(["This turn."]);
	});
	it("bounds one very long note before it is logged", () => {
		expect(readTurnNotes(write([claude("assistant", "x".repeat(90_000))]), "s").join("").length).toBeLessThanOrEqual(3000);
	});
	it("reads Codex notes only from the session that owns the file", () => {
		const row = (payload: unknown, type = "response_item") => ({ type, timestamp: at(1), payload });
		const file = write([row({ id: "s", cwd: "/p" }, "session_meta"), row({ type: "user_message", message: "Fix it" }, "event_msg"), row({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Patching retry." }] })]);
		expect(readTurnNotes(file, "s")).toEqual(["Patching retry."]);
		expect(readTurnNotes(file, "someone-else")).toEqual([]);
		const note = (text: string) => row({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
		const two = write([row({ id: "s" }, "session_meta"), note("Ours."), row({ id: "other" }, "session_meta"), note("Theirs.")]);
		expect(readTurnNotes(two, "s")).toEqual(["Ours."]);
		expect(readTurnNotes(two, "other")).toEqual(["Theirs."]);
		const typed = row({ type: "user_message", message: "Go" }, "event_msg");
		const turns = write([row({ id: "s" }, "session_meta"), typed, note("Ours."), row({ id: "other" }, "session_meta"), typed, note("Theirs.")]);
		expect(readTurnNotes(turns, "s")).toEqual(["Ours."]);
		expect(readTurnNotes(turns, "other")).toEqual(["Theirs."]);
	});
	it("does not take what was said before a tool call for a final answer", () => {
		const said = claude("assistant", [{ type: "text", text: "Running tests now." }]);
		expect(readLastAssistantMessage(write([said]), "s")).toBe("Running tests now.");
		const row = (payload: unknown) => ({ type: "response_item", timestamp: at(1), payload });
		const note = row({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Running tests now." }] });
		const header = (id: string) => ({ type: "session_meta", payload: { id } });
		expect(readLastAssistantMessage(write([header("s"), header("other"), note]), "s")).toBeNull();
		expect(readLastAssistantMessage(write([header("s"), header("other"), note]), "other")).toBe("Running tests now.");
		expect(readLastAssistantMessage(write([note, row({ type: "function_call_output", output: "ok" })]), "s")).toBeNull();
		expect(readLastAssistantMessage(write([claude("assistant", [{ type: "text", text: "Running tests now." }, { type: "tool_use", id: "1", name: "Bash", input: {} }])]), "s")).toBeNull();
	});
	it("never keeps a note that holds a credential", () => {
		expect(readTurnNotes(write([claude("assistant", `Use ghp_${"a1".repeat(18)}`)]), "s")).toEqual([]);
	});
	it("names only files a finished edit changed", () => {
		expect(editedFiles("Edit", { file_path: "/p/src/a.ts" }, { filePath: "/p/src/a.ts" }, "/p")).toEqual(["src/a.ts"]);
		expect(editedFiles("Write", { file_path: "/p/.env" }, {}, "/p")).toEqual([]);
		expect(editedFiles("Write", { file_path: "/elsewhere/a.ts" }, {}, "/p")).toEqual([]);
		const patch = "*** Begin Patch\n*** Update File: src/b.ts\n*** End Patch";
		expect(editedFiles("apply_patch", { command: patch }, "Exit code: 0\nOutput:\nSuccess. Updated the following files:\nM src/b.ts\nA src/c.ts\n", "/p")).toEqual(["src/b.ts", "src/c.ts"]);
		expect(editedFiles("apply_patch", { command: patch }, "apply_patch verification failed: Failed to find expected lines in src/b.ts", "/p")).toEqual([]);
		expect(editedFiles("Bash", { command: `grep '${patch}' log` }, "Success. Updated the following files:\nM src/b.ts\n", "/p")).toEqual([]);
	});
});

it("treats host notifications, not reviews or markup, as notifications", () => {
	for (const text of ["<task-notification>\ndone", "<system-reminder>x", "[SYSTEM NOTIFICATION]", " "]) expect(isNotificationPrompt(text)).toBe(true);
	for (const text of ["Review this diff", "You are a Postgres expert; explain this", "<Button> does not submit", "<div> overflows", "<my-button> broke after the upgrade", `/plan ${"x".repeat(400)}`]) expect(isNotificationPrompt(text)).toBe(false);
});

class Adapter extends HostRuntimeAdapterBase {
	protected readonly identity: HostAdapterIdentity;
	protected readonly config = { profileName: "default", hostHome: "/fixture-host", adapterVersion: "fixture" };
	constructor(protected readonly client: LocalRuntimeClient, runtime: string) { super(); this.identity = { runtimeId: runtime, wrapperVersionFallback: "fixture", requestLabel: runtime }; }
	protected async attachWorkspace(): Promise<void> {}
}
const harness = (local = false) => {
	vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED", "true");
	vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("offline"))));
	const stateDir = temp();
	const identity = () => { const key = generateSecretKey(); return { npub: nip19.npubEncode(getPublicKey(key)), nsec: nip19.nsecEncode(key) }; };
	const first = identity();
	const profile = { name: "default", apiBase: local ? "http://127.0.0.1:0" : "https://crosshead.sh", npub: first.npub, memoryMode: "assist" as "assist" | "manual", features: { coldSync: false, autoWarmPromotion: false } };
	const secret = { nsec: first.nsec, session: null };
	const governor = { ...buildContinuityGovernorState(buildDefaultContinuityPolicy(), []) };
	const lifecycle = new RuntimeLifecycleManager({ workerIntervalMs: 60_000, paths: { state: stateDir }, loadDefaultProfileName: () => "default", loadProfile: name => name === "default" ? profile : null,
		loadSecret: () => secret, saveSecret: () => {}, loadHealth: () => ({ queueDepth: 0, lastSuccessfulSyncAt: null, lastError: null }), saveHealth: () => {},
		loadContinuityGovernorState: () => governor, writeLog: () => {} });
	managers.push(lifecycle);
	const sync = () => getHotSyncManager({ stateDir, origin: profile.apiBase, npub: profile.npub, nsec: secret.nsec, profileName: "default" });
	const read = () => local ? readLocalHotMemory(stateDir, "all", profile) : sync().read();
	const client = { readHotMemory: async () => read(), emitEvent: (event: Parameters<RuntimeLifecycleManager["handleEvent"]>[0]) => lifecycle.handleEvent({ ...event, eventId: event.eventId ?? randomUUID() }), status: async () => ({ profile }) } as unknown as LocalRuntimeClient;
	const offered = (goal = "keep going") => selectHotCheckpoints(read(), goal, "repo:/fixture-project", { sessionId: "b" });
	return { stateDir, profile, secret, governor, identity, lifecycle, sync, read, offered, claude: new Adapter(client, "claude-code"), codex: new Adapter(client, "codex") };
};
const transcript = (...notes: string[]): string => {
	const file = path.join(temp(), "live.jsonl");
	writeFileSync(file, notes.map(text => JSON.stringify({ type: "assistant", sessionId: "a", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text }] } })).join("\n"));
	return file;
};

describe("switching tools after a limit", () => {
	const turn = { workspaceRoot: "/fixture-project", sessionId: "a", turnId: "t", prompt: "Add retry backoff" };
	const edit = { ...turn, goal: turn.prompt, toolName: "Edit", toolInput: { file_path: "/fixture-project/src/retry.ts" }, toolResponse: {} };
	const finish = { ...turn, packId: null, goal: turn.prompt };

	it.each([["claude", false], ["codex", false], ["claude", true], ["codex", true]] as const)("saves a %s request at once (local only: %s), then replaces it with the result", async (from, local) => {
		const h = harness(local);
		await h[from].prepareTurn(turn);
		expect(h.offered().map(e => e.goal)).toEqual(["Add retry backoff"]);
		await h[from].completeTurn({ ...finish, summary: "Backoff added." });
		if (local) await h.lifecycle.flushDueItems(true);
		expect(h.offered().map(e => e.summary)).toEqual(["Backoff added."]);
		// The unsent request is replaced, so a finished turn uploads no more than it did before.
		if (!local) expect(h.sync().status().pendingCount).toBe(1);
	});
	it.each([false, true])("carries notes and edits through later calls, compaction and a silent stop (local only: %s)", async local => {
		const h = harness(local);
		await h.claude.prepareTurn(turn);
		await h.claude.recordToolEvidence({ ...edit, transcriptPath: transcript("Backoff belongs in the caller.") });
		await h.claude.recordToolEvidence({ ...edit, toolInput: { file_path: "/fixture-project/src/failed.ts" }, failed: true, transcriptPath: null });
		await h.claude.recordToolEvidence({ ...edit, toolName: "Read", toolInput: { file_path: "/fixture-project/spec.md" }, toolResponse: "Cap the delay at 8000 ms.", transcriptPath: null });
		await h.claude.compactStarted({ ...turn, summary: "Claude Code pre-compact checkpoint." });
		const [saved] = h.offered();
		expect(readProgressSummary(saved!.summary)).toEqual({ notes: ["Backoff belongs in the caller."], files: ["src/retry.ts"] });
		expect(saved!.evidence?.sources[0]?.text).toContain("8000 ms");
		if (!local) expect(h.sync().status().pendingCount).toBe(1);
		await h.claude.completeTurn({ ...finish, summary: "Claude Code completed a hooked turn after: Add retry backoff" });
		await h.claude.sessionEnded({ ...finish, summary: "Claude Code session ended after: Add retry backoff", taskSucceeded: true });
		if (local) await h.lifecycle.flushDueItems(true);
		expect(h.offered()[0]!.summary).toContain("Backoff belongs in the caller.");
		expect(h.offered()[0]!.summary).toMatch(/^Turn in progress: /);
	});
	it("keeps what an uploaded request replaced retired", async () => {
		const h = harness();
		await h.claude.prepareTurn(turn);
		const id = (h.sync().read() as { scopes: Array<{ content: string }> }).scopes.flatMap(s => JSON.parse(s.content).continuityCheckpoints)[0].id;
		await h.claude.recordToolEvidence({ ...edit, transcriptPath: transcript("One.") });
		await h.claude.recordToolEvidence({ ...edit, transcriptPath: transcript("One.", "Two.") });
		const pending = (h.sync().read("all", true) as { scopes: Array<{ content: string }> }).scopes.flatMap(s => JSON.parse(s.content).continuityCheckpoints);
		expect(pending).toHaveLength(1);
		expect(pending[0].supersedes).toContain(id);
	});
	it("keeps a request made while another computer's clock runs ahead", async () => {
		const h = harness();
		await h.claude.prepareTurn({ ...turn, sessionId: "warm", turnId: "warm" });
		const ahead = (h.sync().read() as { scopes: Array<{ content: string }> }).scopes.flatMap(s => JSON.parse(s.content).continuityCheckpoints)[0];
		for (const n of [1, 2]) h.sync().capture("", { ...ahead, id: `far-${n}`, sessionId: `far-${n}`, turnId: `far-${n}`, goal: `Far ${n}`, occurredAt: new Date(Date.now() + n * 5000).toISOString() });
		await h.claude.prepareTurn(turn);
		expect(JSON.stringify(h.sync().read())).toContain(turn.prompt);
		await h.claude.prepareTurn({ ...turn, turnId: "t2", prompt: "continue" });
		await h.claude.recordToolEvidence({ ...edit, turnId: "t2", goal: "continue", transcriptPath: null });
		expect(h.offered(turn.prompt)[0]!.goal.startsWith(turn.prompt)).toBe(true);
	});
	it("does not offer work too old for a first prompt through the fallback", async () => {
		const h = harness(true);
		await h.claude.prepareTurn(turn);
		await h.claude.recordToolEvidence({ ...edit, transcriptPath: null });
		const file = readdirSync(h.stateDir, { recursive: true }).map(name => path.join(h.stateDir, String(name))).filter(name => name.includes("local-hot-memory") && name.endsWith(".json"));
		for (const name of file) writeFileSync(name, readFileSync(name, "utf8").replace(/"occurredAt": "[^"]+"/g, `"occurredAt": "${at(8 * 24 * 60)}"`));
		expect((await h.codex.prepareTurn({ ...turn, sessionId: "b", turnId: "b", prompt: "continue", sessionStart: true })).contextText).not.toContain(turn.prompt);
	});
	it("stays unfinished when compaction recovers sources before any tool capture", async () => {
		const h = harness();
		await h.claude.prepareTurn(turn);
		await h.claude.compactStarted({ ...turn, summary: "Claude Code pre-compact checkpoint.", payload: { goal: turn.prompt, taskEvidence: { version: 1, coverage: "bounded", omitted: 0, sources: [{ source: "spec.md", text: "Cap the delay at 8000 ms.", sha256: "", truncated: false }] } } });
		const [saved] = h.offered();
		expect(saved!.summary).toMatch(/^Turn in progress: /);
		expect(saved!.evidence!.sources[0]!.source).toBe("spec.md");
	});
	it("checks the profile an import will use, not an earlier read of it", async () => {
		const h = harness(true);
		await h.claude.completeTurn({ ...finish, summary: "PRIVATE-LOCAL finding" });
		const old = { ...h.profile }, next = h.identity();
		Object.assign(h.profile, { npub: next.npub, apiBase: "https://crosshead.sh" });
		h.secret.nsec = next.nsec;
		// Another process replaces the profile between the early check and the import.
		(h.lifecycle as unknown as { queueProfile(): unknown }).queueProfile = () => old;
		await h.lifecycle.flushDueItems(true);
		expect(JSON.stringify(h.sync().read("all", true))).not.toContain("PRIVATE-LOCAL");
	});
	it("keeps a write it cannot move aside, without using up its retries", async () => {
		const h = harness(true);
		await h.claude.completeTurn({ ...finish, summary: "PRIVATE-LOCAL finding" });
		Object.assign(h.profile, { npub: h.identity().npub });
		(h.lifecycle as unknown as { holdHotWrite(): void }).holdHotWrite = () => { throw new Error("disk full"); };
		for (let i = 0; i < 12; i++) await h.lifecycle.flushDueItems(true);
		expect(readFileSync(path.join(h.stateDir, "queue.json"), "utf8")).toContain("PRIVATE-LOCAL");
		expect(JSON.stringify(h.read())).not.toContain("PRIVATE-LOCAL");
	});
	it("keeps a session's turns in order after a request was timed ahead of the local clock", async () => {
		const h = harness();
		await h.codex.prepareTurn({ ...turn, sessionId: "far", turnId: "far", prompt: "Far" });
		const far = (h.sync().read() as { scopes: Array<{ content: string }> }).scopes.flatMap(s => JSON.parse(s.content).continuityCheckpoints)[0];
		h.sync().capture("", { ...far, id: "ahead", runtime: "claude-code", sessionId: "ahead", turnId: "ahead", goal: "Ahead", occurredAt: new Date(Date.now() + 60_000).toISOString() });
		const step = async (turnId: string, prompt: string, file?: string) => {
			await h.claude.prepareTurn({ ...turn, turnId, prompt });
			if (file) await h.claude.recordToolEvidence({ ...edit, turnId, goal: prompt, toolInput: { file_path: `/fixture-project/${file}` }, transcriptPath: null });
		};
		await step("x", "Task X"); await step("y", "Task Y", "bill.ts"); await step("z", "continue", "more-bill.ts"); await step("w", "keep going", "final-bill.ts");
		const saved = (h.sync().read() as { scopes: Array<{ content: string }> }).scopes.flatMap(s => JSON.parse(s.content).continuityCheckpoints as HotContinuityCheckpoint[]).filter(e => e.sessionId === "a");
		expect(saved.map(e => [e.goal, readProgressSummary(e.summary).files]).sort()).toEqual([["Task X", []], ["Task Y", ["bill.ts", "more-bill.ts", "final-bill.ts"]]]);
	});
	it("still offers newer synced work when an earlier turn reports late, twice", async () => {
		const h = harness();
		const a = { ...turn, turnId: "a", prompt: "Task A" }, b = { ...turn, turnId: "b", prompt: "Investigate billing" }, pause = () => new Promise(resolve => setTimeout(resolve, 3));
		await h.claude.prepareTurn(a); await pause();
		await h.claude.prepareTurn(b); await pause();
		await h.claude.recordToolEvidence({ ...edit, turnId: "b", goal: b.prompt, toolInput: { file_path: "/fixture-project/billing.ts" }, transcriptPath: null }); await pause();
		await h.claude.recordToolEvidence({ ...edit, turnId: "a", goal: a.prompt, toolInput: { file_path: "/fixture-project/a.ts" }, transcriptPath: null }); await pause();
		await h.claude.completeTurn({ ...a, packId: null, goal: a.prompt, summary: "A done." });
		expect(h.offered("continue billing")[0]!.goal).toBe("Investigate billing");
	});
	it("retires a request the session finished past, even when both were timed ahead of the local clock", async () => {
		const h = harness();
		await h.claude.prepareTurn({ ...turn, sessionId: "far", turnId: "far", prompt: "Far" });
		const far = (h.sync().read() as { scopes: Array<{ content: string }> }).scopes.flatMap(s => JSON.parse(s.content).continuityCheckpoints)[0];
		h.sync().capture("", { ...far, id: "ahead", sessionId: "ahead", turnId: "ahead", goal: "Ahead", occurredAt: new Date(Date.now() + 60_000).toISOString() });
		await h.claude.prepareTurn({ ...turn, turnId: "x", prompt: "Write report" });
		const y = { ...turn, turnId: "y", prompt: "Finish report and add chart" };
		await h.claude.prepareTurn(y);
		await h.claude.completeTurn({ ...y, packId: null, goal: y.prompt, summary: "Report and chart done." });
		const offered = h.offered("continue report");
		expect(offered.map(e => e.summary)).toContain("Report and chart done.");
		expect(offered.map(e => e.goal)).not.toContain("Write report");
	});
	// Reviewers kept finding longer sequences that lost something, so check many against a plain model of what must survive.
	it.each([false, true])("loses nothing over random interruptions, retries and finishes (local only: %s)", async local => {
		let seed = 20261228;
		const random = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
		type Stretch = { task: string; added: string[]; turnId: string; files: Set<string>; finished: boolean };
		const phrases = ["continue", "keep going", "please resume", "carry on", "finish it", "continue, but avoid zone#", "ok keep going, no zone#", "continue, no zone PR", "continue, open a zone PR"];
		for (let round = 0; round < 8; round++) {
			const h = harness(local), log: string[] = [];
			const sessions = (["claude", "codex"] as const).map(tool => ({ tool, id: `${tool}-${round}`, stretches: [] as Stretch[], active: false, prompt: "" }));
			for (let step = 0; step < 24; step++) {
				await new Promise(resolve => setTimeout(resolve, 2));
				const s = sessions[random(2)]!, current = s.stretches.at(-1), base = { workspaceRoot: "/fixture-project", sessionId: s.id };
				const move = s.active ? random(7) : 0;
				if (move <= 1) {
					const retry = random(3) > 0, turnId = `${s.id}-${step}`, resumes = retry && current && !current.finished;
					if (!resumes && sessions.reduce((sum, item) => sum + item.stretches.length, 0) >= 9) continue;
					s.prompt = retry ? phrases[random(phrases.length)]!.replace("#", String(step)) : `Task zebra${step} of ${s.id}. Do not touch rule ${step}.`;
					if (resumes) { current.turnId = turnId; if (s.prompt.includes("zone")) current.added.push(s.prompt); }
					else s.stretches.push({ task: s.prompt, added: [] as string[], turnId, files: new Set(), finished: false });
					s.active = true;
					log.push(`${s.tool} prompt ${s.prompt}`);
					await h[s.tool].prepareTurn({ ...base, turnId, prompt: s.prompt });
				} else if (move <= 3) {
					const file = `src/f${step}.ts`;
					current!.files.add(file);
					log.push(`${s.tool} edit ${file}`);
					await h[s.tool].recordToolEvidence({ ...base, turnId: current!.turnId, goal: s.prompt, toolName: "Edit", toolInput: { file_path: `/fixture-project/${file}` }, toolResponse: {}, transcriptPath: null });
				} else if (move === 6) {
					// A message typed while the agent works, under the same turn.
					s.prompt = ["Also check zone#", "Use the zone PR", "No zone PR", `Failing zone# output ${"x".repeat(1500 + random(6000))}`][random(4)]!.replace("#", String(step));
					current!.added.push(s.prompt);
					log.push(`${s.tool} steer ${s.prompt.slice(0, 40)}`);
					await h[s.tool].prepareTurn({ ...base, turnId: current!.turnId, prompt: s.prompt });
				} else if (move === 4) {
					log.push(`${s.tool} compact`);
					await h[s.tool].compactStarted({ ...base, turnId: current!.turnId, summary: "Host context compaction started" });
				} else {
					s.active = false;
					const silent = random(2) === 0;
					log.push(`${s.tool} ${silent ? "silent stop" : "finish"}`);
					if (!silent) current!.finished = true;
					await h[s.tool].completeTurn({ ...base, turnId: current!.turnId, packId: null, goal: s.prompt, summary: silent ? "Codex completed a hooked turn after: work" : `Result of ${current!.turnId}` });
				}
				if (local) await h.lifecycle.flushDueItems(true);
				const saved = (h.read() as { scopes: Array<{ content: string }> }).scopes.flatMap(scope => (JSON.parse(scope.content).continuityCheckpoints ?? []) as HotContinuityCheckpoint[]);
				for (const session of sessions) for (const stretch of session.stretches) {
					const latest = stretch === session.stretches.at(-1);
					// Bare requests have only two places, and a later finished turn answers them.
					if (!stretch.finished && !stretch.files.size && !(latest && session === s)) continue;
					const record = saved.find(e => e.sessionId === session.id && e.turnId === stretch.turnId);
					const trail = `round ${round}: ${log.join(" | ")}`;
					// Whatever the layout: nothing distinct is missing, the task comes first, the last word comes last, and retries add nothing.
					const messages = [stretch.task, ...stretch.added], said = messages.filter(text => /zebra|zone/.test(text)), kept = record?.goal.split("\n\n[next message]\n") ?? [];
					if (said.length) {
						// A long paste may be shortened. Anything short must be there word for word.
						const holds = (part: string | undefined, text: string): boolean => part === text || text.length > 1000 && Boolean(part?.startsWith(text.slice(0, 200)));
						for (const text of said) expect(kept.some(part => holds(part, text)), `${trail}: missing ${text.slice(0, 60)}`).toBe(true);
						for (const part of kept) expect(said.some(text => holds(part, text)), `${trail}: unexpected ${part.slice(0, 60)}`).toBe(true);
						expect(holds(kept[0], said[0]!) && holds(kept.at(-1), said.at(-1)!), trail).toBe(true);
						expect(record!.goal.length, trail).toBeLessThanOrEqual(9000);
						expect(kept.length, trail).toBeLessThanOrEqual(new Set(said).size + 1);
					} else expect(kept, trail).toEqual([stretch.task]);
					// And what a new session asking for it is told.
					const word = /zebra\d+/.exec(stretch.task)?.[0];
					if (word && !stretch.finished && !session.stretches.slice(session.stretches.indexOf(stretch)).some(later => later.finished)) {
						const brief = renderHotCheckpoints(selectHotCheckpoints(h.read(), `continue ${word}`, "repo:/fixture-project", {}), 60_000);
						for (const text of [stretch.task, ...stretch.added.filter(text => text.length < 1000), ...stretch.files]) expect(brief, trail).toContain(text);
					}
					if (stretch.finished) expect(record!.summary, trail).toBe(`Result of ${stretch.turnId}`);
					else expect(readProgressSummary(record!.summary).files.sort(), trail).toEqual([...stretch.files].sort());
				}
			}
		}
	}, 60_000);
	it("logs no notes or edits while memory is paused or the mode changed mid-call", async () => {
		for (const stop of [(h: ReturnType<typeof harness>) => { h.governor.paused = true; }, (h: ReturnType<typeof harness>) => { h.profile.memoryMode = "manual"; }]) {
			const h = harness();
			stop(h);
			await h.lifecycle.handleEvent({ eventId: randomUUID(), runtime: "claude-code", type: "tool.completed", workspaceId: "repo:/fixture-project", sessionId: "a", turnId: "t",
				payload: { toolName: "Edit", summary: "Observed Edit result", checkpointOnly: true, progress: { notes: ["CONFIDENTIAL-NOTE"], files: ["src/secret-plan.ts"] } } });
			const log = readdirSync(h.stateDir).filter(name => name.endsWith(".jsonl")).map(name => readFileSync(path.join(h.stateDir, name), "utf8")).join("");
			expect(log).toContain("tool.completed");
			expect(log).not.toMatch(/CONFIDENTIAL-NOTE|secret-plan/);
		}
	});
	it("does not save notifications as requests, and saves nothing in manual mode", async () => {
		const h = harness();
		await h.claude.prepareTurn({ ...turn, prompt: "<task-notification>done</task-notification>" });
		h.profile.memoryMode = "manual";
		await h.claude.prepareTurn({ ...turn, turnId: "t3" });
		expect(h.sync().status().pendingCount).toBe(0);
	});
	it("keeps a finished turn that was still queued when memory was turned off", async () => {
		const h = harness(true);
		const profile = h.profile as { memoryMode: string };
		await h.claude.prepareTurn(turn);
		await h.claude.completeTurn({ ...finish, summary: "Backoff added." });
		profile.memoryMode = "off";
		await h.lifecycle.flushDueItems(true);
		await h.lifecycle.restoreLocalHotWrites();
		expect(JSON.stringify(h.read())).not.toContain("Backoff added.");
		profile.memoryMode = "assist";
		await h.lifecycle.flushDueItems(true);
		expect(h.offered().map(e => e.summary)).toEqual(["Backoff added."]);
	});
	it("holds a write the worker had already claimed when the identity changed", async () => {
		for (const hotSync of ["true", "false"]) {
			const h = harness(true);
			vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED", hotSync);
			await h.claude.completeTurn({ ...finish, summary: "PRIVATE-LOCAL finding" });
			const item = JSON.parse(readFileSync(path.join(h.stateDir, "queue.json"), "utf8")).items[0];
			Object.assign(h.profile, { npub: h.identity().npub });
			await (h.lifecycle as unknown as { processQueueItem(item: unknown): Promise<unknown> }).processQueueItem(item);
			expect(JSON.stringify(h.read())).not.toContain("PRIVATE-LOCAL");
			expect(readdirSync(h.stateDir).some(name => name.startsWith("held-hot-"))).toBe(true);
			await h.lifecycle.flushDueItems(true);
			expect(JSON.stringify(h.read())).not.toContain("PRIVATE-LOCAL");
		}
	});
	it("builds on this checkout's own record when two share a project", async () => {
		const h = harness();
		const remote = (root: string) => { execFileSync("git", ["init", "-q", root]); execFileSync("git", ["-C", root, "remote", "add", "origin", "https://example.com/team/app.git"]); return root; };
		const [first, second] = [remote(temp()), remote(temp())];
		await h.claude.prepareTurn({ ...turn, workspaceRoot: first, sessionId: "x", turnId: "x" });
		const here = { ...edit, workspaceRoot: second };
		await h.claude.prepareTurn({ ...turn, workspaceRoot: second });
		await h.claude.recordToolEvidence({ ...here, toolInput: { file_path: path.join(second, "a.ts") }, transcriptPath: transcript("First.") });
		await h.claude.recordToolEvidence({ ...here, toolInput: { file_path: path.join(second, "b.ts") }, transcriptPath: null });
		const saved = selectHotCheckpoints(h.sync().read(), "continue", `repo:${second}`, {}).find(e => e.sessionId === "a")!;
		expect(readProgressSummary(saved.summary)).toEqual({ notes: ["First."], files: ["a.ts", "b.ts"] });
		const third = remote(temp());
		expect(JSON.stringify(h.sync().read("all", false, `repo:${third}`))).toContain(`repo:${third}`);
	});
	it("never gives a queued local write to a new identity or service using the same profile name", async () => {
		const h = harness(true);
		await h.claude.completeTurn({ ...finish, summary: "PRIVATE-LOCAL finding" });
		const next = h.identity();
		Object.assign(h.profile, { npub: next.npub, apiBase: "https://crosshead.sh" });
		h.secret.nsec = next.nsec;
		await h.lifecycle.flushDueItems(true);
		await h.claude.prepareTurn({ ...turn, turnId: "t9", prompt: "Something new" });
		expect(JSON.stringify(h.sync().read("all", true))).not.toContain("PRIVATE-LOCAL");
		const held = readdirSync(h.stateDir).filter(name => name.startsWith("held-hot-"));
		expect(held).toHaveLength(1);
		expect(readFileSync(path.join(h.stateDir, held[0]!), "utf8")).toContain("PRIVATE-LOCAL");
	});
});
