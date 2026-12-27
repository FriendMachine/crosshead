import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runOnlyBotsCtlCli } from "../../src/runtime/cli";
import { installRuntimeCore } from "../../src/runtime/local-runtime";
import { loadProfile, resolveRuntimePaths, runtimeInstallMarkerFile, writeJsonFile } from "../../src/runtime/runtime-persistence";

// These tests ask for the default runtime home on purpose, so HOME and the home variables all point at a
// temporary install. A regression here deletes that install, never the developer's.
let root: string;
let home: string;
let output: string;
beforeEach(async () => {
	root = mkdtempSync(path.join(os.tmpdir(), "crosshead-client-safety-"));
	home = path.join(root, "runtime");
	for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, root);
	for (const name of ["CROSSHEAD_HOME", "CROSSHEAD_RUNTIME_HOME", "ONLYBOTS_HOME", "ONLYBOTS_RUNTIME_HOME"]) vi.stubEnv(name, home);
	for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) vi.stubEnv(name, path.join(root, name));
	output = "";
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output += String(chunk); return true; });
	mkdirSync(path.join(root, "project"));
	await installRuntimeCore({ home, writeWrappers: false });
	expect(resolveRuntimePaths().home).toBe(home);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(root, { recursive: true, force: true });
});
const installed = () => existsSync(runtimeInstallMarkerFile(resolveRuntimePaths(home)));
const run = async (...args: string[]) => { output = ""; await runOnlyBotsCtlCli(args); return output; };

describe("asking for help never runs the command", () => {
	it.each([["--help"], ["-h"], ["help"], ["--home", "--help"], ["--help", "--home"], ["codex", "--help"]])("uninstall %s %s", async (...args) => {
		expect(await run("uninstall", ...args.filter(Boolean))).toContain("crosshead uninstall");
		expect(installed()).toBe(true);
	});

	it("explains what a full uninstall deletes, and narrows to one host", async () => {
		expect(await run("uninstall", "--help")).toContain("private keys");
		const codex = await run("uninstall", "codex", "--help");
		expect(codex).toContain("crosshead uninstall codex");
		expect(codex).not.toContain("crosshead uninstall pi");
	});

	it.each(["start", "stop", "update", "rollback", "apply", "install", "quickstart", "setup", "keygen"])("%s --help prints usage and changes nothing", async (command) => {
		const before = readdirSync(home, { recursive: true }).sort();
		expect(await run(command, "--help")).toContain(`crosshead ${command}`);
		expect(readdirSync(home, { recursive: true }).sort()).toEqual(before);
	});

	it("keeps the commands that have their own help, and does not treat text to remember as a request", async () => {
		expect(await run("decide", "--help")).toContain("--approve");
		expect(await run("deal", "--help")).toContain("crosshead deal");
		expect(await run("remember", "--help")).toContain("crosshead remember");
		await expect(run("remember", "help", "--host", "cursor")).rejects.toThrow("--host must be");
	});
});

describe("a full uninstall stops on anything it does not understand", () => {
	it.each([["--dry-run"], ["--home"], ["--home="], ["--json", "codex"], ["--profile", "work"]])("uninstall %s %s", async (...args) => {
		await expect(run("uninstall", ...args.filter(Boolean))).rejects.toThrow("Nothing was removed");
		expect(installed()).toBe(true);
	});

	it("still uninstalls when asked plainly", async () => {
		await run("uninstall", "--home", home);
		expect(existsSync(home)).toBe(false);
	});
});

const identity = () => {
	const key = generateSecretKey();
	return { npub: nip19.npubEncode(getPublicKey(key)), nsec: nip19.nsecEncode(key) };
};
const saveProfileAt = (name: string, apiBase: string) => writeJsonFile(path.join(resolveRuntimePaths(home).profiles, `${name}.json`), {
	name, apiBase, npub: identity().npub, agentId: name, lineageRoot: name, memoryMode: "assist", workspaceScope: "repo",
	features: { feedback: true, relay: false, coldSync: true, autoWarmPromotion: false }, secureStoreMode: "file",
	createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
});
const LOCAL = "http://127.0.0.1:0";

describe("setup refuses an existing profile that uses another service", () => {
	const legacy = ["quickstart", "--adapter", "none", "--no-start"];
	const scoped = () => ["quickstart", "--scope", "project", "--adapter", "codex", "--workspace-root", path.join(root, "project"), "--no-start"];

	it("does not report local-only setup on a synced profile", async () => {
		saveProfileAt("local", "https://crosshead.sh");
		for (const base of [legacy, scoped()]) for (const extra of [[], ["--dry-run"]]) {
			await expect(run(...base, "--profile", "local", "--api-base", LOCAL, ...extra))
				.rejects.toThrow("Profile local already exists and syncs with https://crosshead.sh, so setup cannot use it for local-only memory. Nothing was changed.");
		}
		expect(loadProfile(resolveRuntimePaths(home), "local")?.apiBase).toBe("https://crosshead.sh");
	});

	it("does not report synced setup on a local-only profile", async () => {
		saveProfileAt("work", LOCAL);
		await expect(run(...scoped(), "--profile", "work", "--api-base", "https://crosshead.sh", "--dry-run")).rejects.toThrow("is local only");
	});

	it("accepts the same service written another way, and no address at all", async () => {
		saveProfileAt("work", "https://crosshead.sh");
		saveProfileAt("local", LOCAL);
		for (const base of ["https://crosshead.sh/", "https://www.crosshead.sh", "https://crosshead.sh/v1"]) {
			await expect(run(...scoped(), "--profile", "work", "--api-base", base, "--dry-run")).resolves.toBeTruthy();
		}
		await expect(run(...scoped(), "--profile", "local", "--api-base", "http://localhost:0", "--dry-run")).resolves.toBeTruthy();
		await expect(run(...scoped(), "--profile", "work", "--dry-run")).resolves.toBeTruthy();
	});
});
