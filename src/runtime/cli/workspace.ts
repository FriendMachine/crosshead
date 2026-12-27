import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, shellQuote } from "../adapter-utils";
import { taskEvidenceCaptureEnabled } from "../task-evidence";
import type { HookHost } from "../host-hook-spec";
import { loadAdapterRecord, loadProfile, loadRuntimeConfig, resolveRuntimePaths } from "../runtime-persistence";
import {
  applyWorkspaceHookPlan, assertWorkspacePlanCurrent, inspectWorkspaceHooks, planWorkspaceHooks, planWorkspaceProfileOverride, prepareWorkspaceProfileCreation, readWorkspaceHookPolicy, repairWorkspaceHookPolicy, summarizeWorkspaceHookPlan,
  withWorkspaceSetupLock, workspaceBindingStatus, workspaceProjectRoot, type HookScope, type WorkspaceHookTarget,
} from "../workspace-hooks";
import { isRuntimeProfileName, resolveCrossheadProfile } from "../runtime-env";
import { uninstallCodexFromCli } from "../codex-adapter";
import { uninstallClaudeCodeFromCli } from "../claude-code-adapter";
import { assertProfileService, installCoreFromCli, keygenFromCli, registrationDeferredLines } from "./core";
import { ensureQuickstartDaemon, type QuickstartCliPaths } from "./quickstart";

type Flags = Record<string, string | boolean>;
const str = (flags: Flags, key: string): string | undefined => typeof flags[key] === "string" ? flags[key] : undefined;
const enabled = (flags: Flags, key: string): boolean => flags[key] === true || flags[key] === "true";
const selectedHosts = (value: string): HookHost[] => {
  if (value === "both") return ["codex", "claude-code"];
  if (value === "codex" || value === "claude-code") return [value];
  throw new Error("Choose --adapter codex, claude-code, or both");
};
const scopeValue = (value: string): HookScope => {
  if (value === "project" || value === "all" || value === "manual") return value;
  throw new Error("Choose --scope project, all, or manual");
};
const sourceExcerpts = (flags: Flags): boolean | undefined => {
  const value = flags["source-excerpts"];
  if (value === undefined) return undefined;
  if (value === "off") return false;
  if (value === true || value === "on") return true;
  throw new Error("Choose --source-excerpts on or off");
};
const planOptions = (flags: Flags) => ({
  home: str(flags, "home"), codexHome: str(flags, "codex-home"), claudeHome: str(flags, "claude-home"),
});
const homeArgs = (home?: string): string[] => home ? ["--home", home] : [];
const profileSnapshot = (paths: ReturnType<typeof resolveRuntimePaths>, name: string): string | null => {
  const profile = loadProfile(paths, name);
  return profile ? JSON.stringify([profile.npub, profile.apiBase, profile.memoryMode, profile.workspaceScope]) : null;
};

// Resolve each host separately. A single "both" setup can refresh two
// different identities, even when the caller has a third one in its shell.
const setupTargets = (
  paths: ReturnType<typeof resolveRuntimePaths>, scope: HookScope, directory: string,
  hosts: HookHost[], chosen: string | undefined, fallback: string, capture?: boolean,
): WorkspaceHookTarget[] => {
  if (chosen !== undefined || scope === "manual") {
    return [{ directory, hosts, profile: chosen ?? fallback, sourceExcerpts: capture }];
  }
  const root = scope === "project" ? workspaceProjectRoot(directory) : null;
  const policy = readWorkspaceHookPolicy(paths);
  // Only a new binding in the current project can inherit its shell preference.
  const local = root && workspaceProjectRoot(process.cwd()) === root ? resolveCrossheadProfile() : undefined;
  return hosts.map((host) => {
    const saved = policy?.bindings.find(binding => binding.host === host && binding.root === root);
    if (saved && !loadProfile(paths, saved.profile)) {
      throw new Error(`Saved profile ${saved.profile} is unavailable. Restore it or choose an explicit --profile.`);
    }
    const profile = saved?.profile ?? local ?? fallback;
    if (!isRuntimeProfileName(profile)) throw new Error("Choose a valid --profile for this workspace.");
    return { directory, hosts: [host], profile, expectedProfile: saved?.profile ?? null, sourceExcerpts: capture };
  });
};

