import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ host: string; input: Record<string, unknown> }> = [];
vi.mock("../../src/runtime/claude-code-adapter", () => ({
	ClaudeCodeRuntimeAdapter: { fromInstalled: () => ({ remember: async (input: Record<string, unknown>) => { calls.push({ host: "claude-code", input }); } }) },
}));
vi.mock("../../src/runtime/codex-adapter", () => ({
	CodexRuntimeAdapter: { fromInstalled: () => ({ remember: async (input: Record<string, unknown>) => { calls.push({ host: "codex", input }); } }) },
}));

const emitted: Array<Record<string, unknown>> = [];
let emitResponse: Record<string, unknown> = { actions: [{ type: "hot_write", status: "completed" }] };
vi.mock("../../src/runtime/local-client", () => ({
	LocalRuntimeClient: class { async emitEvent(request: Record<string, unknown>) { emitted.push(request); return emitResponse; } },
}));

import { rememberFromCli } from "../../src/runtime/cli/remember";

const clearHostEnv = () => {
	for (const name of ["CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_HOME", "CROSSHEAD_PROFILE", "ONLYBOTS_PROFILE"]) vi.stubEnv(name, "");
};
const withAdapter = (name: "codex" | "claude-code"): string => {
	const adapterHome = mkdtempSync(path.join(tmpdir(), `xhd-remember-cli-${name}-`));
	mkdirSync(path.join(adapterHome, "adapters"), { recursive: true });
	writeFileSync(path.join(adapterHome, "adapters", `${name}.json`), JSON.stringify({ name, version: "0.0.0", status: "installed" }));
	return adapterHome;
};
const withCodexAdapter = () => withAdapter("codex");

describe("crosshead remember", () => {
	const home = mkdtempSync(path.join(tmpdir(), "xhd-remember-cli-"));
	afterEach(() => {
		calls.length = 0;
		emitted.length = 0;
		emitResponse = { actions: [{ type: "hot_write", status: "completed" }] };
		vi.unstubAllEnvs();
	});

	it("saves positional text for the Claude Code session it runs in", async () => {
		vi.stubEnv("CLAUDE_CODE_SESSION_ID", "session-123");
		vi.stubEnv("CLAUDECODE", "1");
		const claudeHome = withAdapter("claude-code");
		try {
			const out = await rememberFromCli(["Prices", "are", "in", "credits", "--home", claudeHome, "--workspace-root", home]);
			expect(out).toContain("Remembered");
			expect(calls).toEqual([{ host: "claude-code", input: expect.objectContaining({ content: "Prices are in credits", entryType: "fact", sessionId: "session-123", workspaceRoot: path.resolve(home) }) }]);
		} finally {
			rmSync(claudeHome, { recursive: true, force: true });
		}
	});

	it("does not pick a session's host that Crosshead does not manage in this home", async () => {
		clearHostEnv();
		// An --adapter none agent started from a Claude Code shell inherits its variables.
		vi.stubEnv("CLAUDE_CODE_SESSION_ID", "session-123");
		vi.stubEnv("CLAUDECODE", "1");
		await rememberFromCli(["Prices", "are", "in", "credits", "--home", home, "--workspace-root", home]);
		expect(calls).toEqual([]);
		expect(emitted).toEqual([expect.objectContaining({ runtime: "generic", sessionId: null })]);
		// With only Codex set up here, the Claude Code session is ambiguous: ask for --host.
		const codexHome = withCodexAdapter();
		try {
			await expect(rememberFromCli(["x", "--home", codexHome])).rejects.toThrow(/--host codex, or --host none/);
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("uses Codex when asked and accepts an entry type", async () => {
		vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
		vi.stubEnv("CLAUDECODE", "");
		await rememberFromCli(["--host", "codex", "--type", "correction", "--content", "Settle only after delivery", "--home", home, "--workspace-root", home]);
		expect(calls[0]).toMatchObject({ host: "codex", input: { content: "Settle only after delivery", entryType: "correction" } });
	});

	it("refuses empty text, unknown types, an unknown host, and an undetectable host where Claude Code or Codex is set up", async () => {
		clearHostEnv();
		const codexHome = withCodexAdapter();
		try {
			await expect(rememberFromCli(["--host", "codex", "--home", home])).rejects.toThrow(/needs the text/);
			await expect(rememberFromCli(["x", "--host", "codex", "--type", "opinion", "--home", home])).rejects.toThrow(/--type/);
			await expect(rememberFromCli(["x", "--host", "cursor", "--home", home])).rejects.toThrow(/--host must be claude-code, codex or none/);
			await expect(rememberFromCli(["x", "--home", codexHome])).rejects.toThrow(/--host codex, or --host none/);
			expect(calls).toEqual([]);
			expect(emitted).toEqual([]);
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("saves under the generic runtime when this home has no Claude Code or Codex adapter", async () => {
		clearHostEnv();
		vi.stubEnv("CROSSHEAD_PROFILE", "worker");
		// CODEX_HOME alone is not a Codex session; with no Codex adapter here it must not select Codex.
		vi.stubEnv("CODEX_HOME", path.join(home, "codex"));
		const out = await rememberFromCli(["Batches", "hold", "37", "items", "--home", home, "--workspace-root", home]);
		expect(out).toContain("Remembered");
		expect(out).toContain("crosshead memory hot");
		expect(calls).toEqual([]);
		expect(emitted).toEqual([expect.objectContaining({
			runtime: "generic", profileName: "worker", workspaceId: `repo:${path.resolve(home)}`, sessionId: null, type: "operator.command",
			payload: { command: "remember", entryType: "fact", content: "Batches hold 37 items", tags: ["generic", "explicit"] },
		})]);
	});

	it("accepts --host none (and generic) even where a coding host is set up", async () => {
		clearHostEnv();
		const codexHome = withCodexAdapter();
		try {
			const out = JSON.parse(await rememberFromCli(["--host", "none", "--type", "commitment", "--content", "Ship on Fridays", "--profile", "ops", "--home", codexHome, "--workspace-root", home, "--json"]));
			expect(out).toMatchObject({ remembered: true, host: "generic", entryType: "commitment" });
			await rememberFromCli(["x", "--host", "generic", "--home", codexHome, "--workspace-root", home]);
			expect(emitted.map(event => [event.runtime, event.profileName])).toEqual([["generic", "ops"], ["generic", undefined]]);
			expect(calls).toEqual([]);
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("says so when the runtime skipped the hot-memory write", async () => {
		clearHostEnv();
		emitResponse = { actions: [{ type: "mode_skip", status: "skipped", reason: "Automatic hot-memory writes are disabled for the current mode" }] };
		const out = await rememberFromCli(["x", "--host", "none", "--home", home, "--workspace-root", home]);
		expect(out).toMatch(/^Not saved to hot memory .*disabled for the current mode/);
		const json = JSON.parse(await rememberFromCli(["x", "--host", "none", "--home", home, "--workspace-root", home, "--json"]));
		expect(json).toMatchObject({ remembered: false, notSavedReason: "Automatic hot-memory writes are disabled for the current mode" });
	});

	it("cleans up", () => rmSync(home, { recursive: true, force: true }));
});
