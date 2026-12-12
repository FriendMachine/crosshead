import { taskEvidenceCaptureEnabled } from "../task-evidence";
import { parseArgs } from "../adapter-utils";
import { LocalRuntimeClient } from "../local-client";
import { resolveCrossheadProfile } from "../runtime-env";
import { importWorkspaceRoot, scopedHandoffBinding, scopedWorkspaceId } from "./handoff";
import { genericBinding } from "./remember";

export const decideHelpLine = 'crosshead decide "<choice>" --because "<reason>" --scope "<topic,path,symbol>" [--rejected "<alternative>"] [--revisit-if "<condition>"] [--origin user|observation|proposal] [--evidence path,ref:issue-123] [--revision <ref>] [--approve]';
const help = [
  decideHelpLine,
  "crosshead decide list | show <id> | check | dismiss <review-id>",
  'crosshead decide revisit <id> --reaffirm | --supersede "<choice>" | --exception "<choice>" --for-host <host>',
  "Revisits need --because and --origin. Include --evidence when reaffirming. Use --resolve <other-id,...> for concurrent changes.",
  "Preview by default. Only --approve with an explicit origin saves the record. References are shared with your signed project history.",
  "Use --kind decision|preference|code|failure|cli|live and --verified-by <method> to document the basis.",
  "Common options include --workspace-root <dir>, --home <dir>, --profile <name> and --host codex|claude-code."
].join("\n");

export function decideRequest(argv: string[]) {
  const { flags, positionals } = parseArgs(argv);
  const allowed = ["home","workspace-root","profile","host","origin","approve","reaffirm","supersede","exception",
    "kind","verified-by","for-host","resolve","because","rejected","revisit-if","scope","evidence","revision","json"];
  for (const [k,v] of Object.entries(flags)) {
    if (!allowed.includes(k)) throw new Error("Unknown decision flag --"+k);
    if (["approve","reaffirm","json"].includes(k) ? v !== true : typeof v !== "string" || !v.trim())
      throw new Error("Invalid value for --"+k);
  }
  const value = (k: string) => typeof flags[k] === "string" ? flags[k] as string : undefined;
  const csv = (k: string) => value(k)?.split(",").map(s => s.trim());
  const [verb, id] = positionals;
  const revisit = verb === "revisit";
  const actions = ["reaffirm","supersede","exception"].filter(a => flags[a] !== undefined);
  if (!verb || (verb === "show" || verb === "dismiss" || revisit ? positionals.length !== 2 : (verb === "list" || verb === "check") && positionals.length !== 1)
      || actions.length !== (revisit ? 1 : 0) || (!revisit && flags.resolve)) throw new Error(help);
  const action = revisit ? actions[0] : ["list","show","check","dismiss"].includes(verb) ? verb : "record";
  const home = value("home"), host = value("host");
  const root = importWorkspaceRoot(value("workspace-root") ?? process.cwd());
  const profile = resolveCrossheadProfile(value("profile"));
  if (host !== undefined && host !== "codex" && host !== "claude-code") throw new Error("Use --host codex or claude-code");
  const binding = host ? scopedHandoffBinding(home, host, root, profile, undefined) : genericBinding(home, root, profile);
  const review = action === "check" || action === "dismiss";
  const capture = taskEvidenceCaptureEnabled() && binding?.sourceExcerpts !== false &&
    (host || ["codex","claude-code"].every(h => scopedHandoffBinding(home,h as "codex"|"claude-code",root,profile,undefined)?.sourceExcerpts !== false));
  return {
    home: binding?.home ?? home,
    body: {action:"decision", profileName:binding?.profileName ?? profile, workspace:scopedWorkspaceId(binding?.root ?? root,undefined),
      request:{ action, id, parent:revisit?id:undefined, resolve:csv("resolve"), origin:value("origin"),
        choice:revisit ? value("supersede") ?? value("exception") : positionals.join(" "),
        host:review ? host : value("for-host"), capture:review && !!capture, because:value("because"), rejected:value("rejected"), revisitIf:value("revisit-if"),
        scope:csv("scope"), evidence:csv("evidence"), revision:value("revision"), kind:value("kind"), verifiedBy:value("verified-by"), approve:flags.approve === true } }
  };
}

export async function decideFromCli(argv: string[]): Promise<string> {
  if (!argv.length || argv[0] === "help" || argv.includes("--help")) return help;
  const { home, body } = decideRequest(argv);
  return JSON.stringify(await new LocalRuntimeClient({home}).hotSyncControl(body),null,2);
}