const describePlan = (plan: ReturnType<typeof summarizeWorkspaceHookPlan>): string => [
  `Crosshead scope: ${plan.scope === "project" ? "selected projects" : plan.scope === "all" ? "all projects" : "manual commands only"}`,
  ...plan.bindings.map((binding) => `  ${binding.root ?? "Every directory"} · ${binding.host} · profile ${binding.profile} · source excerpts ${binding.sourceExcerpts ? "on" : "off"}`),
  ...plan.overrides.map((entry) => `  ${entry.root} and below · profile ${entry.profile}`),
  ...plan.bindings.filter(binding => binding.legacyUnscoped).map(binding =>
    `  Retain earlier unscoped checkpoints for profile ${binding.profile} in ${binding.root ?? "the selected workspace"}`),
  ...(plan.replacesUserHooksIn.length ? ["Replaces earlier Crosshead hooks in", ...plan.replacesUserHooksIn.map((file) => `  ${file}`)] : []),
  ...(plan.files.length ? ["Files to update", ...plan.files.map((file) => `  ${file}`)] : ["Hook settings already match"]),
].join("\n");

export const formatWorkspaceHookInspection = (inspection: ReturnType<typeof inspectWorkspaceHooks>): string => {
  if (inspection.error || inspection.workspaceError) return [inspection.error, inspection.workspaceError].filter(Boolean).join("\n");
  if (inspection.scope === "legacy") return "Crosshead uses the existing host setup. Run crosshead quickstart to choose a scope.";
  const overrides = inspection.workspace
    ? inspection.override ? [`Profile override: ${inspection.override.profile} from ${inspection.override.root}`] : []
    : inspection.overrides.map((entry) => `Profile override: ${entry.root} and below · profile ${entry.profile}`);
  if (inspection.bindings.length === 0) return [...overrides, "No automatic Crosshead hooks apply here."].join("\n");
  return [...overrides, ...inspection.bindings.map((binding) => {
    const status = workspaceBindingStatus(binding, inspection.workspace);
    return [
      `${binding.host} · ${binding.root ?? "all projects"} · profile ${binding.profile} · ${status} · source excerpts ${binding.sourceExcerpts ? "on" : "off"}`,
      ...(binding.profileWarning ? [`  ${binding.profileWarning}`] : []),
      `  ${binding.file}`,
      ...(binding.startup ? [`  Startup observed ${binding.startup.observedAt}`] : []),
      ...(binding.resume ? [`  Resume observed ${binding.resume.observedAt}`] : []),
      ...(binding.configured && binding.memoryMode && binding.memoryMode !== "off" && !binding.startup && !binding.resume
	? [binding.host === "codex"
	  ? "  Open the project in Codex, review its hooks in /hooks, then open a fresh session."
	  : "  Open a fresh Claude Code session in this project."] : []),
    ].join("\n");
  })].join("\n");
};

