import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LocalRuntimeClient } from "../../src/runtime/local-client";
import { installPiAdapter, PiEmbeddedRuntime } from "../../src/runtime/pi-adapter";
import { loadProfile, resolveRuntimePaths } from "../../src/runtime/runtime-persistence";
import { prepareUsageSync, readUsage, recordTokenUsageReceipt, setUsageEnabled, setUsageSync } from "../../src/runtime/token-usage";

it("records Pi counters once, within the profile's counting window and apart from memory", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "embedded-usage-"));
	const emit = vi.spyOn(LocalRuntimeClient.prototype, "emitEvent").mockResolvedValue({} as never);
	try {
		const paths = resolveRuntimePaths(home);
		const profileName = "worker";
		execFileSync(process.execPath, [path.resolve(__dirname, "../../dist/runtime/cli.js"), "keygen", "--setup",
			"--profile", profileName, "--home", home, "--api-base", "http://127.0.0.1:0"], { timeout: 10000 });
		const profile = loadProfile(paths, profileName)!;
		await installPiAdapter({ home, profileName });
		const workspace = "private workspace";
		const pi = new PiEmbeddedRuntime({ home, profileName, workspaceRoot: home, workspaceId: workspace,
			sessionId: "private session", executor: async () => ({ output: "" }) });
		const summary = "private note";
		const usage = { inputTokens: 40, cachedInputTokens: 8, cacheWriteInputTokens: 2, outputTokens: 7, reasoningOutputTokens: 4 };
		const row = { id: "private response", model: "some-model", usage };
		const receipt = () => ({ started: Date.now(), finished: Date.now(), rows: [row] });
		const complete = (tokenUsage?: ReturnType<typeof receipt>) =>
			pi.completeTurn({ turnId: "turn", summary, tokenUsage });
		const ledger = path.join(paths.state, "usage");

		await complete(receipt());
		expect(existsSync(ledger)).toBe(false);
		const since = (await setUsageEnabled(paths, profile, true))!;
		const total = async () => (await readUsage(paths, profile, Date.now())).periods[2]!;
		await complete();
		await complete({ ...receipt(), started: since - 1 });
		expect((await total()).totals.totalTokens).toBe(0);
		const first = receipt();
		await complete(first);
		await complete(first);
		expect(emit).toHaveBeenCalledTimes(5);
		expect(JSON.stringify(emit.mock.calls)).not.toContain(row.id);
		expect((await total()).groups).toEqual([{ ...usage, totalTokens: 47, harness: "pi", model: row.model, subagent: false }]);
		expect(await prepareUsageSync(paths, profile, Date.now(), true)).toBeUndefined();

		const input = { ...first, host: "pi" as const, paths, profileName, workspace };
		const second = { ...row, id: "another call" };
		for (const bad of [
			{ rows: [] }, { rows: [second, second] }, { host: "unexpected" as "pi" },
			{ profileName: "missing" }, { finished: since - 1 }, { finished: Date.now() + 100000 },
			{ rows: [second, { ...row, model: "words from a prompt" }] },
			...[{ inputTokens: -1 }, { inputTokens: 1.5 }, { inputTokens: Number.MAX_SAFE_INTEGER },
				{ cachedInputTokens: 39 }, { reasoningOutputTokens: 20 }].map(changes =>
				({ rows: [second, { ...row, usage: { ...usage, ...changes } }] })),
		]) {
			expect(await recordTokenUsageReceipt({ ...input, ...bad })).toBe(false);
		}
		expect((await total()).totals.totalTokens).toBe(47);
		await setUsageSync(paths, profile, true);
		const upload = (await prepareUsageSync(paths, profile, Date.now(), true))!.snapshot;
		expect(upload.rows).toEqual([{ day: new Date(first.finished).toISOString().slice(0, 10),
			harness: "pi", model: row.model, ...usage }]);
		expect(upload.requests).toEqual([]);
		expect(JSON.stringify(upload)).not.toContain("private");
		for (const file of readdirSync(ledger)) expect(readFileSync(path.join(ledger, file)).includes("private")).toBe(false);

		await setUsageEnabled(paths, profile, false);
		await complete({ ...receipt(), rows: [second] });
		expect((await total()).totals.totalTokens).toBe(47);
		await setUsageEnabled(paths, profile, true);
		for (const host of ["claude-code", "codex"] as const) {
			expect(await recordTokenUsageReceipt({ ...input, ...receipt(), host })).toBe(true);
		}
		expect((await total()).totals.totalTokens).toBe(3 * 47);
	} finally {
		emit.mockRestore();
		rmSync(home, { recursive: true, force: true });
	}
}, 20000);
