import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { installedVersion, makeBasis, checkBasis, parseBasis } from "../../src/runtime/finding-basis";
import { renderHotCheckpoints, type SelectedHotCheckpoint } from "../../src/runtime/hot-continuity";
import { normalizeTaskEvidence } from "../../src/runtime/task-evidence";
import { decisionControl, decisionPointers, readDecisions } from "../../src/runtime/decisions";
import { stopHotSyncManagers } from "../../src/runtime/hot-sync-manager";

const homes:string[]=[];
const home=()=>{const dir=mkdtempSync(path.join(tmpdir(),"basis-"));homes.push(dir);return dir;};
afterEach(async()=>{
  for(const dir of homes.splice(0)){await stopHotSyncManagers(dir);rmSync(dir,{recursive:true,force:true});}
});

it("rechecks only the cited file after forward and divergent history, dirty edits and in another worktree",()=>{
  const root=home();
  const git=(...args:string[])=>execFileSync("git",["-C",root,"-c","user.name=Test","-c","user.email=test@example.invalid","-c","core.hooksPath=/dev/null",...args],{stdio:"pipe"});
  git("init","-q");
  const file=path.join(root,"impl.ts");
  const write=(v:string)=>writeFileSync(file,v);
  write("export const value = 1");
  git("add","."); git("commit","-qm","initial");
  const head=execFileSync("git",["-C",root,"rev-parse","HEAD"],{encoding:"utf8"}).trim();
  const revisionOnly=makeBasis("repo:"+root,"code",[],"inspect revision",head);
  expect(checkBasis(revisionOnly,root,"old state").state).toBe("unchanged");
  const basis=makeBasis("repo:"+root,"code",["impl.ts","../secret",".env"],"read file");
  expect(basis.files).toHaveLength(1);
  expect(JSON.stringify(basis)).not.toContain("export const");
  const validity=(where=root)=>checkBasis(basis,where,"value equals 1").state;
  writeFileSync(path.join(root,"docs.md"),"unrelated");git("add",".");git("commit","-qm","docs");
  expect(validity()).toBe("unchanged");
  expect(checkBasis(revisionOnly,root,"old state").state).toBe("stale");
  git("switch","-qc","other","HEAD^");
  write("export const value = 2");
  expect(validity()).toBe("stale");
  expect(checkBasis(revisionOnly,root,"old state").state).toBe("unknown");
  git("add",".");git("commit","-qm","new behavior");
  expect(validity()).toBe("stale");
  const old=home();writeFileSync(path.join(old,"impl.ts"),"export const value = 1");
  expect(validity(old)).toBe("unchanged");
  expect(validity(home())).toBe("unknown");
  const external=home();
  symlinkSync(file,path.join(external,"impl.ts"));
  expect(validity(external)).toBe("unknown");
  expect(checkBasis(makeBasis("repo:"+root,"preference",["impl.ts"],"user request"),root,"use tabs").state).toBe("durable");
});
it("qualifies a removed CLI limitation and transient checks, even for records without metadata",()=>{
  const earlier={...makeBasis(null,"cli",[],"help"),client:"0.1.2"};
  const summary="Crosshead messages send does not exist";
  const evidence={version:1,sources:[],coverage:"unavailable",omitted:0,basis:earlier};
  const item = {summary,goal:"messages",runtime:"codex",occurredAt:"2026-01-01T00:00:00Z"} as SelectedHotCheckpoint;
  expect(normalizeTaskEvidence(evidence)?.basis).toEqual(earlier);
  expect(parseBasis({...earlier,method:"sh -c a; b"})).toBeUndefined();
  const current=renderHotCheckpoints([{...item,evidence:normalizeTaskEvidence(evidence)}]);
  expect(current).toContain("0.1.2 → "+installedVersion);
  expect(current).toContain("This client has messages send");
  expect(renderHotCheckpoints([item])).toContain("version unknown");
  expect(renderHotCheckpoints([{...item,summary:"The CI pipeline passed."}])).toContain("Check the live result");
  expect(checkBasis(earlier,null,summary,"0.1.2").note).not.toContain("This client has messages send");
  expect(checkBasis(undefined,null,"attempt failed").state).toBe("unknown");
});
it("retains contradictory evidence until explicit rechecking binds the replacement to the changed file",()=>{
  const root=home(), workspace="repo:"+root, key=generateSecretKey();
  const cfg={stateDir:root,npub:nip19.npubEncode(getPublicKey(key)),nsec:nip19.nsecEncode(key),profileName:"one",origin:"http://127.0.0.1:0"};
  const record = (data:Record<string,unknown>)=>decisionControl(cfg,workspace,{kind:"code",origin:"observation",
    scope:["onboarding"],evidence:["config.ts"],approve:true,...data});
  const pointers=()=>decisionPointers(readDecisions(cfg,workspace),"codex","onboarding",[],root).join("");
  const file=path.join(root,"config.ts");
  writeFileSync(file,"flag=false");
  const first=record({choice:"Flag defaults off",because:"Read initializer"});
  writeFileSync(file,"flag=true");
  expect(pointers()).toContain("Evidence changed");
  expect(()=>record({action:"reaffirm",parent:first.id,because:"Now checked",evidence:[]})).toThrow();
  const second=record({action:"supersede",parent:first.id,choice:"Flag defaults on",because:"Updated initializer",verifiedBy:"source review"});
  expect(pointers()).toContain("Referenced file hashes match");
  expect(pointers()).toContain("Flag defaults off");
  const result=decisionControl(cfg,workspace,{action:"show",id:second.id});
  expect(result.history).toMatchObject([{applicability:{state:"unchanged"}},{status:"superseded",applicability:{state:"stale"}}]);
  expect(readDecisions({...cfg,profileName:"other"},workspace)).toEqual([]);
});
