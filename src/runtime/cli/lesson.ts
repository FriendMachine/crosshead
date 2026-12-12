import { parseArgs } from "../adapter-utils";
import { LocalRuntimeClient } from "../local-client";
import { decideRequest } from "./decide";

export const lessonHelpLine = "crosshead lesson init | grant | join | observe | review | approve | reject | accept | list | show | correct | merge | retire | withdraw | revoke | leave";
const help = [
  lessonHelpLine,
  "Only profiles on this runtime home in this project can participate. Mutations preview until --confirm.",
  "Owner uses grant <npub> or revoke <npub>. A granted profile uses join <owner-npub> or leave.",
  "observe <decision-id> --problem <key> --incident <run-id> [--ancestor <original-id>] --outcome fixed|failed|unaffected --conditions <summary> --workaround <summary>",
  "Review with review. Use reject <proposal-id> or approve <proposal-id> --to <npub,...> --scope <topic,...> --conditions <text> --workaround <text> --exceptions <text>.",
  "Use correct or merge in place of approve with --replaces <lesson-id>. Use retire <lesson-id> or withdraw <observation-id> to stop sharing.",
  "Recipients use list, show <lesson-id>, then accept <lesson-id> to allow a pointer on matching turns.",
  "Options include --home, --profile, --host and --workspace-root."
].join("\n");

export async function lessonFromCli(argv:string[]) {
  if (!argv.length || argv[0]==="help" || argv.includes("--help")) return help;
  const {positionals:[action,id,...rest],flags} = parseArgs(argv);
  const binding=["list"];
  const request:Record<string,unknown>={action,id};
  for(const [name,value] of Object.entries(flags)) {
    if(name==="confirm" && value===true) request.confirm=true;
    else if(name==="json" && value===true) continue;
    else if(typeof value!=="string" || !value.trim()) throw new Error(help);
    else if(["home","profile","host","workspace-root"].includes(name)) binding.push("--"+name,value);
    else if(["problem","incident","ancestor","outcome","conditions","workaround","to","scope","exceptions","replaces"].includes(name))
      request[name]=value;
    else throw new Error("Unknown lesson option --"+name);
  }
  if(rest.length || (!["init","list","review","leave"].includes(action) && !id)) throw new Error(help);
  const {home,body}=decideRequest(binding);
  return JSON.stringify(await new LocalRuntimeClient({home}).hotSyncControl({...body,action:"lesson",request}),null,2);
}