const workspaceProfileFromCli = async (action: string | undefined, flags: Flags, directory: string): Promise<string> => {
  if (action !== "set" && action !== "clear") throw new Error("Choose workspace profile set or clear");
  const options = planOptions(flags);
  const paths = resolveRuntimePaths(options.home);
  const profile = action === "set" ? str(flags, "profile") ?? null : null;
  if (action === "set" && profile === null) throw new Error("Pass --profile <name> explicitly to change the saved directory profile.");
  if (profile !== null && (!isRuntimeProfileName(profile) || !loadProfile(paths, profile))) {
    throw new Error("Choose an existing --profile, or create one with crosshead keygen --setup --profile <name> --api-base <url> --no-default.");
  }
  const plan = planWorkspaceProfileOverride(paths, directory, profile);
  const preview = summarizeWorkspaceHookPlan(plan);
  if (enabled(flags, "dry-run")) return flags.json ? JSON.stringify({ applied: false, ...preview }, null, 2) : describePlan(preview);
  await withWorkspaceSetupLock(paths, async () => {
    applyWorkspaceHookPlan(plan);
  });
  const inspection = inspectWorkspaceHooks(options.home, directory);
  return flags.json ? JSON.stringify({ applied: true, ...inspection }, null, 2) : formatWorkspaceHookInspection(inspection);
};

export const workspaceHooksFromCli = async (argv: string[]): Promise<string> => {
  const { positionals, flags } = parseArgs(argv);
  const command = positionals[0];
  const options = planOptions(flags);
  const directory = str(flags, "workspace-root") ?? process.cwd();
  if (command === "repair") {
    const result = await repairWorkspaceHookPolicy(options.home, enabled(flags, "dry-run"));
    return flags.json ? JSON.stringify(result, null, 2) : [result.backup ? `${result.applied ? "Preserved damaged settings at" : "Would preserve damaged settings at"} ${result.backup}` : "", result.message].filter(Boolean).join("\n");
  }
  if (command === "list" || command === "check") {
    const inspection = inspectWorkspaceHooks(options.home, command === "check" ? directory : undefined);
    return flags.json ? JSON.stringify(inspection, null, 2) : formatWorkspaceHookInspection(inspection);
  }
  if (command === "profile") return workspaceProfileFromCli(positionals[1], flags, directory);
  if (command !== "add" && command !== "remove") throw new Error("Choose workspace add, remove, profile, list, check, repair, or link");
  const hosts = selectedHosts(str(flags, "adapter") ?? (command === "remove" ? "both" : ""));
  const paths = resolveRuntimePaths(options.home);
  const current = inspectWorkspaceHooks(options.home);
  if (current.error) throw new Error(current.error);
  if (command === "add" && current.scope === "all") {
    throw new Error("All-project hooks are active. Use crosshead quickstart --scope project to preview changing scope.");
  }
  if (command === "remove" && current.scope !== "project") {
    throw new Error("Project removal requires project scope. Run crosshead quickstart --scope manual to turn off automatic hooks.");
  }
  const targets = command === "add" ? setupTargets(paths, "project", directory, hosts,
    str(flags, "profile"), loadRuntimeConfig(paths).defaultProfile ?? "", sourceExcerpts(flags)) : [];
  const profilesBefore = new Map<string, string>();
  for (const { profile } of targets) {
    const snapshot = isRuntimeProfileName(profile) && profileSnapshot(paths, profile);
    if (!snapshot) throw new Error("Choose an existing --profile, or run crosshead quickstart to create one.");
    profilesBefore.set(profile, snapshot);
  }
  const plan = planWorkspaceHooks({
    ...options, scope: "project", targets,
    ...(command === "remove" ? { remove: { directory, hosts } } : {}),
  });
  const preview = summarizeWorkspaceHookPlan(plan);
  if (enabled(flags, "dry-run")) return flags.json ? JSON.stringify({ applied: false, ...preview }, null, 2) : describePlan(preview);
  if (command === "add" && current.scope === "legacy" && !enabled(flags, "replace-user-hooks")) {
    const message = describePlan(preview) + "\nThis changes legacy user-wide coverage to selected projects.";
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error(message + " Review --dry-run first, then pass --replace-user-hooks or use crosshead quickstart --scope project.");
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      process.stderr.write(message + "\n");
      if (!/^y(es)?$/i.test((await terminal.question("Replace user-wide coverage? [no] ")).trim())) return "Setup cancelled.";
    } finally { terminal.close(); }
  }
  if (!existsSync(path.join(paths.bin, "crosshead"))) throw new Error("Install the Crosshead CLI first with crosshead install.");
  await withWorkspaceSetupLock(paths, async () => {
    for (const [profile, before] of profilesBefore) {
      if (profileSnapshot(paths, profile) !== before) throw new Error("Profile changed since preview. Run workspace add again.");
    }
    applyWorkspaceHookPlan(plan);
  });
  const inspection = inspectWorkspaceHooks(options.home, existsSync(directory) ? directory : undefined);
  return flags.json ? JSON.stringify({ applied: true, ...inspection }, null, 2) : formatWorkspaceHookInspection(inspection);
};

