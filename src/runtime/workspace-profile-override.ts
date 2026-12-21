import { readFileSync } from "node:fs";
import path from "node:path";
import { isRuntimeProfileName } from "./runtime-env";
import { workspaceDirectoryPath } from "./workspace-identity";

/** A directory whose hooks use another profile. The nearest enclosing override wins,
 * including inside nested repositories, and applies to every binding that fires there. */
export type WorkspaceProfileOverride = { root: string; profile: string };

export const isWorkspaceProfileOverride = (value: unknown): value is WorkspaceProfileOverride => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const { root, profile } = value as Record<string, unknown>;
  return Object.keys(value).length === 2 && typeof root === "string" && path.isAbsolute(root) &&
    typeof profile === "string" && isRuntimeProfileName(profile);
};

const contains = (root: string, directory: string): boolean => {
  const relative = path.relative(root, directory);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
};

/** The nearest override enclosing a resolved directory, if any. */
export const workspaceProfileOverrideFor = (
  policy: { overrides?: WorkspaceProfileOverride[] } | null, directory: string
): WorkspaceProfileOverride | null =>
  (policy?.overrides ?? []).filter((entry) => contains(entry.root, directory))
    .sort((a, b) => b.root.length - a.root.length)[0] ?? null;

/** The override profile for a directory, read without the full hook policy. Host extensions load this
 * inside their own bundled runtime, which cannot resolve Crosshead's npm dependencies. */
export const installedWorkspaceProfile = (home: string, directory: string): string | null => {
  try {
    const policy = JSON.parse(readFileSync(path.join(home, "config", "workspace-hooks.json"), "utf8")) as { version?: unknown; overrides?: unknown } | null;
    if (policy?.version !== 1 || !Array.isArray(policy.overrides) || !policy.overrides.every(isWorkspaceProfileOverride)) return null;
    return workspaceProfileOverrideFor({ overrides: policy.overrides }, workspaceDirectoryPath(directory))?.profile ?? null;
  } catch { return null; }
};
