import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRuntimeStatusDirect, OnlyBotsLocalRuntimeDaemon } from "../../src/runtime/local-runtime";
import { ensureRuntimeHomeLayout, readJsonLines, tailFileLines } from "../../src/runtime/runtime-persistence";

const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function temporaryHome() {
	const home = mkdtempSync(path.join(tmpdir(), "crosshead-log-tail-"));
	homes.push(home);
	return home;
}
function sparseLog(file: string, tail: string, offset = 0x20000000 + 32) {
	const descriptor = openSync(file, "w", 0o600);
	try { writeSync(descriptor, Buffer.from(tail), 0, Buffer.byteLength(tail), offset); }
	finally { closeSync(descriptor); }
}

describe("bounded runtime log tails", () => {
	it("preserves order, blank-line behavior and a final line without a newline", () => {
		const file = path.join(temporaryHome(), "events.jsonl");
		expect(tailFileLines(file, 3)).toEqual([]);
		writeFileSync(file, "first\n\nsecond\r\n \nlast");
		expect(tailFileLines(file, 3)).toEqual(["second\r", " ", "last"]);
		expect(tailFileLines(file, 3, true)).toEqual(["first", "second\r", "last"]);
		expect(tailFileLines(file, 0)).toEqual(["last"]);
		writeFileSync(file, "\n\n");
		expect(tailFileLines(file, 10)).toEqual([]);
	});

	it("reassembles UTF-8 records across read boundaries", () => {
		const file = path.join(temporaryHome(), "events.jsonl");
		const large = "🦊".repeat(20000) + "é";
		writeFileSync(file, "old\n" + large + "\nnew\n");
		expect(tailFileLines(file, 2)).toEqual([large, "new"]);
	});

	it("reads recent records beyond Node's string limit without loading the prefix", () => {
		const file = path.join(temporaryHome(), "events.jsonl");
		sparseLog(file, '\n{"event":"first"}\n{"event":"last"}\n');
		expect(statSync(file).size).toBeGreaterThan(0x1fffffe8);
		expect(readJsonLines(file, 2)).toEqual([{ event: "first" }, { event: "last" }]);
	});

	it("bounds oversized records and requests while retaining complete recent records", () => {
		const file = path.join(temporaryHome(), "events.jsonl");
		sparseLog(file, '\n{"event":"last"}\n', 16 * 1024 * 1024);
		expect(tailFileLines(file, Number.MAX_SAFE_INTEGER)).toEqual(['{"event":"last"}']);
		sparseLog(file, "unterminated oversized record", 16 * 1024 * 1024);
		expect(tailFileLines(file, 1)).toEqual([]);
		writeFileSync(file, Array.from({ length: 60 }, (_, i) => String(i)).join("\n"));
		expect(tailFileLines(file, Number.NaN)).toHaveLength(50);
		expect(tailFileLines(file, Number.POSITIVE_INFINITY)).toHaveLength(50);
	});

	it("keeps status and lifecycle activity usable with logs over 512 MiB", async () => {
		const home = temporaryHome();
		const paths = ensureRuntimeHomeLayout(home);
		const event = {
			type: "turn.completed", sessionId: "test-session", turnId: "test-turn",
			occurredAt: "2026-12-30T12:00:00.000Z", payload: { summary: "Saved locally" },
		};
		const action = { eventId: "test-event", type: "hot_write", status: "completed" };
		sparseLog(path.join(paths.state, "lifecycle-events.jsonl"), "\n" + JSON.stringify(event) + "\n");
		sparseLog(path.join(paths.state, "memory-actions.jsonl"), "\n" + JSON.stringify(action) + "\n");
		const status = await buildRuntimeStatusDirect(home);
		expect(status.lifecycle.lastCompletedTurn).toMatchObject({ turnId: "test-turn", summary: "Saved locally" });
		const activity = await new OnlyBotsLocalRuntimeDaemon(home).readActivity(2);
		expect(activity.events).toEqual([event]);
		expect(activity.actions).toEqual([action]);
	});
});
