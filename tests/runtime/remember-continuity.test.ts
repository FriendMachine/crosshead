import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { describe, expect, it, vi } from "vitest";
import { readLocalHotMemory } from "../../src/runtime/local-hot-memory";
import { workspaceHotScope } from "../../src/runtime/workspace-hot-memory";
import { RuntimeLifecycleManager } from "../../src/runtime/lifecycle-engine";
import { stopHotSyncManagers } from "../../src/runtime/hot-sync-manager";
import { buildContinuityGovernorState } from "../../src/runtime/continuity-governor";
import { buildDefaultContinuityPolicy } from "../../src/runtime/continuity-policy";
import { renderHotCheckpoints, selectHotCheckpoints, updateHotCheckpoints } from "../../src/runtime/hot-continuity";
import { HOT_SYNC_VERSION, validHotSyncDocument } from "../../src/protocol/hot-sync";

describe("explicit remember continuity", () => {
  it.each(["true","false"])("keeps retries and damaged profiles isolated (sync %s)",async sync=>{
    vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED",sync);
    const state=mkdtempSync(path.join(tmpdir(),"xhd-recovery-"));
    const key=generateSecretKey();
    const profile={name:"default",apiBase:"http://127.0.0.1:0",npub:nip19.npubEncode(getPublicKey(key)),
      memoryMode:"assist",features:{coldSync:false,autoWarmPromotion:false}};
    const manager=new RuntimeLifecycleManager({
      paths:{state},loadDefaultProfileName:()=>"default",
      loadProfile:(name:string)=>{if(name==="broken") throw new Error("unavailable"); return profile;},
      loadSecret:()=>({nsec:nip19.nsecEncode(key),session:null}),saveSecret:()=>{},
      loadHealth:()=>({queueDepth:0,lastSuccessfulSyncAt:null,lastError:null}),saveHealth:()=>{},
      loadContinuityGovernorState:()=>buildContinuityGovernorState(buildDefaultContinuityPolicy(),[]),writeLog:()=>{},
    } as never);
    const workspaceId="repo:/project";
    const item=(day:number,profileName="default")=>{
      const updatedAt="2026-11-0"+day+"T00:00:00Z";
      return {id:String(day),kind:"hot_write",key:"hot:"+profileName+":"+workspaceHotScope("codex",workspaceId),
	eventId:"event-"+day,workspaceId,profileName,attempts:1,availableAt:updatedAt,createdAt:updatedAt,
	payload:{scope:"codex",hotState:{workspaceId,updatedAt,continuityCheckpoints:[
	  {runtime:"codex",workspaceId,summary:"Snapshot "+day,goal:"prior goal",occurredAt:updatedAt}
	]}}};
    };
    const file=path.join(state,"queue.json");
    try {
      writeFileSync(file,JSON.stringify({items:[item(1,"broken"),item(3),item(2)],processedEventIds:[]}));
      await manager.restoreLocalHotWrites();
      expect(JSON.parse(readFileSync(file,"utf8")).items).toEqual([item(1,"broken")]);
      for(const scope of ["codex",workspaceHotScope("codex",workspaceId)])
	expect(readLocalHotMemory(state,scope,profile).content).toContain("2026-11-03");
      // A retry from day two must not be the base of a new event after day three landed.
      writeFileSync(file,JSON.stringify({items:[item(1,"broken"),item(2)],processedEventIds:[]}));
      await manager.handleEvent({eventId:"subsequent",runtime:"codex",type:"turn.completed",workspaceId,sessionId:"session",
	payload:{summary:"Subsequent finding",goal:"next task"}});
      await manager.flushDueItems(true);
      for(const scope of ["codex",workspaceHotScope("codex",workspaceId)]) {
	const content=String(readLocalHotMemory(state,scope,profile).content);
	expect(content).toContain("Snapshot 3");
	expect(content).toContain("Subsequent finding");
      }
      expect(JSON.parse(readFileSync(file,"utf8")).items.map((i:{id:string})=>i.id)).toEqual(["1"]);

      // Delivery order and occurrence time can differ across sessions. An
      // unflushed first attempt must remain the base even if it arrived late.
      const late={...item(2),attempts:0,availableAt:"2099-01-01T00:00:00Z"};
      const disk=JSON.parse(String(readLocalHotMemory(state,"codex",profile).content));
      late.payload.hotState.continuityCheckpoints.unshift(...disk.continuityCheckpoints);
      writeFileSync(file,JSON.stringify({items:[late],processedEventIds:[]}));
      await manager.handleEvent({eventId:"another",runtime:"codex",type:"turn.completed",workspaceId,sessionId:"four",
	payload:{summary:"Fourth finding",goal:"another task"}});
      await manager.flushDueItems(true);
      const latest=String(readLocalHotMemory(state,"codex",profile).content);
      for(const summary of ["Snapshot 3","Subsequent finding","Snapshot 2","Fourth finding"]) expect(latest).toContain(summary);

      // Backoff can place an older retry after the latest queued snapshot.
      const newest=item(5), older=item(4);
      newest.payload.hotState.updatedAt="2029-01-01T00:00:00Z";
      newest.payload.hotState.continuityCheckpoints.unshift(...JSON.parse(latest).continuityCheckpoints);
      writeFileSync(file,JSON.stringify({items:[newest,older],processedEventIds:[]}));
      await manager.handleEvent({eventId:"final",runtime:"codex",type:"turn.completed",workspaceId,sessionId:"five",
	payload:{summary:"Final observation",goal:"final task"}});
      await manager.flushDueItems(true);
      const merged=String(readLocalHotMemory(state,"codex",profile).content);
      expect(merged).toContain("Snapshot 5");
      expect(merged).toContain("Final observation");
    } finally { vi.unstubAllEnvs(); rmSync(state,{recursive:true,force:true}); }
  });
  it.each([true, false])("retains explicitly supplied requirements after restart (local-only=%s)", async localOnly => {
    const state = mkdtempSync(path.join(tmpdir(), "xhd-remember-"));
    const key = generateSecretKey();
    const npub = nip19.npubEncode(getPublicKey(key)), nsec = nip19.nsecEncode(key);
    vi.stubEnv("CROSSHEAD_HOT_SYNC_ENABLED", "true");
    vi.stubEnv("CROSSHEAD_CAPTURE_SOURCE_EVIDENCE", "0");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const make = () => new RuntimeLifecycleManager({
      paths: { state }, hotWriteDebounceMs: 0,
      loadDefaultProfileName: () => "default",
      loadProfile: () => ({ name: "default", apiBase: localOnly ? "http://127.0.0.1:0" : "https://crosshead.sh", npub,
        memoryMode: "assist", features: { coldSync: false, autoWarmPromotion: false } }),
      loadSecret: () => ({ nsec, session: null }), saveSecret: () => {},
      loadHealth: () => ({ queueDepth: 0, lastSuccessfulSyncAt: null, lastError: null }), saveHealth: () => {},
      loadContinuityGovernorState: () => buildContinuityGovernorState(buildDefaultContinuityPolicy(), []), writeLog: () => {},
    });
    const content = "Canonical-code: trim ASCII space at ends only; collapse underscore runs to one hyphen; lowercase ASCII A-Z only. Preserve internal spaces and non-ASCII letters. Empty becomes unknown. Output is a STRING.";
    let manager = make();
    try {
      await manager.handleEvent({ eventId: "remember", runtime: "codex", type: "operator.command", workspaceId: "repo:/fixture", sessionId: "investigate",
        payload: { command: "remember", content, entryType: "fact" } });
      const second = "Codex session ended unexpectedly; preserve the receipt rule: never replay accepted payments.";
      await manager.handleEvent({ eventId: "remember-second", runtime: "codex", type: "operator.command", workspaceId: "repo:/fixture", sessionId: "investigate",
        payload: { command: "remember", content: second, entryType: "fact" } });
      await manager.handleEvent({ eventId: "completed", runtime: "codex", type: "turn.completed", workspaceId: "repo:/fixture", sessionId: "investigate",
        payload: { summary: "Display labels replace underscores with spaces and preserve case." } });
      await manager.handleEvent({ eventId: "ended", runtime: "codex", type: "session.ended", workspaceId: "repo:/fixture", sessionId: "investigate",
        payload: { summary: "Codex session ended." } });
      await manager.flushDueItems(true);
      const events = readFileSync(path.join(state, "lifecycle-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(events.find(event => event.type === "operator.command").payload.content).toBe(content);
      await manager.stop();
      await stopHotSyncManagers(state);
      manager = make();
      for (const runtime of ["codex", "claude-code"]) {
        const result = await manager.handleEvent({ eventId: `fresh-${runtime}`, runtime, type: "turn.started", workspaceId: "repo:/fixture", sessionId: `fresh-${runtime}`,
          payload: { goal: "Implement the canonical-code rule." } });
        expect(JSON.stringify(result.contextPack)).toContain(content);
        expect(JSON.stringify(result.contextPack)).toContain(second);
      }
      const foreign = await manager.handleEvent({ eventId: "foreign", runtime: "codex", type: "turn.started", workspaceId: "repo:/other", payload: { goal: "Continue" } });
      expect(JSON.stringify(foreign.contextPack)).not.toContain(content);
    } finally {
      await manager.stop();
      await stopHotSyncManagers(state);
      vi.unstubAllEnvs(); vi.unstubAllGlobals();
      rmSync(state, { recursive: true, force: true });
    }
  });

  it("delivers a memory that fits the context budget once, without treating it as a task request", () => {
    const lines = Array.from({ length: 65 }, (_, i) => `Requirement ${i}: input value ${i} maps to result ${i + 1}.`);
    const summary = lines.join("\n") + "\nEmpty input returns a string.";
    const checkpoint = { runtime: "codex", workspaceId: "repo:/fixture", sessionId: "source", turnId: "remember-event", origin: "remember" as const,
      goal: "", summary, occurredAt: "2026-11-09T01:00:00Z" };
    const stored = updateHotCheckpoints([], checkpoint);
    const rendered = renderHotCheckpoints(selectHotCheckpoints({ continuityCheckpoints: stored }, "Implement fixture", "repo:/fixture"));
    for (const line of lines) expect(rendered).toContain(line);
    expect(rendered).toContain("Explicitly saved memory");
    expect(rendered).not.toContain("Prior task request");
    expect(rendered.length).toBeLessThanOrEqual(4200);
    const document = { version: HOT_SYNC_VERSION, namespace: "default", scope: "codex", epoch: 0,
      checkpoints: [{ ...checkpoint, id: "remember-event", deviceId: "device" }] };
    expect(validHotSyncDocument(document)).toBe(true);
    expect(validHotSyncDocument({ ...document, checkpoints: [{ ...document.checkpoints[0], origin: "arbitrary" }] })).toBe(false);
  });
});
