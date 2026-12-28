import { SAFE_GIT_ARGS } from "./safe-git";
import { isRuntimeProfileForBinding } from "./runtime-profile-validation";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { assertManagedFilePath, shellQuote, writeManagedFile } from "./adapter-utils";
import { HOST_HOOK_EVENTS, PLUGIN_DISPATCH_CAPABILITY, renderHostHookGroups, type HookHost } from "./host-hook-spec";
import { homedir } from "node:os";
import { acquireWorkspaceSetupKernelLock } from "./daemon-kernel-lock";
import { workspaceDirectoryPath as directoryPath, workspaceRepositoryRoot as repositoryRoot, workspaceProjectRoot } from "./workspace-identity";
export { workspaceProjectRoot } from "./workspace-identity";
import { loadProfile, profileFile, resolveRuntimePaths, type RuntimePaths } from "./runtime-persistence";
import { isLocalOnlyRuntimeProfile, legacyOwnerFile, localHotMemoryAdoptionSnapshot, planLegacyLocalHotOwner, planLocalHotMemoryAdoption } from "./local-hot-memory";
import { isRuntimeProfileName, resolveClaudeCodeHostHome, resolveCodexHostHome, resolveCrossheadProfile } from "./runtime-env";
import { taskEvidenceCaptureEnabled } from "./task-evidence";
import { isWorkspaceProfileOverride, workspaceProfileOverrideFor, type WorkspaceProfileOverride } from "./workspace-profile-override";
export { workspaceProfileOverrideFor, type WorkspaceProfileOverride } from "./workspace-profile-override";

export type HookScope = "project" | "all" | "manual";
export type WorkspaceHookBinding = {
  id: string;
  host: HookHost;
  root: string | null;
  hostHome: string;
  profile: string;
  sourceExcerpts: boolean;
  registration?: "project" | "user";
  legacyUnscoped?: boolean;
  legacyBefore?: string;
  legacyNpub?: string;
};

type ExcerptOptOut = Pick<WorkspaceHookBinding, "host" | "root">;
type HookPolicy = { excerptOptOuts?: ExcerptOptOut[]; version: 1; scope: HookScope; bindings: WorkspaceHookBinding[]; overrides?: WorkspaceProfileOverride[] };
type Settings = Record<string, unknown>;
type Edit = { file: string; root: string; before: string | null; after: string; executable?: boolean };
const hosts: HookHost[] = ["codex", "claude-code"];
const policyFile = (paths: RuntimePaths): string => path.join(paths.config, "workspace-hooks.json");
const object = (value: unknown): value is Settings => value !== null && typeof value === "object" && !Array.isArray(value);
const bindingId = /^[a-f0-9-]{36}$/;
const isBinding = (value: unknown): value is WorkspaceHookBinding =>
  object(value) && typeof value.id === "string" && bindingId.test(value.id) &&
  (value.host === "codex" || value.host === "claude-code") &&
  (value.root === null || (typeof value.root === "string" && path.isAbsolute(value.root))) &&
  typeof value.hostHome === "string" && path.isAbsolute(value.hostHome) &&
  typeof value.profile === "string" && isRuntimeProfileName(value.profile) && typeof value.sourceExcerpts === "boolean" &&
  (value.registration === undefined || value.registration === "project" || value.registration === "user") &&
  (value.legacyUnscoped === undefined || typeof value.legacyUnscoped === "boolean") &&
  (value.legacyBefore === undefined || (typeof value.legacyBefore === "string" && Number.isFinite(Date.parse(value.legacyBefore)))) &&
  (value.legacyNpub === undefined || typeof value.legacyNpub === "string");

const readText = (file: string): string | null => {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

export const readWorkspaceHookPolicy = (paths: RuntimePaths): HookPolicy | null => {
  const file = policyFile(paths);
  assertManagedFilePath(file, paths.home);
  return parseWorkspaceHookPolicy(paths, file, readText(file));
};

const parseWorkspaceHookPolicy = (paths: RuntimePaths, file: string, text: string | null): HookPolicy | null => {
  if (text === null) return null;
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error(`Invalid Crosshead workspace hook settings in ${file}. Run crosshead workspace repair --home ${shellQuote(paths.home)} to preserve the damaged file and pause automatic hooks.`); }
  if (!object(data) || data.version !== 1 || !Array.isArray(data.bindings) || !data.bindings.every(isBinding) ||
      (data.scope !== "project" && data.scope !== "all" && data.scope !== "manual") ||
      (data.scope === "manual" && data.bindings.length > 0) ||
      data.bindings.some((binding) => (binding.root === null) !== (data.scope === "all")) ||
      (data.excerptOptOuts !== undefined && (!Array.isArray(data.excerptOptOuts) ||
	!data.excerptOptOuts.every(entry => object(entry) && (entry.host === "codex" || entry.host === "claude-code") &&
	  (entry.root === null || (typeof entry.root === "string" && path.isAbsolute(entry.root)))))) ||
      (data.overrides !== undefined && (!Array.isArray(data.overrides) || !data.overrides.every(isWorkspaceProfileOverride) ||
        new Set(data.overrides.map((entry) => entry.root)).size !== data.overrides.length))) {
    throw new Error(`Invalid Crosshead workspace hook settings in ${file}. Run crosshead workspace repair --home ${shellQuote(paths.home)} to preserve the damaged file and pause automatic hooks.`);
  }
  const overrides = data.overrides as WorkspaceProfileOverride[] | undefined;
  const excerptOptOuts = data.excerptOptOuts as ExcerptOptOut[] | undefined;
  return { version: 1, scope: data.scope, bindings: data.bindings, ...(excerptOptOuts?.length ? { excerptOptOuts } : {}), ...(overrides?.length ? { overrides } : {}) };
};

