import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateSecretKey,getPublicKey,nip19 } from "nostr-tools";
import { afterEach,expect,it,vi } from "vitest";
import { decisionControl, type Decision } from "../../src/runtime/decisions";
import { reviewDecisions, reviewPatch } from "../../src/runtime/decision-review";
import { stopHotSyncManagers } from "../../src/runtime/hot-sync-manager";
import { CodexRuntimeAdapter } from "../../src/runtime/codex-adapter";
import { ClaudeCodeRuntimeAdapter } from "../../src/runtime/claude-code-adapter";

const decision:Decision = {version:1,id:"a".repeat(24),parents:[],scope:["setup.ts","source excerpts"],origin:"user",action:"record",
  choice:"Enable source excerpts by default",rejected:"Disable by default",because:"Interrupted sessions lose the rules",
  revisitIf:"A project opts out",host:"",revision:"",evidence:[],date:"2026-11-01T10:00:00Z"};
const patch = (add:string,remove="const sourceExcerpts = true;",file="setup.ts") =>
  ["diff --git a/"+file+" b/"+file,"--- a/"+file,"+++ b/"+file,"@@ -11 +11 @@","-"+remove,"+"+add].join("\n");
const line = "const sourceExcerpts = target.sourceExcerpts ?? existing?.sourceExcerpts ?? false;";
const homes:string[]=[];
afterEach(async()=>{
  for(const home of homes.splice(0)){await stopHotSyncManagers(home);rmSync(home,{recursive:true,force:true});}
  vi.unstubAllEnvs();
});
it.each(["codex","claude-code"])("advises once on a changed default for %s and respects exceptions",host=>{
  const diff = patch("const unrelated = true;\n+"+line);
  expect(reviewPatch([decision],host,diff)).toMatchObject([{line:12,path:"setup.ts",confidence:"likely"}]);
  for(const add of ["const sourceExcerpts = flags.off ? false : true;","const flag = false;","// "+line,
    "const sourceExcerpts = false;","const sourceExcerpts = target.sourceExcerpts ?? true;"])
    expect(reviewPatch([decision],host,patch(add))).toEqual([]);
  expect(reviewPatch([decision],host,patch(line,line))).toEqual([]);
  expect(reviewPatch([decision],host,patch(line,"old",".private/setup.ts"))).toEqual([]);
  const replacement:Decision = {...decision,id:"b".repeat(24),parents:[decision.id],action:"supersede",choice:"Disable source excerpts by default",rejected:decision.choice};
  expect(reviewPatch([decision,replacement],host,diff)).toEqual([]);
  const exception:Decision={...replacement,action:"exception",host};
  expect(reviewPatch([decision,exception],host,diff)).toEqual([]);
  expect(reviewPatch([decision,exception],"other",diff)).toHaveLength(1);
  const reaffirm:Decision={...decision,id:"c".repeat(24),parents:[decision.id],action:"reaffirm"};
  const history=[decision,exception,reaffirm];
  const enabling=patch("const sourceExcerpts = existing?.sourceExcerpts ?? true;","const sourceExcerpts = false;");
  expect(reviewPatch(history,host,enabling)).toHaveLength(1);
  expect(reviewPatch(history,"other",diff)).toHaveLength(1);
  expect(reviewPatch([...history,{...exception,id:"d".repeat(24)}],host,enabling)).toEqual([]);
});
it("checks actual staged, unstaged and renamed files without emitting the diff or repeating the same advice",async()=>{
  const root=mkdtempSync(path.join(tmpdir(),"xhd-review-")); homes.push(root);
  const git=(...args:string[])=>execFileSync("git",["-c","core.hooksPath=/dev/null","-C",root,...args],{stdio:"pipe"});
  git("init","-q");
  const file=path.join(root,"sync.ts");
  writeFileSync(file,"const mode = 'polling';\n"+"// unrelated\n".repeat(12));
  git("add","sync.ts"); git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","base");
  const key=generateSecretKey();
  const cfg={stateDir:root,origin:"http://127.0.0.1:0",profileName:"default",npub:nip19.npubEncode(getPublicKey(key)),nsec:nip19.nsecEncode(key)};
  const workspace="repo:"+root;
  const run=async(request:Record<string,unknown>={})=>await reviewDecisions(cfg,workspace,{action:"check",host:"codex",capture:true,...request}) as {findings:Array<{id:string;message:string}>};
  decisionControl(cfg,workspace,{choice:"Keep polling",rejected:"webhook",because:"Dropped events",scope:["sync.ts"],origin:"user",approve:true});
  writeFileSync(file,"const mode = 'webhook'; // OMIT_PRIVATE_BODY\n"+"// unrelated\n".repeat(12));
  expect((await run({capture:false})).findings).toEqual([]);
  expect((await reviewDecisions(cfg,"repo:"+root+"/other",{capture:true}))).toMatchObject({findings:[]});
  const result = await run({automatic:true});
  expect(result.findings[0].message).toContain("Dropped events");
  expect(JSON.stringify(result)).not.toContain("OMIT_PRIVATE_BODY");
  expect((await run({automatic:true})).findings).toEqual([]);
  git("add","sync.ts");
  expect((await run()).findings).toHaveLength(1);
  await run({action:"dismiss",id:result.findings[0].id});
  expect((await run()).findings).toHaveLength(0);
  git("mv","sync.ts","transport.ts");
  expect((await run()).findings).toHaveLength(1);
  vi.stubEnv("CROSSHEAD_CAPTURE_SOURCE_EVIDENCE","0");
  expect((await run()).findings).toHaveLength(0);
});
it.each([CodexRuntimeAdapter,ClaudeCodeRuntimeAdapter])("delivers local advisories from both hosts and obeys opt-out",async Adapter=>{
  const control=vi.fn().mockResolvedValue({findings:[{message:"Check the rejected alternative"}]});
  const make=(sourceExcerpts:boolean)=>new Adapter({hotSyncControl:control} as any,{profileName:"default",sourceExcerpts} as any);
  expect(await make(false).reviewPatch("repo:/fixture")).toBeUndefined();
  expect(control).not.toHaveBeenCalled();
  expect(await make(true).reviewPatch("repo:/fixture")).toContain("Check the rejected alternative");
  vi.stubEnv("CROSSHEAD_CAPTURE_SOURCE_EVIDENCE","0");
  expect(await make(true).reviewPatch("repo:/fixture")).toBeUndefined();
  expect(control).toHaveBeenCalledTimes(1);
});