export const uninstallWorkspaceHostFromCli = async (host: HookHost, argv: string[]): Promise<string | null> => {
  const options = planOptions(parseArgs(argv).flags);
  const paths = resolveRuntimePaths(options.home);
  if (!readWorkspaceHookPolicy(paths)) return null;
  await withWorkspaceSetupLock(paths, async () => {
    const policy = readWorkspaceHookPolicy(paths);
    if (!policy) throw new Error("Workspace scope changed during uninstall. Run the command again.");
    const homes = new Set(policy.bindings.filter(binding => binding.host === host).map(binding => binding.hostHome));
    const recordedHome = loadAdapterRecord(paths, host)?.hostHome;
    if (recordedHome) homes.add(recordedHome);
    const explicitHome = host === "codex" ? options.codexHome : options.claudeHome;
    if (explicitHome) homes.add(explicitHome);
    const plan = planWorkspaceHooks({
      ...options,
      scope: policy.bindings.every((binding) => binding.host === host) ? "manual" : policy.scope,
      targets: [], removeHost: host, cleanup: true,
    });
    applyWorkspaceHookPlan(plan);
    const uninstall = host === "codex" ? uninstallCodexFromCli : uninstallClaudeCodeFromCli;
    const homeFlag = host === "codex" ? "--codex-home" : "--claude-home";
    if (homes.size === 0) await uninstall(argv);
    else for (const home of homes) await uninstall([...argv, homeFlag, home]);
  });
  return `Uninstalled Crosshead for ${host}.`;
};

const guidedSetup = async (paths: ReturnType<typeof resolveRuntimePaths>, flags: Flags, fallbackProfile: string, profiles: string[]) => {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const ask = async (question: string, fallback: string): Promise<string> =>
    (await terminal.question(`${question} [${fallback}] `)).trim() || fallback;
  try {
    process.stderr.write("Where should Crosshead run for Codex and Claude Code?\n  1  This project (recommended)\n  2  All projects\n  3  Manual commands only\n");
    const choice = await ask("Choose 1, 2, or 3", "1");
    if (!["1", "2", "3"].includes(choice)) throw new Error("Choose 1, 2, or 3");
    const scope: HookScope = choice === "1" ? "project" : choice === "2" ? "all" : "manual";
    if (profiles.length) process.stderr.write(`Existing profiles: ${profiles.join(", ")}\n`);
    const targets: WorkspaceHookTarget[] = [];
    do {
      const directory = scope === "project" ? await ask("Project directory", str(flags, "workspace-root") ?? process.cwd()) : process.cwd();
      const hosts = scope === "manual" ? [] : selectedHosts(await ask("Host (codex, claude-code, or both)", "codex"));
      const defaults = setupTargets(paths, scope, directory, hosts, str(flags, "profile"), fallbackProfile);
      const labels = defaults.map(target => target.hosts.length ? `${target.hosts.join(" and ")}: ${target.profile}` : target.profile);
      const profile = (await terminal.question(`Profile name [Enter keeps ${labels.join(", ")}] `)).trim();
      let capture: boolean | undefined;
      if (hosts.length) {
	process.stderr.write("Checkpoints can include your prompt and a summary. Source excerpts also preserve exact text from workspace reads. Synced excerpts can reach the service and later model prompts.\n");
	// Leave the choice unset on Enter so each existing host keeps its own preference.
	const fallback = taskEvidenceCaptureEnabled() ? "yes" : "no";
	const answer = (await terminal.question(`Include source excerpts? [${fallback} for new hooks, Enter keeps existing settings] `)).trim();
	if (answer && !/^(y(es)?|no?)$/i.test(answer)) throw new Error("Choose yes or no for source excerpts");
	if (answer) capture = /^y/i.test(answer);
      }
      if (profile) targets.push({ directory, hosts, profile, sourceExcerpts: capture });
      else for (const target of defaults) targets.push({ ...target, sourceExcerpts: capture });
    } while (scope === "project" && /^y(es)?$/i.test(await ask("Add another project?", "no")));
    return { scope, targets, confirm: async (preview: string) => {
      process.stderr.write(`\n${preview}\n`);
      return /^y(es)?$/i.test(await ask("Apply this setup?", "no"));
    }, close: () => terminal.close() };
  } catch (error) {
    terminal.close();
    throw error;
  }
};