/** The override profile for a directory, for commands run without --profile. */
export const workspaceProfileForDirectory = (home: string | undefined, directory: string): string | null => {
  try {
    return workspaceProfileOverrideFor(readWorkspaceHookPolicy(resolveRuntimePaths(home)), directoryPath(directory))?.profile ?? null;
  } catch { return null; }
};

type InvocationLocation = { directory: string; repository: string | null };

const appliesIn = (binding: WorkspaceHookBinding, directory: string, repo: string | null): boolean => {
  if (binding.root === null) return true;
  const relative = path.relative(binding.root, directory);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return false;
  return repo === null || repo === binding.root;
};

/** undefined uses legacy dispatch; null skips the invocation, including stale hooks. */
export const workspaceHookForInvocation = (
  policy: HookPolicy | null, host: HookHost, id: string | boolean | undefined, directory: string, location?: InvocationLocation
): { binding: WorkspaceHookBinding; root: string } | null | undefined => {
  if (!policy) return id === undefined ? undefined : null;
  const binding = policy.bindings.find((entry) => entry.host === host && entry.id === id);
  if (!binding) return null;
  let resolved: string;
  try { resolved = location?.directory ?? directoryPath(directory); } catch { return null; }
  const repo = location ? location.repository : repositoryRoot(resolved);
  if (!appliesIn(binding, resolved, repo)) return null;
  // Within plain directories, the closest explicit binding wins.
  if (binding.root && policy.bindings.some((other) =>
    other.host === host && other.root && other.root.length > binding.root!.length && appliesIn(other, resolved, repo))) return null;
  const override = workspaceProfileOverrideFor(policy, resolved);
  // Outside a repository, the override directory is the workspace, so its subdirectories share memory.
  const root = binding.root ?? repo ?? override?.root ?? resolved;
  if (!override || override.profile === binding.profile) return { binding, root };
  const { legacyUnscoped: _unscoped, legacyBefore: _before, legacyNpub: _npub, ...rest } = binding;
  return { binding: { ...rest, profile: override.profile }, root };
};

const hookFile = (binding: WorkspaceHookBinding): string =>
  binding.root && binding.registration !== "user"
    ? path.join(binding.root, binding.host === "codex" ? ".codex/hooks.json" : ".claude/settings.local.json")
    : path.join(binding.hostHome, binding.host === "codex" ? "hooks.json" : "settings.json");

/** Every settings file and launcher that refreshing the workspace hooks may
 * rewrite. Saved memory is left out: it is never rolled back. */
export const workspaceHookFiles = (paths: RuntimePaths): string[] => {
  const policy = readWorkspaceHookPolicy(paths);
  if (!policy) return [];
  let planned: string[] = [];
  try {
    planned = planWorkspaceHooks({ home: paths.home, scope: policy.scope, targets: [], refresh: true }).edits
      .map(edit => edit.file).filter(file => !file.startsWith(paths.state + path.sep));
  } catch { /* The refresh itself reports why it cannot run. */ }
  return [...new Set([
    ...planned,
    policyFile(paths),
    ...hosts.flatMap(host => ["crosshead", "onlybots"].map(name => path.join(paths.bin, `${name}-${host}-hook`))),
    ...policy.bindings.flatMap(binding => [hookFile(binding), path.join(binding.hostHome, binding.host === "codex" ? "hooks.json" : "settings.json")]),
  ])];
};

const canonicalPlannedPath = (target: string): string => {
  const suffix: string[] = [];
  for (let current = path.resolve(target);; current = path.dirname(current)) {
    try { return path.join(realpathSync(current), ...suffix); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(current) === current) throw error;
      suffix.unshift(path.basename(current));
    }
  }
};

