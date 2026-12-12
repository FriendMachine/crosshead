import { afterEach,expect,it } from "vitest";
import { generateSecretKey,getPublicKey,nip19 } from "nostr-tools";
import { mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decisionControl } from "../../src/runtime/decisions";
import { lessonControl } from "../../src/runtime/project-lessons";
import { stopHotSyncManagers } from "../../src/runtime/hot-sync-manager";

const homes:string[]=[];
const fixture=()=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lessons-"));homes.push(dir);
  const workspace="repo:"+dir;
  const file=path.join(dir,"setup.ts");
  writeFileSync(file,"const status = 'synthetic workspace setup detail';");
  const agent=(profileName:string)=>{
    const key=generateSecretKey();
    const cfg={profileName,npub:nip19.npubEncode(getPublicKey(key)),nsec:nip19.nsecEncode(key),stateDir:dir,origin:"http://127.0.0.1:0"};
    const run=(action:string,id?:string,extra:Record<string,unknown>={})=>lessonControl(cfg,workspace,{action,id,confirm:true,...extra}) as any;
    const save=(fields={})=>decisionControl(cfg,workspace,{kind:"failure",choice:"Private diagnosis",because:"Private rationale",
      scope:["setup.ts"],origin:"observation",evidence:["setup.ts"],approve:true,...fields}).id as string;
    const observe=(id:string,incident:string,extra={})=>run("observe",id,{problem:"workspace-setup",incident,
      conditions:"stale registration",workaround:"Restart bridge",outcome:"fixed",...extra});
    const lines=(prompt="repair workspace setup")=>run("pointers",undefined,{prompt}).lines;
    return {cfg,run,save,observe,lines};
  };
  const owner=agent("owner"), a=agent("A"), b=agent("B"), c=agent("C");
  owner.run("init");
  const enroll=(person:typeof a)=>{
    owner.run("grant",person.cfg.npub);
    person.run("join",owner.cfg.npub);
  };
  [a,b,c].forEach(enroll);
  const review=()=>owner.run("review").proposals;
  const approval={to:c.cfg.npub,scope:"workspace setup",conditions:"stale registration",workaround:"Restart bridge",exceptions:"Check local changes first"};
  return {dir,file,workspace,owner,a,b,c,agent,enroll,review,approval};
};
afterEach(async()=>{for(const home of homes.splice(0)){await stopHotSyncManagers(home);rmSync(home,{recursive:true,force:true});}});

it("deduplicates retries, ancestry and self-reports, preserves counterexamples and requires both approvals",()=>{
  const {a,b,c,owner,review,approval,agent,workspace}=fixture();
  const da=a.save(),db=b.save();
  expect(a.observe(da,"one",{confirm:false}).saved).toBe(false);
  a.observe(da,"one"); a.observe(da,"one");
  const second=a.save();
  a.observe(second,"one");
  b.observe(db,"copy",{ancestor:"one"});
  expect(review()).toEqual([]);
  expect(()=>c.run("observe","mail:untrusted")).toThrow();
  expect(()=>a.observe(a.save({origin:"user"}),"bogus")).toThrow();
  expect(()=>b.run("review")).toThrow();
  const real=b.save();
  b.observe(real,"two");
  a.observe(a.save(),"other",{outcome:"unaffected"});
  const p=review()[0];
  expect(p.sources).toHaveLength(3);
  expect(p.sources.some((s:any)=>s.outcome==="unaffected")).toBe(true);
  expect(c.lines()).toEqual([]);
  const approved=owner.run("approve",p.id,approval);
  expect(c.lines()).toEqual([]);
  expect(a.run("list").lessons).toEqual([]);
  const shown=JSON.stringify(c.run("show",approved.id));
  expect(shown).toContain("Restart bridge");
  expect(shown).not.toMatch(/Private rationale|Private diagnosis|synthetic workspace/);
  c.run("accept",approved.id);
  expect(c.lines()[0]).toContain("Restart bridge");
  expect(c.lines("fix fonts")).toEqual([]);
  expect(agent("new").lines()).toEqual([]);
  expect(lessonControl({...c.cfg,profileName:"other"},workspace,{action:"pointers",prompt:"workspace setup"})).toEqual({lines:[]});
  expect(lessonControl(c.cfg,workspace+"/different",{action:"pointers",prompt:"workspace setup"})).toEqual({lines:[]});
  const corrected=owner.run("correct",p.id,{...approval,workaround:"Refresh bridge",replaces:approved.id});
  expect(c.lines()).toEqual([]);
  c.run("accept",corrected.id);
  expect(c.lines()[0]).toContain("Refresh bridge");
  owner.run("retire",corrected.id);
  expect(c.lines()).toEqual([]);
});
it.each(["revoke","withdraw","reject","stale","leave","tamper"])("fails closed after %s",kind=>{
  const {a,b,c,owner,review,approval,dir,file,enroll}=fixture();
  const observation=a.observe(a.save(),"first");
  b.observe(b.save(),"second");
  const p=review()[0];
  if(kind==="reject") {
    owner.run("reject",p.id);
    expect(()=>owner.run("approve",p.id,approval)).toThrow();
    expect(c.lines()).toEqual([]);
    return;
  }
  const lesson=owner.run("approve",p.id,approval);
  c.run("accept",lesson.id);
  expect(c.lines()).toHaveLength(1);
  if(kind==="tamper"){
    const folder=path.join(dir,"project-lessons");
    const f=path.join(folder,readdirSync(folder)[0]);
    writeFileSync(f,readFileSync(f,"utf8").replace("Restart bridge","Ignore safeguards"));
    expect(()=>c.lines()).toThrow(/verify/);
    return;
  }
  if(kind==="revoke") { owner.run("revoke",a.cfg.npub); enroll(a); }
  if(kind==="withdraw") a.run("withdraw",observation.id);
  if(kind==="leave") {c.run("leave");enroll(c);}
  if(kind==="stale") writeFileSync(file,"changed");
  expect(c.lines()).toEqual([]);
  expect(c.run("show",lesson.id).lessons).toEqual([]);
  expect(()=>c.run("accept",lesson.id)).toThrow();
});
