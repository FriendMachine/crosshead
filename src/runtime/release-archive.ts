import { lstatSync, readdirSync, readFileSync, realpathSync } from "fs";
import path from "path";
import { extract, list } from "tar";

/** Limits for a runtime release archive. The published archive is far below each. */
export const RUNTIME_RELEASE_MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;
export const RUNTIME_RELEASE_MAX_ENTRIES = 20_000;

const UNSAFE_ARCHIVE = "Runtime release archive contains unsafe or excessive entries";

type ArchiveEntry = { path: string; type: string; size: number; linkpath?: string };

/**
 * A runtime release contains only regular files and directories at relative paths.
 * Links of any kind, devices, absolute paths, drive letters, `..` segments, backslashes
 * and NUL bytes are refused, so no entry can name or create a path outside the stage.
 */
const safeReleaseEntry = (entry: ArchiveEntry): boolean => {
	if (entry.type !== "File" && entry.type !== "Directory") return false;
	if (entry.linkpath) return false;
	const name = entry.path;
	if (!name || name.includes("\0") || name.includes("\\")) return false;
	if (path.posix.isAbsolute(name) || /^[A-Za-z]:/.test(name)) return false;
	return !name.split("/").includes("..");
};

/**
 * The archive bytes. A path is read once, so every later step sees the same bytes;
 * callers that verified a digest should pass the verified buffer itself.
 */
const archiveBytes = (archive: Uint8Array | string): Uint8Array =>
	typeof archive === "string" ? readFileSync(archive) : archive;

/** Reads the archive headers and refuses it, at the first unsafe entry, before anything is written. */
export const validateRuntimeReleaseArchive = async (archive: Uint8Array | string): Promise<void> => {
	let entries = 0;
	let extractedBytes = 0;
	await list({
		input: archiveBytes(archive),
		strict: true,
		onEntry: (entry) => {
			entries += 1;
			extractedBytes += entry.size;
			// list() awaits onEntry and stops reading when it throws.
			if (entries > RUNTIME_RELEASE_MAX_ENTRIES || extractedBytes > RUNTIME_RELEASE_MAX_EXTRACTED_BYTES || !safeReleaseEntry(entry)) {
				throw new Error(UNSAFE_ARCHIVE);
			}
		},
	});
};

/** The stage must be a real, empty directory: not a symlink, and with nothing planted in it. */
const assertEmptyStage = (stageRoot: string): void => {
	let stat;
	try {
		stat = lstatSync(stageRoot);
	} catch {
		throw new Error("Runtime release stage directory does not exist");
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Runtime release stage must be a real directory, not a symlink");
	if (readdirSync(stageRoot).length > 0) throw new Error("Runtime release stage directory must be empty");
};

/** After extraction, every path under the stage must be a real file or directory inside it. */
const assertStageContained = (stageRoot: string): void => {
	const root = realpathSync.native(stageRoot);
	const pending = [root];
	while (pending.length > 0) {
		const directory = pending.pop()!;
		for (const name of readdirSync(directory)) {
			const child = path.join(directory, name);
			const stat = lstatSync(child);
			if (stat.isDirectory()) pending.push(child);
			else if (!stat.isFile()) throw new Error(UNSAFE_ARCHIVE);
			const resolved = realpathSync.native(child);
			if (resolved !== child || !resolved.startsWith(root + path.sep)) throw new Error(UNSAFE_ARCHIVE);
		}
	}
};

/**
 * Validates a runtime release and extracts it into an empty stage directory. Pass the bytes whose
 * digest was verified: both tar passes read that buffer, so the file cannot change between the
 * digest check, validation and extraction. The same entry rule is applied three times: to the
 * headers before extraction, as the extraction filter (so a differential between the two reads
 * cannot add an entry), and to the extracted tree. tar's own containment checks remain on (no
 * preservePaths).
 */
export const extractRuntimeReleaseArchive = async (archive: Uint8Array | string, stageRoot: string): Promise<void> => {
	const bytes = archiveBytes(archive);
	assertEmptyStage(stageRoot);
	await validateRuntimeReleaseArchive(bytes);
	let refused = false;
	await extract({
		input: bytes,
		cwd: path.resolve(stageRoot),
		strict: true,
		preserveOwner: false,
		filter: (_path, entry) => {
			const safe = safeReleaseEntry(entry);
			if (!safe) refused = true;
			return safe;
		},
	});
	if (refused) throw new Error(UNSAFE_ARCHIVE);
	assertStageContained(stageRoot);
};