const projectHookPath = (host: HookHost): string => host === "codex" ? ".codex/hooks.json" : ".claude/settings.local.json";
const projectGitInfo = (root: string): { tracked: Set<string>; ignore: { file: string; root: string } } | null => {
  try {
    const tracked = execFileSync("git", [...SAFE_GIT_ARGS, "-C", root, "ls-files", "-z", "--", ...hosts.map(projectHookPath)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
    const exclude = execFileSync("git", [...SAFE_GIT_ARGS, "-C", root, "rev-parse", "--git-path", "info/exclude"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
    if (!exclude) return null;
    const file = path.resolve(root, exclude);
    return { tracked: new Set(tracked.split("\0").filter(Boolean)), ignore: { file, root: path.dirname(file) } };
  } catch { return null; }
};
const localHookIgnore = (host: HookHost): string => `# Crosshead local ${host} hook settings\n/${projectHookPath(host)}\n`;
const oldCodexHookIgnore = "# Crosshead local hook settings\n/.codex/hooks.json\n";

const hostHome = (host: HookHost, options: { codexHome?: string; claudeHome?: string }): string =>
  host === "codex" ? resolveCodexHostHome(options.codexHome) : resolveClaudeCodeHostHome(options.claudeHome);

const hookPrefix = (paths: RuntimePaths, host: HookHost): string =>
  `${shellQuote(path.join(realHome(paths.home), "bin", "crosshead"))} host-hook ${host} `;

const invokesLegacyHook = (command: string, wrapper: string, runtimeHomes: string[], host: HookHost): boolean => {
  const executable = [shellQuote(wrapper), wrapper].find((token) => command.startsWith(`${token} `));
  if (!executable) return false;
  const args = command.slice(executable.length).trimStart();
  const homeFlag = host === "codex" ? "--codex-home" : "--claude-home";
  return HOST_HOOK_EVENTS.some(({ event }) => [event, shellQuote(event)].some((token) => {
    if (args === token) return true;
    return runtimeHomes.some((home) => [home, shellQuote(home)].some((value) => {
      const prefix = `${token} --home ${value}`;
      if (args === prefix) return true;
      const hostPrefix = `${prefix} ${homeFlag} `;
      if (!args.startsWith(hostPrefix)) return false;
      const argument = args.slice(hostPrefix.length);
      // The installers end the command with one absolute host-home argument.
      return /^'\/(?:[^']|'"'"')*'$/.test(argument) || /^\/[\w./-]*$/.test(argument);
    }));
  }));
};

const bindingCommands = (paths: RuntimePaths, binding: WorkspaceHookBinding, includeDisabled = false) =>
  renderHostHookGroups(binding.host, (event) =>
    `${hookPrefix(paths, binding.host)}${event} --home ${shellQuote(realHome(paths.home))} --binding ${binding.id} --source-excerpts ${binding.sourceExcerpts ? "on" : "off"}`)
    .filter(([event]) => includeDisabled || binding.sourceExcerpts || (event !== "PostToolUse" && event !== "PostToolUseFailure"));

const invokesScopedHook = (command: string, paths: RuntimePaths, host: HookHost): boolean => {
  // Accept only the exact generated shell form, with both paths resolving to
  // this runtime. This also recognizes earlier installs through a home symlink.
  const quoted = "'(?:[^']|'\"'\"')*'";
  const events = HOST_HOOK_EVENTS.map(({ event }) => event).join("|");
  const match = new RegExp(`^(${quoted}) host-hook ${host} (${events}) --home (${quoted}) --binding [a-f0-9-]{36}( --source-excerpts (on|off))?$`).exec(command);
  if (!match) return false;
  const unquote = (token: string) => token.slice(1, -1).replace(/'"'"'/g, "'");
  const executable = unquote(match[1]!), home = unquote(match[3]!);
  if (shellQuote(executable) !== match[1] || shellQuote(home) !== match[3] || !path.isAbsolute(home) || !path.isAbsolute(executable)) return false;
  try {
    return realpathSync(home) === realpathSync(paths.home) &&
      realpathSync(executable) === realpathSync(path.join(paths.bin, "crosshead"));
  } catch { return false; }
};

const settings = (file: string, text: string | null): Settings => {
  if (text === null) return {};
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`Invalid JSON in ${file}`); }
  if (!object(value) || (value.hooks !== undefined && !object(value.hooks))) {
    throw new Error(`Expected a settings object with a hooks object in ${file}`);
  }
  return value;
};

const removeCommands = (data: Settings, remove: (command: string) => boolean): void => {
  if (!object(data.hooks)) return;
  for (const [event, groups] of Object.entries(data.hooks)) {
    if (!Array.isArray(groups)) continue;
    data.hooks[event] = groups.flatMap((group: unknown) => {
      if (!object(group) || !Array.isArray(group.hooks)) return [group];
      const hooks = group.hooks.filter((handler: unknown) => !object(handler) ||
	typeof handler.command !== "string" || !remove(handler.command));
      return hooks.length === group.hooks.length ? [group] : hooks.length ? [{ ...group, hooks }] : [];
    });
    if (Array.isArray(data.hooks[event]) && (data.hooks[event] as unknown[]).length === 0 && groups.length > 0) {
      delete data.hooks[event];
    }
  }
};

const workspaceHookStateBase = (paths: RuntimePaths, binding: WorkspaceHookBinding, root: string): string =>
  path.join(paths.state, "workspace-hooks", binding.id, createHash("sha256").update(root).digest("hex"));

const receiptFile = (paths: RuntimePaths, binding: WorkspaceHookBinding, root: string, source: "startup" | "resume"): string =>
  `${workspaceHookStateBase(paths, binding, root)}-${source}.json`;

export const recordWorkspaceHookStart = (
  paths: RuntimePaths, binding: WorkspaceHookBinding, root: string, source: string | null
): void => {
  if (source !== "startup" && source !== "resume") return;
  writeManagedFile(receiptFile(paths, binding, root, source), JSON.stringify({
    profile: binding.profile, workspaceRoot: root, observedAt: new Date().toISOString(),
  }), paths.home);
};

// Profile overrides keep the binding ID. A Stop after a switch or key rotation
// must never recover the previous owner's prompt, pack or task evidence.
export const workspaceHookStateFile = (
  paths: RuntimePaths, binding: WorkspaceHookBinding | undefined, host: HookHost, root: string,
  profile: { name: string; apiBase: string; npub: string }
): string => {
  const key = createHash("sha256").update(JSON.stringify([host, root, profile.name, profile.apiBase, profile.npub])).digest("hex");
  return path.join(paths.state, "workspace-hooks", binding?.id ?? "global-" + host, key + ".json");
};

export const matchingStopTurn = <T extends {
  workspaceId: string; sessionId: string | null; turnId: string | null; updatedAt: string;
}>(state: { activeTurns: Record<string, T>; workspaceId: string }, session: string | null, id: string | null): T | null => {
  // Both hosts can omit the turn ID. Never use top-level SessionStart state
  // as evidence that a prompt was observed for this session.
  const turns = Object.values(state.activeTurns).filter(t =>
    t.workspaceId === state.workspaceId && t.turnId && (!session || t.sessionId === session) && (!id || t.turnId === id)
  );
  if (!session && turns.length !== 1) return null;
  return turns.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).at(-1) ?? null;
};

export const inspectWorkspaceHooks = (home?: string, directory?: string) => {
  const paths = resolveRuntimePaths(home);
  let policy: HookPolicy | null = null;
  let error: string | null = null;
  let workspaceError: string | null = null;
  let resolved: string | null = null;
  let location: InvocationLocation | undefined;
  try { policy = readWorkspaceHookPolicy(paths); } catch (caught) { error = String((caught as Error).message); }
  try {
    resolved = directory ? directoryPath(directory) : null;
    if (resolved) location = { directory: resolved, repository: repositoryRoot(resolved) };
  }
  catch { workspaceError = `Workspace directory is unavailable: ${directory}`; }
  const shellProfile = resolved ? resolveCrossheadProfile() : undefined;
  const bindings = (workspaceError ? [] : policy?.bindings ?? []).flatMap((binding) => {
    if (!resolved) return [binding];
    const scoped = workspaceHookForInvocation(policy, binding.host, binding.id, resolved, location);
    return scoped ? [scoped.binding] : [];
  });
  return {
    scope: error ? "invalid" as const : policy?.scope ?? "legacy",
    error, workspaceError, workspace: resolved,
    overrides: policy?.overrides ?? [],
    override: resolved && !workspaceError ? workspaceProfileOverrideFor(policy, resolved) : null,
    bindings: bindings.map((binding) => {
      const file = hookFile(binding);
      let configured = false;
      try {
	const hooks = settings(file, readText(file)).hooks;
	configured = object(hooks) && bindingCommands(paths, binding).every(([event, group]) => {
	  const groups = hooks[event];
	  return Array.isArray(groups) && groups.some((entry) => object(entry) && entry.matcher === group.matcher &&
	    Array.isArray(entry.hooks) && entry.hooks.some((handler) =>
	      object(handler) && handler.type === "command" && handler.command === group.hooks[0]!.command));
	});
      } catch { /* Invalid or removed settings are reported as missing. */ }
      const observation = (source: "startup" | "resume") => {
	const expectedRoot = binding.root ?? (resolved ? location!.repository ?? workspaceProfileOverrideFor(policy, resolved)?.root ?? resolved : null);
	if (!expectedRoot) return null;
	try {
	  const receipt = JSON.parse(readText(receiptFile(paths, binding, expectedRoot, source)) ?? "null") as Settings | null;
	  return receipt?.profile === binding.profile && receipt.workspaceRoot === expectedRoot
	    ? receipt : null;
	} catch { return null; }
      };
      let profile: ReturnType<typeof loadProfile> = null;
      let profileState: "ready" | "missing" | "invalid" = "missing";
      try {
	profile = loadProfile(paths, binding.profile);
	profileState = profile === null ? (existsSync(profileFile(paths, binding.profile)) ? "invalid" : "missing") : isRuntimeProfileForBinding(profile, binding.profile) ? "ready" : "invalid";
      } catch { profileState = "invalid"; }
      return {
	...binding, file, configured, profileState,
	profileWarning: shellProfile && isRuntimeProfileName(shellProfile) && shellProfile !== binding.profile
	  ? `Profile mismatch. This shell selects ${shellProfile} for CLI commands, but ${binding.host} hooks use ${binding.profile}. Check your environment or use crosshead workspace profile set --profile <name> in the project.`
	  : null,
	memoryMode: profileState === "ready" ? profile!.memoryMode : null,
	startup: configured ? observation("startup") : null,
	resume: configured ? observation("resume") : null,
      };
    }),
  };
};

export type WorkspaceHookTarget = {
  directory: string;
  hosts: HookHost[];
  profile: string;
  /** An implicit selection must still match the binding seen at the prompt. */
  expectedProfile?: string | null;
  sourceExcerpts?: boolean;
};

type PlanOptions = {
  home?: string;
  codexHome?: string;
  claudeHome?: string;
  scope: HookScope;
  targets: WorkspaceHookTarget[];
  remove?: { directory: string; hosts: HookHost[] };
  removeHost?: HookHost;
  cleanup?: boolean;
  refresh?: boolean;
  createsProfiles?: boolean;
};

export const planWorkspaceHooks = (options: PlanOptions) => {
  const paths = resolveRuntimePaths(options.home);
  // Apply must compare against the exact settings used to build the plan.
  const file = policyFile(paths);
  assertManagedFilePath(file, paths.home);
  const before = readText(file);
  const previous = parseWorkspaceHookPolicy(paths, file, before);
  const policy: HookPolicy = {
    version: 1, scope: options.scope,
    bindings: previous?.scope === options.scope ? [...previous.bindings] : [],
  };
  // Bindings disappear on scope changes and manual setup. Keep the privacy choice
  // independently, including for hosts omitted from an intermediate setup.
  let optOuts = [...(previous?.excerptOptOuts ?? [])];
  for (const { host, root, sourceExcerpts } of previous?.bindings ?? []) {
    if (!sourceExcerpts && !optOuts.some(o => o.host === host && o.root === root)) optOuts.push({ host, root });
  }
  if (previous?.overrides?.length) policy.overrides = previous.overrides;
  if (options.removeHost) policy.bindings = policy.bindings.filter((binding) => binding.host !== options.removeHost);
  if (options.remove) {
    const root = existsSync(options.remove.directory) ? workspaceProjectRoot(options.remove.directory) : path.resolve(options.remove.directory);
    policy.bindings = policy.bindings.filter((binding) =>
      binding.root !== root || !options.remove!.hosts.includes(binding.host));
  }
  const planned = new Set<string>();
  const gitByRoot = new Map<string, ReturnType<typeof projectGitInfo>>();
  const gitInfo = (root: string) => {
    if (!gitByRoot.has(root)) gitByRoot.set(root, projectGitInfo(root));
    return gitByRoot.get(root) ?? null;
  };
  for (const target of options.targets) {
    if (!isRuntimeProfileName(target.profile)) throw new Error(`Invalid profile name: ${target.profile}`);
    const root = options.scope === "all" ? null : workspaceProjectRoot(target.directory);
    if (root && (root === path.parse(root).root || root === realHome(homedir()))) {
      throw new Error("Choose a project directory inside your home, or select all projects explicitly.");
    }
    for (const host of target.hosts) {
      const key = JSON.stringify([root, host]);
      if (planned.has(key)) throw new Error(`Choose one profile per host in ${root ?? "all projects"}.`);
      planned.add(key);
      const existing = policy.bindings.find((binding) => binding.root === root && binding.host === host);
      if (target.expectedProfile !== undefined && (existing?.profile ?? null) !== target.expectedProfile) {
	throw new Error("The saved host profile changed during setup. Run setup again to review it.");
      }
      const resolvedHome = hostHome(host, options);
      const info = root ? gitInfo(root) : null;
      const registration = root && (!info || info.tracked.has(projectHookPath(host))) ? "user" : "project";
      const selectedProfile = loadProfile(paths, target.profile);
      const inheritLegacy = existing?.profile === target.profile && existing.legacyNpub === selectedProfile?.npub;
      const legacyUnscoped = (inheritLegacy ? existing?.legacyUnscoped : undefined) ?? (!previous && root !== null && Boolean(selectedProfile) &&
	new Set(options.targets.filter((entry) => entry.profile === target.profile).map((entry) => workspaceProjectRoot(entry.directory))).size === 1);
      const optedOut = optOuts.some(o => o.host === host && (!root || !o.root || o.root === root));
      const sourceExcerpts = target.sourceExcerpts ?? existing?.sourceExcerpts ?? (!optedOut && taskEvidenceCaptureEnabled());
      if (target.sourceExcerpts === true) {
	optOuts = optOuts.filter(o => o.host !== host || (root !== null && o.root !== root));
      }
      if (existing?.profile === target.profile && existing.sourceExcerpts === sourceExcerpts &&
	  existing.hostHome === resolvedHome && (existing.registration ?? "project") === registration) continue;
      policy.bindings = policy.bindings.filter((binding) => binding !== existing);
      policy.bindings.push({ id: randomUUID(), root, host, hostHome: resolvedHome, profile: target.profile, sourceExcerpts, registration, legacyUnscoped,
	...(legacyUnscoped ? { legacyBefore: inheritLegacy ? existing?.legacyBefore ?? new Date().toISOString() : new Date().toISOString(), legacyNpub: selectedProfile!.npub } : {}) });
    }
  }

  // Active bindings already store their choice.
  optOuts = optOuts.filter(o => !policy.bindings.some(b => b.host === o.host && b.root === o.root));
  if (optOuts.length) policy.excerptOptOuts = optOuts;
  const projectRoots = [...new Set(policy.bindings.flatMap(binding => binding.root ? [canonicalPlannedPath(binding.root)] : []))];
  for (const binding of policy.bindings) {
    if (binding.registration !== "user" || !binding.root) continue;
    const target = canonicalPlannedPath(hookFile(binding));
    if (projectRoots.some(root => { const relative = path.relative(root, target); return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)); })) {
      throw new Error(`Choose ${binding.host === "codex" ? "--codex-home" : "--claude-home"} outside the selected projects: private user hook settings would be written inside a project.`);
    }
  }

  const edits = new Map<string, Edit>();
  const guards: Array<{ file: string; root: string; before: string }> = [];
  const sourceSnapshots: Array<ReturnType<typeof planLocalHotMemoryAdoption>["snapshot"]> = [];
  const settingsFiles = new Map<string, { root: string; host: HookHost }>();
  for (const binding of [...(previous?.bindings ?? []), ...policy.bindings]) {
    settingsFiles.set(hookFile(binding), { root: binding.root && binding.registration !== "user" ? binding.root : binding.hostHome, host: binding.host });
    if (binding.root && binding.host === "claude-code" && binding.registration !== "user") {
      settingsFiles.set(path.join(binding.root, ".claude/settings.json"), { root: binding.root, host: binding.host });
    }
  }
  // Retire settings-mode hooks that refer to this runtime. Other hooks and
  // settings stay in place. A plugin invocation is gated by the same policy.
  for (const host of options.cleanup || options.refresh ? [] : hosts) {
    const root = hostHome(host, options);
    settingsFiles.set(path.join(root, host === "codex" ? "hooks.json" : "settings.json"), { root, host });
  }
  const retired: string[] = [];
  const physicalHome = realHome(paths.home);
  const runtimeHomes = [paths.home, physicalHome];
  for (const [file, { root, host }] of settingsFiles) {
    const next = policy.bindings.filter((binding) => hookFile(binding) === file);
    assertManagedFilePath(file, root);
    const before = readText(file);
    if (before === null && next.length === 0) continue;
    const data = settings(file, before);
    const original = JSON.stringify(data);
    const owned = new Set([...(previous?.bindings ?? []), ...next]
      .filter((binding) => hookFile(binding) === file)
      .flatMap((binding) => bindingCommands(paths, binding, true).flatMap(([, group]) => {
	const command = group.hooks[0]!.command;
	return [command, command.replace(/ --source-excerpts (on|off)$/, "")];
      })));
    removeCommands(data, (command) => {
      if (owned.has(command) || invokesScopedHook(command, paths, host)) return true;
      const legacy = ["crosshead", "onlybots"].some((name) => runtimeHomes.some((home) =>
	invokesLegacyHook(command, path.join(home, "bin", `${name}-${host}-hook`), runtimeHomes, host)));
      if (legacy && !retired.includes(file)) retired.push(file);
      return legacy;
    });
    for (const binding of next) {
      const hooks = (data.hooks ??= {}) as Settings;
      for (const [event, group] of bindingCommands(paths, binding)) {
	const groups = (hooks[event] ??= []);
	if (!Array.isArray(groups)) throw new Error(`Invalid ${event} hook groups in ${file}`);
	groups.push(group);
      }
    }
    if (JSON.stringify(data) !== original) edits.set(file, { file, root, before, after: `${JSON.stringify(data, null, 2)}\n` });
  }

  const projectBindings = [...(previous?.bindings ?? []), ...policy.bindings]
    .filter(binding => binding.root && binding.registration !== "user");
  const ignoreFiles = new Map<string, { root: string; active: Map<HookHost, boolean> }>();
  for (const binding of projectBindings) {
    const info = gitInfo(binding.root!);
    if (!info) continue;
    const { file, root } = info.ignore;
    const entry = ignoreFiles.get(file) ?? { root, active: new Map<HookHost, boolean>() };
    const active = policy.bindings.some(current => current.host === binding.host && current.root === binding.root && current.registration !== "user");
    entry.active.set(binding.host, active || Boolean(entry.active.get(binding.host)));
    ignoreFiles.set(file, entry);
  }
  for (const [file, { root, active }] of ignoreFiles) {
    const before = readText(file);
    let after = before ?? "";
    for (const [host, enabled] of active) {
      if (host === "codex") after = after.replace(oldCodexHookIgnore, "");
      const block = localHookIgnore(host);
      if (enabled && !after.split("\n").includes(`/${projectHookPath(host)}`)) after += (after && !after.endsWith("\n") ? "\n" : "") + block;
      if (!enabled) after = after.replace(block, "");
    }
    if (after !== (before ?? "")) edits.set(file, { file, root, before, after });
  }

  // Plugin launchers use these stable paths even for a manual/project setup.
  // Keep them dispatching through the current CLI across release updates.
  for (const host of options.cleanup ? [] : hosts) {
    for (const name of ["crosshead", "onlybots"]) {
      const file = path.join(paths.bin, `${name}-${host}-hook`);
      assertManagedFilePath(file, paths.home);
      const before = readText(file);
      const after = `#!/bin/sh\n# ${PLUGIN_DISPATCH_CAPABILITY}\nexec ${shellQuote(path.join(paths.bin, "crosshead"))} host-hook ${host} "$@"\n`;
      if (before !== after) edits.set(file, { file, root: paths.home, before, after, executable: true });
    }
  }
  // Adopt eligible history once, before SessionStart can replace the runtime alias.
  // The migration is part of the same preview and guarded settings plan.
  const adopted = new Set<string>();
  for (const binding of policy.bindings) {
    const profile = loadProfile(paths, binding.profile);
    if (!binding.root || !profile || !isLocalOnlyRuntimeProfile(profile) || previous?.bindings.some(entry => entry.id === binding.id)) continue;
    const key = JSON.stringify([binding.profile, binding.root]);
    if (adopted.has(key)) continue;
    adopted.add(key);
    const adoption = planLocalHotMemoryAdoption(paths.state, profile, `repo:${binding.root}`, binding.legacyUnscoped === true, binding.legacyBefore);
    for (const item of adoption.files) {
      if (!edits.has(item.file)) edits.set(item.file, { file: item.file, root: paths.home, before: null, after: item.content });
    }
    guards.push(...adoption.sources.map(source => ({ ...source, root: paths.home })));
    sourceSnapshots.push(adoption.snapshot);
  }
  if (options.createsProfiles) {
    const pin = planLegacyLocalHotOwner(paths.state);
    if (pin && !edits.has(pin.file)) edits.set(pin.file, { file: pin.file, root: paths.home, before: null, after: pin.content });
  }
  const ownerPin = edits.get(legacyOwnerFile(paths.state)) ?? null;
  const after = `${JSON.stringify(policy, null, 2)}\n`;
  if (before !== after) edits.set(file, { file, root: paths.home, before, after });
  else guards.push({ file, root: paths.home, before });
  for (const edit of edits.values()) assertManagedFilePath(edit.file, edit.root);
  return { paths, policy, edits: [...edits.values()], guards, sourceSnapshots, ownerPin, retired };
};

