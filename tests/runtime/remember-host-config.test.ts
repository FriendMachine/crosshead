import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Only the HTTP client is replaced: the real Claude Code adapter loads its installed config and
// builds the client for the runtime home that config records.
const clients: Array<{ home: string | undefined; events: Array<Record<string, unknown>> }> = [];
vi.mock("../../src/runtime/local-client", () => ({
	LocalRuntimeClient: class {
		private readonly record: { home: string | undefined; events: Array<Record<string, unknown>> };
		constructor(options: { home?: string } = {}) {
			this.record = { home: options.home, events: [] };
			clients.push(this.record);
		}
		async emitEvent(request: Record<string, unknown>) {
			this.record.events.push(request);
			return { actions: [{ type: "hot_write", status: "completed" }] };
		}
	},
}));

import { rememberFromCli } from "../../src/runtime/cli/remember";

const bases: string[] = [];
afterEach(() => {
	clients.length = 0;
	vi.unstubAllEnvs();
	for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe("crosshead remember in a Claude Code session whose adapter is installed in another runtime home", () => {
	it("saves through the adapter into the runtime home and profile its config records", async () => {
		// The Claude Code adapter was installed into runtime home W with profile "work"; the `crosshead`
		// on PATH exports CROSSHEAD_HOME=D, which has no adapter of any kind.
		const base = mkdtempSync(path.join(tmpdir(), "xhd-remember-host-config-"));
		bases.push(base);
		const W = path.join(base, "home-work"), D = path.join(base, "home-default"), claude = path.join(base, "claude"), project = path.join(base, "proj");
		for (const dir of [path.join(W, "adapters"), D, path.join(claude, "onlybots"), project, path.join(base, "user")]) mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(W, "adapters", "claude-code.json"), JSON.stringify({ name: "claude-code", version: "0", status: "installed", profileName: "work" }));
		writeFileSync(path.join(claude, "onlybots", "claude-code-adapter.json"), JSON.stringify({ marker: "__onlybots_claude_code_adapter__", runtimeHome: W, profileName: "work" }));
		for (const name of ["CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_HOME", "CLAUDE_CODE_HOME", "CROSSHEAD_PROFILE", "ONLYBOTS_PROFILE", "CROSSHEAD_RUNTIME_HOME", "ONLYBOTS_HOME", "ONLYBOTS_RUNTIME_HOME"]) vi.stubEnv(name, "");
		vi.stubEnv("HOME", path.join(base, "user"));
		vi.stubEnv("CROSSHEAD_HOME", D);
		vi.stubEnv("CLAUDE_CONFIG_DIR", claude);
		vi.stubEnv("CLAUDECODE", "1");
		vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s-1");

		const out = JSON.parse(await rememberFromCli(["Prices", "are", "in", "credits", "--workspace-root", project, "--json"]));

		expect(clients.map(client => client.home)).toEqual([W]);
		expect(clients[0]!.events).toEqual([expect.objectContaining({
			runtime: "claude-code", profileName: "work", sessionId: "s-1", workspaceId: `repo:${project}`,
			payload: expect.objectContaining({ command: "remember", content: "Prices are in credits" }),
		})]);
		expect(out).toMatchObject({ remembered: true, host: "claude-code", runtime: "claude-code", runtimeHome: W, profileName: "work" });
	});
});