export const scopedQuickstartFromCli = async (flags: Flags, scripts: QuickstartCliPaths, guided: boolean): Promise<string> => {
  if (flags.scope === true) throw new Error("Choose --scope project, all, or manual");
  if (flags["hook-mode"] !== undefined) throw new Error("Choose a workspace --scope or legacy --hook-mode");
  const options = planOptions(flags);
  const paths = resolveRuntimePaths(options.home);
  const fallbackProfile = str(flags, "profile") ?? loadRuntimeConfig(paths).defaultProfile ?? "default";
  const knownProfiles = existsSync(paths.profiles)
    ? readdirSync(paths.profiles).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5))
    : [];
  const flow = guided ? await guidedSetup(paths, flags, fallbackProfile, knownProfiles) : null;
  try {
    const scope = flow?.scope ?? scopeValue(str(flags, "scope") ?? "project");
    const targets = flow?.targets ?? setupTargets(paths, scope, str(flags, "workspace-root") ?? process.cwd(),
      scope === "manual" ? [] : selectedHosts(str(flags, "adapter") ?? str(flags, "host") ?? "codex"),
      str(flags, "profile"), fallbackProfile, sourceExcerpts(flags));
    const names = [...new Set(targets.map((target) => target.profile))];
    if (names.some((name) => !isRuntimeProfileName(name))) throw new Error("Profile names must use 1–128 letters, numbers, dots, underscores, plus signs or hyphens.");
    const profilesBefore = new Map(names.map((name) => [name, profileSnapshot(paths, name)]));
    const newProfiles = names.filter((name) => profilesBefore.get(name) === null);
    const apiBase = str(flags, "api-base") ?? str(flags, "apiBase") ?? (guided ? "https://crosshead.sh" : undefined);
    if (newProfiles.length > 0 && !apiBase) throw new Error("Supply --api-base <url> to create a new profile.");
    const explicitMode = str(flags, "memory-mode");
    const mode = explicitMode ?? (scope === "manual" ? "manual" : "assist");
    if (!["off", "manual", "assist", "auto"].includes(mode)) throw new Error("Choose --memory-mode off, manual, assist, or auto");
    for (const name of names) {
      const profile = loadProfile(paths, name);
      if (profile) assertProfileService(profile, str(flags, "api-base") ?? str(flags, "apiBase"));
      if (profile && explicitMode && profile.memoryMode !== explicitMode) {
	throw new Error(`Profile ${name} uses ${profile.memoryMode}. To change it, run crosshead memory mode ${explicitMode} --profile ${shellQuote(name)}.`);
      }
    }
    if (flags["create-checkout"]) throw new Error("Run crosshead billing checkout separately after project setup.");
    const plan = planWorkspaceHooks({ ...options, scope, targets: scope === "manual" ? [] : targets, createsProfiles: newProfiles.length > 0 });
    const executable = path.join(paths.bin, "crosshead");
    const installRuntime = !existsSync(executable) ||
      !readFileSync(executable, "utf8").includes(shellQuote(scripts.cliScriptPath)) ||
      !existsSync(path.join(paths.bin, "crossheadd"));
    const preview = { ...summarizeWorkspaceHookPlan(plan), installRuntime, runtimeHome: paths.home, newProfiles, apiBase: newProfiles.length > 0 ? apiBase : null };
    const runtimePlan = installRuntime ? `Set up runtime files under ${paths.home}.\n` : "";
    const profilePlan = newProfiles.length > 0
      ? `Create ${newProfiles.join(", ")} at ${apiBase}; private keys stay on this machine.\n` : "";
    if (enabled(flags, "dry-run")) {
      return flags.json ? JSON.stringify({ applied: false, ...preview }, null, 2) : runtimePlan + profilePlan + describePlan(preview);
    }
    if (flow && !await flow.confirm(runtimePlan + profilePlan + describePlan(preview))) return "Setup cancelled.";
    const deferred: Array<{ profile: string; apiBase: string; reason: string | null }> = [];
    const daemon = await withWorkspaceSetupLock(paths, async () => {
      assertWorkspacePlanCurrent(plan);
      if (names.some((name) => profileSnapshot(paths, name) !== profilesBefore.get(name))) {
	throw new Error("A selected profile changed since preview. Run setup again to review it.");
      }
      if (newProfiles.length > 0) prepareWorkspaceProfileCreation(plan);
      const args = homeArgs(options.home);
      if (installRuntime) {
	const channel = str(flags, "channel") ?? loadRuntimeConfig(paths).channel;
	await installCoreFromCli([...args, "--channel", channel], scripts.cliScriptPath, scripts.daemonScriptPath);
      }
      for (const name of newProfiles) {
	const created = JSON.parse(await keygenFromCli([...args, "--setup", "--profile", name, "--api-base", apiBase!, "--memory-mode", mode,
	  "--workspace-scope", "repo", "--no-default", "--create-only", "--json"])) as { registrationDeferred?: boolean; registrationDeferredReason?: string | null };
	if (created.registrationDeferred) deferred.push({ profile: name, apiBase: apiBase!, reason: created.registrationDeferredReason ?? null });
      }
      applyWorkspaceHookPlan(plan);
      const result = enabled(flags, "no-start") ? null : await ensureQuickstartDaemon({
	home: options.home, daemonScriptPath: scripts.daemonScriptPath, port: str(flags, "port"),
      });
      return result;
    });
    const inspection = inspectWorkspaceHooks(options.home);
    const checks = scope === "project" ? [...new Set(targets.map((target) => workspaceProjectRoot(target.directory)))] : [process.cwd()];
    return flags.json
      ? JSON.stringify({ command: "quickstart", applied: true, home: paths.home, profiles: names, daemon, ...inspection,
	  // Same fields as keygen and quickstart; one entry per profile created here.
	  ...(deferred.length > 0 ? { registrationDeferred: true, registrationDeferredReason: deferred[0]!.reason, registrationDeferredProfiles: deferred } : {}) }, null, 2)
      : [
	  "Crosshead setup complete.",
	  ...deferred.flatMap((entry) => registrationDeferredLines({ apiBase: entry.apiBase, registrationDeferred: true, registrationDeferredReason: entry.reason ?? undefined })
	    .map((line) => `${entry.profile} ${line}`)),
	  ...(daemon ? [daemon.detail] : []),
	  formatWorkspaceHookInspection(inspection),
	  ...checks.map((root) => `Verify from a fresh session with crosshead workspace check --workspace-root ${shellQuote(root)}${options.home ? ` --home ${shellQuote(paths.home)}` : ""}`),
	].join("\n");
  } finally { flow?.close(); }
};