const realHome = (home: string): string => {
  try { return realpathSync(home); } catch { return home; }
};

export type WorkspaceHookPlan = ReturnType<typeof planWorkspaceHooks>;

// Directory routing is read at hook invocation. A profile change must never
// reinstall hooks, normalize host settings, or rewrite another workspace.
export const planWorkspaceProfileOverride = (paths: RuntimePaths, directory: string, profile: string | null): WorkspaceHookPlan => {
  const file = policyFile(paths);
  assertManagedFilePath(file, paths.home);
  const before = readText(file);
  const policy = parseWorkspaceHookPolicy(paths, file, before);
  if (before === null || !policy || policy.scope === "manual") {
    throw new Error("Profile overrides apply to automatic hooks. Run crosshead quickstart --scope all or --scope project first.");
  }
  const root = directoryPath(directory);
  if (root === path.parse(root).root || root === realHome(homedir())) {
    throw new Error("Choose a directory inside your home. To change the profile everywhere else, run crosshead quickstart --scope all --profile <name>.");
  }
  if (profile !== null && !isRuntimeProfileName(profile)) throw new Error(`Invalid profile name: ${profile}`);
  const current = policy.overrides?.find(entry => entry.root === root)?.profile ?? null;
  const edits: Edit[] = [];
  if (current !== profile) {
    const overrides = (policy.overrides ?? []).filter(entry => entry.root !== root);
    if (profile !== null) overrides.push({ root, profile });
    policy.overrides = overrides.length ? overrides.sort((a, b) => a.root.localeCompare(b.root)) : undefined;
    const settings = { ...JSON.parse(before), overrides: policy.overrides };
    edits.push({ file, root: paths.home, before, after: `${JSON.stringify(settings, null, 2)}\n` });
  }
  const guards = edits.length ? [] : [{ file, root: paths.home, before }];
  return { paths, policy, edits, guards, sourceSnapshots: [], ownerPin: null, retired: [] };
};

