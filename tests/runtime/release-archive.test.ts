import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { extract } from "tar";
import { afterEach, describe, expect, it } from "vitest";

import { extractRuntimeReleaseArchive, validateRuntimeReleaseArchive } from "../../src/runtime/release-archive";

// Archives are written byte by byte, so a malicious layout does not depend on what a tar
// writer is willing to produce.
type Entry = { name: string; type: "0" | "1" | "2" | "5" | "6" | "x"; body?: string; linkname?: string; mode?: number };

const field = (block: Buffer, offset: number, length: number, value: string) => {
	block.write(value.slice(0, length), offset, length, "utf8");
};
const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0") + "\0";

const header = (entry: Entry, size: number): Buffer => {
	const block = Buffer.alloc(512);
	field(block, 0, 100, entry.name);
	field(block, 100, 8, octal(entry.mode ?? (entry.type === "5" ? 0o755 : 0o644), 8));
	field(block, 108, 8, octal(0, 8));
	field(block, 116, 8, octal(0, 8));
	field(block, 124, 12, octal(size, 12));
	field(block, 136, 12, octal(0, 12));
	block.write(entry.type, 156, 1, "utf8");
	field(block, 157, 100, entry.linkname ?? "");
	block.write("ustar\0", 257, 6, "latin1");
	block.write("00", 263, 2, "latin1");
	block.fill(0x20, 148, 156);
	let sum = 0;
	for (const byte of block) sum += byte;
	field(block, 148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
	return block;
};

const archive = (entries: Entry[]): Buffer => {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const body = Buffer.from(entry.body ?? "", "utf8");
		blocks.push(header(entry, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512));
	}
	blocks.push(Buffer.alloc(1024));
	return gzipSync(Buffer.concat(blocks));
};

const paxPath = (name: string): Entry => {
	const record = (length: number) => `${length} path=${name}\n`;
	let length = record(0).length;
	while (record(length).length !== length) length = record(length).length;
	return { name: "PaxHeader/long", type: "x", body: record(length) };
};

const bases: string[] = [];
afterEach(() => { for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true }); });

/**
 * A base directory holding the archive, an empty stage and a canary next to it.
 * Anything else appearing in base, or a changed canary, is an escape.
 */
const fixture = (entries: Entry[]) => {
	const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "crosshead-release-archive-")));
	bases.push(base);
	writeFileSync(path.join(base, "outside.txt"), "CANARY\n");
	const tarball = path.join(base, "release.tgz");
	writeFileSync(tarball, archive(entries));
	const stage = path.join(base, "stage");
	mkdirSync(stage);
	return { base, tarball, stage };
};

/**
 * Every path under the stage, with each link resolved by the kernel; none may leave the stage.
 * (Node's JavaScript realpathSync collapses ".." after a link lexically, which hides this escape.)
 */
const walk = (root: string): string[] => readdirSync(root).flatMap(name => {
	const child = path.join(root, name);
	return lstatSync(child).isDirectory() ? [child, ...walk(child)] : [child];
});
const expectContained = (base: string, stage: string) => {
	expect(readdirSync(base).sort()).toEqual(["outside.txt", "release.tgz", "stage"]);
	expect(readFileSync(path.join(base, "outside.txt"), "utf8")).toBe("CANARY\n");
	for (const entry of walk(stage)) {
		let resolved: string;
		try { resolved = realpathSync.native(entry); } catch { continue; }
		expect(resolved === stage || resolved.startsWith(stage + path.sep), `${entry} resolves to ${resolved}`).toBe(true);
	}
};

