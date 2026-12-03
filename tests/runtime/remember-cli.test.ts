import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ host: string; input: Record<string, unknown> }> = [];
// The adapters are stubbed; their config loaders stay real, since they decide whether a host is set up.
vi.mock("../../src/runtime/claude-code-adapter", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/runtime/claude-code-adapter")>()),
	ClaudeCodeRuntimeAdapter: { fromInstalled: () => ({ remember: async (input: Record<string, unknown>) => { calls.push({ host: "claude-code", input }); } }) },
}));
vi.mock("../../src/runtime/codex-adapter", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/runtime/codex-adapter")>()),
	CodexRuntimeAdapter: { fromInstalled: () => ({ remember: async (input: Record<string, unknown>) => { calls.push({ host: "codex", input }); } }) },
}));

const emitted: Array<Record<string, unknown>> = [];
let emitResponse: Record<string, unknown> = { actions: [{ type: "hot_write", status: "completed" }] };
vi.mock("../../src/runtime/local-client", () => ({
	LocalRuntimeClient: class { async emitEvent(request: Record<string, unknown>) { emitted.push(request); return emitResponse; } },
}));

import { rememberFromCli } from "../../src/runtime/cli/remember";

// Host configs are read from the host's home (CLAUDE_CONFIG_DIR, CODEX_HOME, else under HOME), so
// every test points those at an empty directory instead of the developer's real ~/.claude and ~/.codex.
const isolatedHome = mkdtempSync(path.join(tmpdir(), "xhd-remember-cli-user-"));
const clearHostEnv = () => {
	for (const name of ["CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_HOME", "CLAUDE_CODE_HOME", "CROSSHEAD_PROFILE", "ONLYBOTS_PROFILE"]) vi.stubEnv(name, "");
	vi.stubEnv("HOME", isolatedHome);
	vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(isolatedHome, ".claude"));
};
/** A Claude Code host home whose Crosshead adapter config records runtime home `runtimeHome`. */
const withClaudeConfig = (runtimeHome: string, profileName: string): string => {
	const claudeDir = mkdtempSync(path.join(tmpdir(), "xhd-remember-cli-claude-"));
	mkdirSync(path.join(claudeDir, "onlybots"), { recursive: true });
	writeFileSync(path.join(claudeDir, "onlybots", "claude-code-adapter.json"), JSON.stringify({ marker: "__onlybots_claude_code_adapter__", runtimeHome, profileName }));
	return claudeDir;
};
const withAdapter = (name: string, profileName: string | null = null): string => {
	const adapterHome = mkdtempSync(path.join(tmpdir(), `xhd-remember-cli-${name}-`));
	mkdirSync(path.join(adapterHome, "adapters"), { recursive: true });
	writeFileSync(path.join(adapterHome, "adapters", `${name}.json`), JSON.stringify({ name, version: "0.0.0", status: "installed", profileName }));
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
		clearHostEnv();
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

	it("refuses a session's host that Crosshead does not manage, and saves generically only with --host none", async () => {
		clearHostEnv();
		// An --adapter none agent started from a Claude Code shell inherits its variables; so does a
		// Claude Code session whose adapter lives in another runtime home. Neither is saved silently.
		vi.stubEnv("CLAUDE_CODE_SESSION_ID", "session-123");
		vi.stubEnv("CLAUDECODE", "1");
		await expect(rememberFromCli(["Prices", "are", "in", "credits", "--home", home, "--workspace-root", home]))
			.rejects.toThrow(/This is a Claude Code session, but Crosshead does not manage Claude Code here.*Pass --host none/);
		expect(emitted).toEqual([]);
		await rememberFromCli(["Prices", "are", "in", "credits", "--host", "none", "--home", home, "--workspace-root", home]);
		expect(calls).toEqual([]);
		expect(emitted).toEqual([expect.objectContaining({ runtime: "generic", sessionId: null })]);
		// With only Codex set up here, the Claude Code session is not Codex's: ask for --host.
		const codexHome = withCodexAdapter();
		try {
			await expect(rememberFromCli(["x", "--home", codexHome])).rejects.toThrow(/Pass --host codex, or --host none/);
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("uses the runtime home and profile that Claude Code's own adapter config records, not the home this shell resolves", async () => {
		clearHostEnv();
		vi.stubEnv("CLAUDECODE", "1");
		const otherHome = mkdtempSync(path.join(tmpdir(), "xhd-remember-cli-default-"));
		const claudeDir = withClaudeConfig("/srv/crosshead-work", "work");
		vi.stubEnv("CLAUDE_CONFIG_DIR", claudeDir);
		vi.stubEnv("CROSSHEAD_HOME", otherHome);
		try {
			const out = await rememberFromCli(["Prices", "are", "in", "credits", "--workspace-root", home]);
			expect(calls).toEqual([{ host: "claude-code", input: expect.objectContaining({ content: "Prices are in credits" }) }]);
			expect(emitted).toEqual([]);
			expect(out).toContain("runtime claude-code, profile work, runtime home /srv/crosshead-work");
		} finally {
			rmSync(otherHome, { recursive: true, force: true });
			rmSync(claudeDir, { recursive: true, force: true });
		}
	});

	it("asks for --host when both a Claude Code and a Codex session are in the environment", async () => {
		clearHostEnv();
		vi.stubEnv("CLAUDECODE", "1");
		vi.stubEnv("CODEX_THREAD_ID", "thread-1");
		const bothHome = withAdapter("codex");
		mkdirSync(path.join(bothHome, "adapters"), { recursive: true });
		writeFileSync(path.join(bothHome, "adapters", "claude-code.json"), JSON.stringify({ name: "claude-code", version: "0.0.0", status: "installed" }));
		try {
			await expect(rememberFromCli(["x", "--home", bothHome, "--workspace-root", home]))
				.rejects.toThrow(/Both Claude Code and Codex session variables are set.*pass --host claude-code or --host codex, or --host none/);
			// With only one of them set up, it is still ambiguous which session runs the command.
			const codexOnly = withCodexAdapter();
			try {
				await expect(rememberFromCli(["x", "--home", codexOnly, "--workspace-root", home])).rejects.toThrow(/Both Claude Code and Codex/);
			} finally {
				rmSync(codexOnly, { recursive: true, force: true });
			}
			expect(calls).toEqual([]);
			await rememberFromCli(["x", "--host", "codex", "--home", bothHome, "--workspace-root", home]);
			expect(calls).toEqual([{ host: "codex", input: expect.objectContaining({ sessionId: "thread-1" }) }]);
		} finally {
			rmSync(bothHome, { recursive: true, force: true });
		}
	});

	it("asks for an explicit --host none where only another adapter (Pi) is set up, naming its profile", async () => {
		clearHostEnv();
		const piHome = withAdapter("pi", "research");
		try {
			await expect(rememberFromCli(["x", "--home", piHome, "--workspace-root", home]))
				.rejects.toThrow(/has the pi \(profile research\) adapter, which remember cannot save through\. Pass --host none to save under the generic runtime, with --profile research/);
			expect(emitted).toEqual([]);
			// --host none uses --profile, else CROSSHEAD_PROFILE, else the runtime home's default; not the Pi adapter's.
			const plain = JSON.parse(await rememberFromCli(["x", "--host", "none", "--home", piHome, "--workspace-root", home, "--json"]));
			expect(plain).toMatchObject({ host: "generic", runtime: "generic", profileName: "default", runtimeHome: path.resolve(piHome) });
			const research = JSON.parse(await rememberFromCli(["x", "--host", "none", "--profile", "research", "--home", piHome, "--workspace-root", home, "--json"]));
			expect(research).toMatchObject({ host: "generic", profileName: "research" });
			expect(emitted.map(event => [event.runtime, event.profileName])).toEqual([["generic", undefined], ["generic", "research"]]);
		} finally {
			rmSync(piHome, { recursive: true, force: true });
		}
	});

	it("uses Codex when asked and accepts an entry type", async () => {
		clearHostEnv();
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

	it("cleans up", () => {
		rmSync(home, { recursive: true, force: true });
		rmSync(isolatedHome, { recursive: true, force: true });
	});
});