export const summarizeWorkspaceHookPlan = (plan: WorkspaceHookPlan) => ({
  scope: plan.policy.scope,
  bindings: plan.policy.bindings,
  overrides: plan.policy.overrides ?? [],
  files: plan.edits.map((edit) => edit.file),
  replacesUserHooksIn: plan.retired,
});

export const assertWorkspacePlanCurrent = (plan: WorkspaceHookPlan): void => {
  for (const edit of [...plan.edits, ...plan.guards]) {
    assertManagedFilePath(edit.file, edit.root);
    if (readText(edit.file) !== edit.before) throw new Error(`Settings changed since preview: ${edit.file}. Run setup again.`);
  }
  for (const snapshot of plan.sourceSnapshots) {
    const current = localHotMemoryAdoptionSnapshot(snapshot.stateDir, snapshot.owner);
    if (current.fingerprint !== snapshot.fingerprint || current.legacyOwner !== snapshot.legacyOwner) {
      throw new Error("Local memory changed since preview. Run setup again.");
    }
  }
};

/** Apply only the previewed ownership pin before key generation can add profiles.
 * Source-file guards remain frozen; only this planned marker transition advances. */
export const prepareWorkspaceProfileCreation = (plan: WorkspaceHookPlan): void => {
  assertWorkspacePlanCurrent(plan);
  const pin = plan.ownerPin;
  if (!pin) return;
  writeManagedFile(pin.file, pin.after, pin.root);
  pin.before = pin.after;
  for (const snapshot of plan.sourceSnapshots) snapshot.legacyOwner = pin.after;
};

