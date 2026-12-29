import path from "node:path";
import type { Decision } from "../decisions";
import { writeExportFile } from "./export-file";
import { taskEvidenceCaptureEnabled } from "../task-evidence";
import { parseArgs, shellQuote } from "../adapter-utils";
import { LocalRuntimeClient } from "../local-client";
import { resolveCrossheadProfile } from "../runtime-env";
import { importWorkspaceRoot, scopedHandoffBinding, scopedWorkspaceId } from "./handoff";
import { genericBinding } from "./remember";

export const decideHelpLine = 'crosshead decide "<choice>" --because "<reason>" --scope "<topic,path,symbol>" [--rejected "<alternative>"] [--revisit-if "<condition>"] [--origin user|observation|proposal] [--evidence path,ref:issue-123] [--revision <ref>] [--approve]';
export const decideShortcuts = [
  "crosshead decide approve [<preview-id>] [--origin user|observation]",
  "crosshead decide export [--force]  Write DECISIONS.md in the project root",
];
const help = [
  decideHelpLine,
  ...decideShortcuts,
  "crosshead decide list | show <id> | check | dismiss <review-id>",
  'crosshead decide revisit <id> --reaffirm | --supersede "<choice>" | --exception "<choice>" --for-host <host>',
  "Revisits need --because and --origin. Include --evidence when reaffirming. Use --resolve <other-id,...> for concurrent changes.",
  "Review the preview, then run crosshead decide approve within 30 minutes on the same daemon. Use the ID for overlapping previews.",
  "Proposals require an explicit --origin on approval. You can also save directly with --origin and --approve.",
  "Export includes the full saved history and evidence references. Review before sharing. Use --force to replace the file.",
  "Use --kind decision|preference|code|failure|cli|live and --verified-by <method> to document the basis.",
  "Common options include --workspace-root <dir>, --home <dir>, --profile <name> and --host codex|claude-code."
].join("\n");

export function decideRequest(argv: string[]) {
  const { flags, positionals } = parseArgs(argv);
  const [verb, id] = positionals;
  const common = ["home","workspace-root","profile","host","json"];
  const allowed = verb === "approve" ? [...common,"origin"] : verb === "export" ? [...common,"force"] :
    [...common,"origin","approve","reaffirm","supersede","exception",
    "kind","verified-by","for-host","resolve","because","rejected","revisit-if","scope","evidence","revision"];
  for (const [k,v] of Object.entries(flags)) {
    if (!allowed.includes(k)) throw new Error("Unknown decision flag --"+k);
    if (["approve","reaffirm","json","force"].includes(k) ? v !== true : typeof v !== "string" || !v.trim())
      throw new Error("Invalid value for --"+k);
  }
  const value = (k: string) => typeof flags[k] === "string" ? flags[k] as string : undefined;
  const csv = (k: string) => value(k)?.split(",").map(s => s.trim());
  if (verb === "approve" && (positionals.length > 2 || (id !== undefined && !/^[a-f0-9]{24}$/.test(id)))) throw new Error(help);
  if (verb === "export" && positionals.length !== 1) throw new Error(help);
  const revisit = verb === "revisit";
  const actions = ["reaffirm","supersede","exception"].filter(a => flags[a] !== undefined);
  if (!verb || (verb === "show" || verb === "dismiss" || revisit ? positionals.length !== 2 : (verb === "list" || verb === "check") && positionals.length !== 1)
      || actions.length !== (revisit ? 1 : 0) || (!revisit && flags.resolve)) throw new Error(help);
  const action = revisit ? actions[0] : verb === "export" ? "list" : ["list","show","check","dismiss","approve"].includes(verb) ? verb : "record";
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
    exporting: verb === "export", force: flags.force === true,
    selectors: common.filter(key => typeof flags[key] === "string")
      .map(key => " --" + key + " " + shellQuote(String(flags[key]))).join(""),
    body: {action:"decision", profileName:binding?.profileName ?? profile, workspace:scopedWorkspaceId(binding?.root ?? root,undefined),
      request:{ action, id, parent:revisit?id:undefined, resolve:csv("resolve"), origin:value("origin"),
        choice:revisit ? value("supersede") ?? value("exception") : positionals.join(" "),
        host:review ? host : value("for-host"), capture:review && !!capture, because:value("because"), rejected:value("rejected"), revisitIf:value("revisit-if"),
        scope:csv("scope"), evidence:csv("evidence"), revision:value("revision"), kind:value("kind"), verifiedBy:value("verified-by"), approve:flags.approve === true } }
  };
}

// Keep Markdown, HTML, mentions and links in recorded text inert, even with embedded backticks.
function literal(value: string): string {
  value = value.replace(/[\r\n\u2028\u2029]+/g, " ");
  const fence = "`".repeat(1 + Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length)));
  return fence + " " + value + " " + fence;
}

type ListedDecision = Decision & { status: string };
function markdown(decisions: ListedDecision[]): string {
  const lines = ["# Project decisions", "", "Snapshot of saved revisions. Check current evidence before relying on a decision.", ""];
  if (!decisions.length) lines.push("No saved decisions.", "");
  for (const d of decisions) {
    lines.push("## " + literal(d.choice), "",
      "- **Why** " + literal(d.because),
      "- **Status** " + literal(d.status) + " · " + literal(d.action) + " · " + literal(d.origin),
      "- **Scope** " + d.scope.map(literal).join(", "),
      "- **Host** " + (d.host ? literal(d.host) : "All hosts"));
    if (d.rejected) lines.push("- **Rejected** " + literal(d.rejected));
    if (d.revisitIf) lines.push("- **Revisit if** " + literal(d.revisitIf));
    if (d.evidence.length) lines.push("- **Evidence** " + d.evidence.map(literal).join(", "));
    if (d.revision) lines.push("- **Revision** " + literal(d.revision));
    if (d.basis) lines.push("- **Basis** " + literal(d.basis.kind) + " · " + literal(d.basis.method));
    if (d.parents.length) lines.push("- **Parents** " + d.parents.map(literal).join(", "));
    lines.push("- **Record** " + literal(d.id) + " · " + literal(d.date), "");
  }
  return lines.join("\n");
}

export async function decideFromCli(argv: string[]): Promise<string> {
  if (!argv.length || argv[0] === "help" || argv.includes("--help")) return help;
  const { home, body, exporting, force, selectors } = decideRequest(argv);
  const result = await new LocalRuntimeClient({home}).hotSyncControl(body);
  if (exporting) {
    if (!Array.isArray(result.decisions)) throw new Error("Expected a verified decision list");
    const file = path.join(body.workspace.slice("repo:".length), "DECISIONS.md");
    try {
      writeExportFile(file, markdown(result.decisions), force);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("DECISIONS.md already exists. Use crosshead decide export --force to replace it.");
      throw error;
    }
    return JSON.stringify({file, revisions:result.decisions.length}, null, 2);
  }
  if (result.saved === false && result.expiresAt) {
    const command = "crosshead decide approve " + result.id + selectors;
    if (result.origin === "proposal") result.approveCommands = [command + " --origin user", command + " --origin observation"];
    else result.approveCommand = command;
  }
  return JSON.stringify(result,null,2);
}
