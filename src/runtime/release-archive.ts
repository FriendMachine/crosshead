import { lstatSync, readdirSync, realpathSync } from "fs";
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

/** Reads the archive headers and refuses it before anything is written. */
export const validateRuntimeReleaseArchive = async (tarballPath: string): Promise<void> => {
	let entries = 0;
	let extractedBytes = 0;
	let unsafe = false;
	await list({
		file: tarballPath,
		strict: true,
		onEntry: (entry) => {
			if (unsafe) return;
			entries += 1;
			extractedBytes += entry.size;
			if (entries > RUNTIME_RELEASE_MAX_ENTRIES || extractedBytes > RUNTIME_RELEASE_MAX_EXTRACTED_BYTES || !safeReleaseEntry(entry)) {
				unsafe = true;
			}
		},
	});
	if (unsafe) throw new Error(UNSAFE_ARCHIVE);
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
 * Validates a downloaded runtime release and extracts it into an empty stage directory.
 * The same entry rule is applied three times: to the headers before extraction, as the
 * extraction filter (so a differential between the two reads cannot add an entry), and
 * to the extracted tree. tar's own containment checks remain on (no preservePaths).
 */
export const extractRuntimeReleaseArchive = async (tarballPath: string, stageRoot: string): Promise<void> => {
	await validateRuntimeReleaseArchive(tarballPath);
	let refused = false;
	await extract({
		file: tarballPath,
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