export const withWorkspaceSetupLock = async <T>(paths: RuntimePaths, operation: () => Promise<T>): Promise<T> => {
  mkdirSync(paths.config, { recursive: true, mode: 0o700 });
  const lock = await acquireWorkspaceSetupKernelLock(realpathSync(paths.home));
  try { return await operation(); }
  finally { await lock.close(); }
};

export const applyWorkspaceHookPlan = (plan: WorkspaceHookPlan): void => {
  for (const { profile } of [...plan.policy.bindings, ...(plan.policy.overrides ?? [])]) {
    if (!loadProfile(plan.paths, profile)) throw new Error(`Unknown profile: ${profile}`);
  }
  assertWorkspacePlanCurrent(plan);
  const written: Edit[] = [];
  try {
    for (const edit of plan.edits) {
      writeManagedFile(edit.file, edit.after, edit.root);
      written.push(edit);
      if (edit.executable) chmodSync(edit.file, 0o755);
    }
  } catch (error) {
    for (const edit of written.reverse()) {
      if (edit.before === null) rmSync(edit.file, { force: true });
      else {
	writeManagedFile(edit.file, edit.before, edit.root);
	if (edit.executable) chmodSync(edit.file, 0o755);
      }
    }
    throw error;
  }
};

export type WorkspaceHookInspection = ReturnType<typeof inspectWorkspaceHooks>;
export const workspaceBindingStatus = (
  binding: WorkspaceHookInspection["bindings"][number], workspace: string | null
): string => {
  if (!binding.configured) return "hook settings missing or changed";
  if (binding.profileState === "invalid") return "profile invalid";
  if (!binding.memoryMode) return "profile missing";
  if (binding.memoryMode === "off") return "memory off";
  if (binding.startup || binding.resume) return "observed in host";
  return !workspace && !binding.root ? "configured; check from a project" : "configured; waiting for host";
};

