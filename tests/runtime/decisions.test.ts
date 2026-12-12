import { afterEach, describe, expect, it, vi } from "vitest";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decisionControl, decisionPointers, readDecisions } from "../../src/runtime/decisions";
import { stopHotSyncManagers, getHotSyncManager } from "../../src/runtime/hot-sync-manager";
import { hotSyncTenantDirectory, retainHotSync } from "../../src/runtime/hot-sync-replica";
import { signHotSync } from "../../src/runtime/hot-sync-signing";
import { HOT_SYNC_VERSION } from "../../src/protocol/hot-sync";

const homes: string[] = [];
const fixture = () => {
  const stateDir = mkdtempSync(path.join(tmpdir(),"decisions-"));
  homes.push(stateDir);
  const key = generateSecretKey();
  const config = {stateDir,origin:"http://127.0.0.1:0",profileName:"main",nsec:nip19.nsecEncode(key),npub:nip19.npubEncode(getPublicKey(key))};
  const workspace = "repo:"+stateDir;
  const save = (input:Record<string,unknown>={}) => decisionControl(config,workspace,{
    choice:"Keep polling",because:"Delivery lost events",origin:"user",scope:["sync latency","vendor.ts"],approve:true,...input
  });
  const read = () => readDecisions(config,workspace);
  return {config,save,read,workspace};
};
afterEach(async()=>{
  vi.unstubAllGlobals();
  for (const home of homes.splice(0)) {
    await stopHotSyncManagers(home);
    rmSync(home,{recursive:true,force:true});
  }
});

describe("signed project reasoning",()=>{
  it("keeps durable choices apart from checkpoint turnover and never syncs a local-only profile",async()=>{
    const {config,save,read,workspace} = fixture();
    const fetch = vi.fn();
    vi.stubGlobal("fetch",fetch);
    const id = save().id;
    const manager = getHotSyncManager(config);
    for (let i=0;i<105;i++) manager.capture("codex",{runtime:"codex",workspaceId:workspace,
      id:String(i),summary:"other",goal:"noise",occurredAt:new Date().toISOString()});
    manager.tick();
    await manager.flush();
    await stopHotSyncManagers(config.stateDir);
    expect(read().map(d=>d.id)).toEqual([id]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["modified","foreign"])("refuses %s pending decisions",async attack=>{
    const {config,save,read} = fixture();
    save();
    await stopHotSyncManagers(config.stateDir);
    const dir = hotSyncTenantDirectory(config.stateDir,config.origin,config.npub);
    const file = path.join(dir,readdirSync(dir).find(f=>/^[a-f0-9]{64}\.json$/.test(f))!);
    const data = JSON.parse(readFileSync(file,"utf8"));
    const doc = data.pending[0].document;
    doc.checkpoints[0].evidence.choice = "use a webhook";
    if (attack === "foreign") data.pending[0] = signHotSync(doc,nip19.nsecEncode(generateSecretKey()));
    writeFileSync(file,JSON.stringify(data));
    expect(read).toThrow(/Invalid local/);
  });
  it("stays quiet outside scope, separates hosts and limits both size and number",()=>{
    const {save,read} = fixture();
    const parent = save().id;
    save({parent,action:"exception",host:"codex",choice:"Allow events",because:"Special service agreement"});
    const lines = (host:string) => decisionPointers(read(),host,"continue",["vendor.ts"]);
    expect(lines("codex")[0]).toContain("Special service agreement");
    expect(lines("claude-code")[0]).not.toContain("Special service agreement");
    const next = save({parent,action:"reaffirm",because:"Still valid",evidence:["vendor.ts"]});
    expect(lines("codex")[0]).toContain("Special service agreement");
    expect(lines("claude-code")[0]).toContain("Still valid");
    save({parent:next.id,action:"supersede",choice:"Change global policy"});
    expect(lines("codex")[0]).toContain("Special service agreement");
    expect(lines("claude-code")[0]).toContain("Change global policy");
    expect(decisionPointers(read(),"codex","format receipts")).toEqual([]);
    for(let i=0;i<4;i++) save({choice:"x".repeat(240),because:"a".repeat(399)});
    expect(lines("claude-code")).toHaveLength(2);
    expect(lines("claude-code").join("").length).toBeLessThan(1440);
    expect(()=>retainHotSync({version:HOT_SYNC_VERSION,namespace:"project",scope:"ws-decision-v1-"+"1".repeat(32),
      epoch:0,checkpoints:Array(65).fill({})})).toThrow(/full/);
  });
  it.each([8,9])("round trips a resolution of %i independently signed tips",count=>{
    const {config,workspace,save,read}=fixture();
    const root=save().id;
    const scope="decision-v1";
    const manager=getHotSyncManager(config);
    const tip=save({action:"supersede",parent:root,choice:"Queue"});
    const ids=[tip.id];
    for(let i=1;i<count;i++){
      const id=i.toString().padStart(24,"0");
      ids.push(id);
      manager.capture(scope,{id,runtime:scope,workspaceId:workspace,occurredAt:String(tip.date),
	goal:"",summary:"",evidence:{...read().find(d=>d.id===tip.id),id}});
    }
    expect(decisionPointers(read(),"codex","sync latency")[0]).toContain("Disputed");
    const resolved=save({action:"supersede",parent:tip.id,resolve:ids.slice(1),choice:"Combined"});
    expect(read().find(d=>d.id===resolved.id)?.parents).toHaveLength(count);
    expect(decisionPointers(read(),"codex","sync latency")[0]).toContain("Combined");
  });
  it("rejects inferred intent, secret paths and ambiguous changes without writing",()=>{
    const {save,read} = fixture();
    for(const fields of [{scope:[]},{because:""},{origin:"proposal"},{choice:"first\nsecond"},{evidence:[".env"]},
      {evidence:["../other"]},{because:"nsec1"+"x".repeat(50)},{action:"exception"}])
      expect(()=>save(fields)).toThrow();
    expect(read()).toEqual([]);
  });
});