// GHSA-mhqm-9wj8-w7r4 / GHSA-gvrf-jx37-rjv5: "l1" points at the extraction directory, so
// "l1/../outside.txt" is lexically inside it but really names the file next to it. tar 7.5.22
// creates "esc" and "escdir" pointing outside; tar 8.0.5 refuses them.
const nestedSymlinkEscape: Entry[] = [
	{ name: "l1", type: "2", linkname: "." },
	{ name: "esc", type: "2", linkname: "l1/../outside.txt" },
	{ name: "escdir", type: "2", linkname: "l1/.." },
	{ name: "p/q/r/", type: "5" },
	{ name: "p/q/r/s", type: "2", linkname: "../../.." },
	{ name: "x", type: "2", linkname: "p/q/r/s/../outside.txt" },
	{ name: "escdir/planted.txt", type: "0", body: "written outside\n" },
];

describe("runtime release archive extraction", () => {
	it("extracts a release of regular files and directories, including a PAX long path", async () => {
		const long = `dist/runtime/${"nested/".repeat(16)}module.js`;
		const { base, tarball, stage } = fixture([
			{ name: "package.json", type: "0", body: '{"version":"0.0.0"}\n' },
			{ name: "dist/", type: "5" },
			{ name: "dist/runtime/", type: "5" },
			{ name: "dist/runtime/cli.js", type: "0", body: "module.exports = 1;\n" },
			paxPath(long),
			{ name: "dist/runtime/placeholder.js", type: "0", body: "long\n" },
		]);
		expect(long.length).toBeGreaterThan(100);
		await extractRuntimeReleaseArchive(tarball, stage);
		expect(readFileSync(path.join(stage, "dist/runtime/cli.js"), "utf8")).toBe("module.exports = 1;\n");
		expect(readFileSync(path.join(stage, long), "utf8")).toBe("long\n");
		expectContained(base, stage);
	});

	it.each<[string, Entry[]]>([
		["symlinks whose .. follows an in-archive symlink", nestedSymlinkEscape],
		["a single symlink", [{ name: "link", type: "2", linkname: "../outside" }]],
		["a symlink then a path through it", [{ name: "inner", type: "2", linkname: "." }, { name: "inner/../escaped.txt", type: "0", body: "x" }]],
		["a hard link", [{ name: "hard", type: "1", linkname: "../release.tgz" }]],
		["a FIFO", [{ name: "pipe", type: "6" }]],
		["a parent-directory path", [{ name: "../escaped.txt", type: "0", body: "x" }]],
		["a nested parent-directory path", [{ name: "dist/../../escaped.txt", type: "0", body: "x" }]],
		["an absolute path", [{ name: "/tmp/crosshead-release-archive-absolute.txt", type: "0", body: "x" }]],
		["a backslash parent path", [{ name: "..\\escaped.txt", type: "0", body: "x" }]],
		["a drive-letter path", [{ name: "C:escaped.txt", type: "0", body: "x" }]],
		["a PAX path override to a parent directory", [paxPath("../escaped.txt"), { name: "harmless.txt", type: "0", body: "x" }]],
	])("refuses %s before writing anything", async (_label, entries) => {
		const { base, tarball, stage } = fixture(entries);
		await expect(validateRuntimeReleaseArchive(tarball)).rejects.toThrow(/unsafe or excessive/);
		await expect(extractRuntimeReleaseArchive(tarball, stage)).rejects.toThrow(/unsafe or excessive/);
		expect(readdirSync(stage)).toEqual([]);
		expectContained(base, stage);
		expect(existsSync("/tmp/crosshead-release-archive-absolute.txt")).toBe(false);
	});

	// The release path never reaches tar with such an archive, but tar 8 itself must also keep
	// a nested-symlink archive inside cwd (GHSA-mhqm-9wj8-w7r4 affects tar <= 8.0.1).
	it("tar 8 alone keeps symlinks with .. after an in-archive symlink inside the extraction directory", async () => {
		const { base, tarball, stage } = fixture(nestedSymlinkEscape);
		await extract({ file: tarball, cwd: stage, onwarn: () => {} }).catch(() => {});
		expectContained(base, stage);
		expect(existsSync(path.join(base, "planted.txt"))).toBe(false);
	});
});