/** Malformed local configuration disables hook work without failing host tools. */
export const readWorkspacePolicyForHook = (
  paths: RuntimePaths, event: string, binding: string | boolean | undefined
): HookPolicy | null | false => {
  try { return readWorkspaceHookPolicy(paths); }
  catch {
    if (binding && ["sessionstart", "session_start", "userpromptsubmit", "user_prompt_submit"].includes(event)) {
      console.error("Crosshead workspace settings are invalid. Automatic memory is paused; run crosshead workspace check.");
    }
    return false;
  }
};

/** Returns the files it wrote, so that an update can tell them from a user's edits. */
export const refreshWorkspaceHooks = async (home: string): Promise<string[]> => {
  const paths = resolveRuntimePaths(home);
  return withWorkspaceSetupLock(paths, async () => {
    const policy = readWorkspaceHookPolicy(paths);
    if (!policy) return [];
    const plan = planWorkspaceHooks({ home, scope: policy.scope, targets: [], refresh: true });
    applyWorkspaceHookPlan(plan);
    return plan.edits.map(edit => edit.file);
  });
};

/** Recovery keeps the exact damaged bytes and leaves all automatic hooks paused. */
export const repairWorkspaceHookPolicy = async (home?: string, dryRun = false) => {
  const paths = resolveRuntimePaths(home);
  const repair = () => {
    const file = policyFile(paths);
    assertManagedFilePath(file, paths.home);
    try {
      const policy = readWorkspaceHookPolicy(paths);
      return { applied: false, backup: null as string | null, scope: policy?.scope ?? "legacy", message: "Workspace settings do not need repair." };
    } catch {
      const original = readFileSync(file);
      const backup = `${file}.invalid-${randomUUID()}.json`;
      if (!dryRun) {
	writeManagedFile(backup, original, paths.home);
	writeManagedFile(file, JSON.stringify({ version: 1, scope: "manual", bindings: [] }, null, 2) + "\n", paths.home);
      }
      return { applied: !dryRun, backup, scope: "manual", message: "Automatic hooks are paused. Run crosshead quickstart --scope project to review and configure selected projects again." };
    }
  };
  return dryRun ? repair() : withWorkspaceSetupLock(paths, async () => repair());
};
