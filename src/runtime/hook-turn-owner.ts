import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { assertManagedFilePath } from "./adapter-utils";
import { writeJsonFile, type RuntimePaths } from "./runtime-persistence";

const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// Interrupted turns and provisional Hermes failures can have no final
// callback. Sweep their anonymous markers at most once a day per home.
const pruneOwners = (directory: string) => {
  const day = 86_400_000;
  const now = Date.now();
  const marker = path.join(directory, "last-sweep.json");
  try {
    try { if (now - lstatSync(marker).mtimeMs < day) return; } catch { /* First run. */ }
    writeJsonFile(marker, { at: now });
    for (const name of readdirSync(directory)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const file = path.join(directory, name);
      try {
	const stat = lstatSync(file);
	if (stat.isFile() && now - stat.mtimeMs > 30 * day) rmSync(file, { force: true });
      } catch { /* Another host may have finished this turn. */ }
    }
  } catch { /* Cleanup must never interfere with a new prompt. */ }
};

// A workspace can switch A -> B -> A without changing the session ID. Keep
// the *latest* prompt's owner outside profile state. Store no transcript or
// raw identifiers. Native plugins supply a stable turn key and may overlap.
export const hookTurnOwner = (paths: RuntimePaths, host: string, session: string, nativeTurn?: string) => {
  const file = path.join(paths.state, "turn-owners", digest([host, session, nativeTurn]) + ".json");
  assertManagedFilePath(file, paths.state);
  const matches = (owner: string, turnId: string | null) => {
    if (!turnId) return false;
    try { return JSON.parse(readFileSync(file, "utf8")).owner === digest([owner, turnId]); }
    catch { return false; }
  };
  return {
    begin: (owner: string, turnId: string) => {
      writeJsonFile(file, { owner: digest([owner, turnId]) });
      pruneOwners(path.dirname(file));
    },
    matches,
    present: () => {
      try { lstatSync(file); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
    },
    clear: () => rmSync(file, { force: true }),
  };
};
