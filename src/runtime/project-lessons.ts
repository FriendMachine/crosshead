import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { schnorr } from "@noble/curves/secp256k1";
import { nip19 } from "nostr-tools";
import { writeManagedFile } from "./adapter-utils";
import { ancestry, readDecisions, scopeMatches } from "./decisions";
import { checkBasis, type FindingBasis } from "./finding-basis";
import type { HotSyncConfig } from "./hot-sync-manager";
import { canonicalHotSync } from "./hot-sync-signing";
import { credentialLikeContent } from "./task-evidence";

// One home and exact project root. None of these files are hot-sync documents.
// The daemon serializes changes synchronously, and signs each participant's acts.
type Entry = {
  prev:string; project:string; actor:string; profile:string; at:string;
  kind:string; target:string; data:Record<string,unknown>;
};
type Signed = Entry & {id:string; signature:string};
type Observation = {
  problem:string; incident:string; ancestry:string; decision:string;
  outcome:"fixed"|"failed"|"unaffected"; workaround:string; conditions:string;
  basis:FindingBasis; refs:string[]; revision:string;
};
type Lesson = {
  problem:string; proposal:string; workaround:string; conditions:string; exceptions:string;
  scope:string[]; audience:string[]; citations:string[]; replaces?:string;
};
const hash = (data:unknown) => createHash("sha256").update("crosshead-project-lessons-v1\n"+canonicalHotSync(data)).digest("hex");
const label = (value:unknown, max=140) => {
  if (typeof value!=="string" || !value.trim() || value.length>max || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) || credentialLikeContent(value))
    throw new Error("Expected a short, non-sensitive single line");
  return value.trim();
};
const key = (value:string) => {
  const decoded=nip19.decode(value);
  if(decoded.type!=="npub") throw new Error("Expected an agent npub");
  return Buffer.from(decoded.data,"hex");
};
const slug = (value:unknown) => {
  const id=label(value,80).toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]+$/.test(id)) throw new Error("Use a stable incident or problem identifier");
  return id;
};

const entryLimit = 512, byteLimit = 1024 * 1024;
// Every grant, observation or approval needs at most one closing action.
// Even a legacy log at both limits has room for those small signed entries.
export const closesLessonAccess = (kind:unknown) =>
  kind==="revoke" || kind==="leave" || kind==="withdraw" || kind==="retire";

const cache = new Map<string,{hash:string;entries:Signed[]}>();
function readLog(file:string, project:string) {
  if (!existsSync(file)) return [];
  if (statSync(file).size>2*byteLimit) throw new Error("Oversized lesson log");
  const bytes=readFileSync(file,"utf8"), digest=hash(bytes);
  const cached=cache.get(file);
  if (cached?.hash===digest) return structuredClone(cached.entries);
  const entries:Signed[]=JSON.parse(bytes);
  if (!Array.isArray(entries) || entries.length>2*entryLimit) throw new Error("Invalid lesson log");
  let prev="", size=2;
  for(const [index,entry] of entries.entries()) {
    size+=Buffer.byteLength(JSON.stringify(entry))+(index ? 1 : 0);
    if((index>=entryLimit || size>byteLimit) && !closesLessonAccess(entry.kind))
      throw new Error("Invalid lesson log reserve");
    const {id,signature,...data}=entry;
    if(data.project!==project || data.prev!==prev || hash(data)!==id ||
       !schnorr.verify(signature,id,key(data.actor))) throw new Error("Could not verify lesson history");
    prev=id;
  }
  if(cache.size>=8) cache.delete(cache.keys().next().value!);
  cache.set(file,{hash:digest,entries:structuredClone(entries)});
  return entries;
}

type Input = Record<string,unknown>;
export function lessonControl(config:HotSyncConfig,workspace:string,input:Input):Record<string,unknown> {
  if(!workspace.startsWith("repo:") || !path.isAbsolute(workspace.slice(5))) throw new Error("Expected a project root");
  const root=workspace.slice(5), project=hash([config.origin,workspace]);
  const actor=config.npub, profile=hash([actor,config.profileName]);
  const file=path.join(config.stateDir,"project-lessons",project+".json");
  const log=readLog(file,project);
  const first=log[0], action=String(input.action);
  if(action==="pointers" && !first) return {lines:[]};
  function append(kind:string,target:string,data:Input={}) {
    const entry:Entry={kind,target,data,at:new Date().toISOString(),prev:log.at(-1)?.id??"",actor,profile,project};
    const id=hash(entry);
    if(input.confirm!==true) return {saved:false,kind,target,data,project,actor};
    const decoded=nip19.decode(config.nsec);
    if(decoded.type!=="nsec" || !Buffer.from(schnorr.getPublicKey(decoded.data)).equals(key(actor)))
      throw new Error("Invalid signer");
    const signature=Buffer.from(schnorr.sign(id,decoded.data)).toString("hex");
    const body=JSON.stringify([...log,{...entry,id,signature}]);
    const capacity=closesLessonAccess(kind) ? 2 : 1;
    if(log.length>=capacity*entryLimit || Buffer.byteLength(body)>capacity*byteLimit) throw new Error("Lesson log is full");
    writeManagedFile(file,body,config.stateDir);
    return {saved:true,id,kind};
  }
  if(action==="init" && !first) return append("init",actor);
  if(!first || first.kind!=="init" || first.actor!==first.target) throw new Error("Expected an initialized project");
  const owner=(e:Pick<Entry,"profile"|"actor">)=>e.actor===first.actor && e.profile===first.profile;
  const mine=owner({actor,profile});
  const grants=new Map<string,string>([[first.actor,first.id]]);
  const members=new Map<string,{profile:string;since:number}>([[first.actor,{profile:first.profile,since:0}]]);
  for(const [i,e] of log.entries()) {
    if(owner(e) && e.target!==first.actor && (e.kind==="grant" || e.kind==="revoke")) {
      members.delete(e.target);
      if(e.kind==="grant") grants.set(e.target,e.id); else grants.delete(e.target);
    }
    if(e.kind==="join" && e.target===grants.get(e.actor) && !members.has(e.actor)) members.set(e.actor,{profile:e.profile,since:i});
    if(e.kind==="leave" && e.actor!==first.actor && members.get(e.actor)?.profile===e.profile) {
      members.delete(e.actor);grants.delete(e.actor);
    }
  }
  if(action==="join" && !members.has(actor) && grants.has(actor) && input.id===first.actor)
    return append("join",grants.get(actor)!,{owner:first.actor});
  if(members.get(actor)?.profile!==profile) {
    if(action==="pointers") return {lines:[]};
    throw new Error("Project membership and a grant from the named owner are required");
  }
  const current=(e:Signed) => {
    const m=members.get(e.actor);
    return m && m.profile===e.profile && log.indexOf(e)>=m.since;
  };
  const requireOwner=()=>{if(!mine) throw new Error("Only the project owner can review or manage access");};
  if(action==="leave" && !mine) return append("leave",actor);
  if(action==="grant" || action==="revoke") {
    requireOwner();
    const target=label(input.id);key(target);
    if(target===actor || (action==="grant" && grants.has(target))) throw new Error("Already enrolled");
    if(action==="revoke" && !grants.has(target)) throw new Error("No active grant");
    return append(action,target);
  }
  if(action==="observe") {
    const local=readDecisions(config,workspace), record=local.find(d=>d.id===input.id);
    if(!record || record.origin!=="observation" || !record.basis || !["failure","code"].includes(record.basis.kind)
      || record.host || local.some(d=>d.parents.includes(record.id)) || !record.evidence.length)
      throw new Error("Share only a current, project-wide signed observation with evidence");
    const outcome=input.outcome;
    if(outcome!=="fixed" && outcome!=="failed" && outcome!=="unaffected") throw new Error("Choose fixed, failed or unaffected");
    const problem=slug(input.problem), incident=slug(input.ancestor??input.incident);
    const lineage=ancestry(local,record);
    if(lineage.some(d=>d.origin!=="observation") || !record.basis.files.some(f=>f.sha256))
      throw new Error("An independently checked local source file is required");
    if(checkBasis(record.basis,root,record.choice).state!=="unchanged") throw new Error("Recheck changed evidence first");
    // Explicit summaries and file references only. No mail bodies, tool output or transcripts.
    const data:Observation={problem,incident,ancestry:lineage.at(-1)!.id,decision:record.id,outcome,
      workaround:label(input.workaround),conditions:label(input.conditions),basis:record.basis,
      refs:record.evidence,revision:record.revision};
    return append("observe",record.id,{...data});
  }
  if(action==="withdraw") {
    const source=log.find(e=>e.id===input.id && e.kind==="observe" && e.actor===actor && current(e));
    if(!source || log.some(e=>e.kind==="withdraw" && e.actor===actor && e.target===source.id)) throw new Error("Unknown observation");
    return append("withdraw",source.id);
  }
  const observations = log.filter(e=>e.kind==="observe" && current(e) &&
    !log.some(x=>x.kind==="withdraw" && x.actor===e.actor && x.target===e.id));
  const evidence=(e:Signed)=>e.data as unknown as Observation;
  const groups=new Map<string,Signed[]>();
  for(const e of observations) {
    const o=evidence(e);
    if(!groups.has(o.problem)) groups.set(o.problem,[]);
    const reports=groups.get(o.problem)!;
    // Preserve counterevidence. Copies of the same outcome on a retry, a
    // forwarded incident or the same decision ancestry count only once.
    const duplicate=reports.some(other=>{
      const prior=evidence(other);
      return prior.outcome===o.outcome && (prior.incident===o.incident || prior.decision===o.decision || prior.ancestry===o.ancestry);
    });
    if(!duplicate) reports.push(e);
  }
  const proposals = [...groups].flatMap(([problem,sources])=>{
    const successes=sources.filter(e=>evidence(e).outcome==="fixed");
    // A retry, a mirror or a self-citation can never be the second independent witness.
    const pair=successes.some(a=>successes.some(b=>a.actor!==b.actor && evidence(a).incident!==evidence(b).incident &&
      evidence(a).ancestry!==evidence(b).ancestry && evidence(a).decision!==evidence(b).decision));
    if(!pair) return [];
    const id=hash(sources.map(s=>s.id));
    if(log.some(e=>owner(e) && e.kind==="reject" && e.target===id)) return [];
    return [{id,problem,sources}];
  });
  if(action==="review") {
    requireOwner();
    return {proposals:proposals.map(p=>({...p,sources:p.sources.map(e=>({id:e.id,actor:e.actor,at:e.at,...e.data}))}))};
  }
  const approved=log.filter(e=>owner(e) && e.kind==="approve");
  const lesson=(e:Signed)=>e.data as unknown as Lesson;
  const published=approved.filter(e=>!log.some(x=>owner(x) && x.kind==="retire" && x.target===e.id) &&
    !approved.some(x=>lesson(x).replaces===e.id));
  if(action==="retire") {
    requireOwner();
    if(!published.some(e=>e.id===input.id)) throw new Error("Unknown lesson");
    return append("retire",String(input.id));
  }
  if(["approve","reject","correct","merge"].includes(action)) {
    requireOwner();
    const proposal=proposals.find(p=>p.id===input.id);
    if(!proposal) throw new Error("Review the current proposal before approval");
    if(action==="reject") return append("reject",proposal.id);
    const earlier=published.find(e=>lesson(e).problem===proposal.problem);
    if(earlier ? input.replaces!==earlier.id || action==="approve" : action!=="approve")
      throw new Error("Use correct or merge with --replaces for a published lesson");
    const audience=label(input.to,700).split(",").map(s=>s.trim());
    if(!audience.length || audience.some(a=>!members.has(a))) throw new Error("Every reader must be a current member");
    const value:Lesson={problem:proposal.problem,proposal:proposal.id,workaround:label(input.workaround),
      conditions:label(input.conditions),exceptions:label(input.exceptions),scope:label(input.scope).split(",").map(s=>label(s)),
      audience,citations:proposal.sources.map(e=>e.id),...(earlier?{replaces:earlier.id}:{})};
    return append("approve",proposal.id,{...value});
  }
  const active=published.filter(e=>{
    const d=lesson(e);
    return d.audience.includes(actor) && log.indexOf(e)>=members.get(actor)!.since &&
      // Approval pins these sources. Additional support changes the proposal
      // for the next review, but only unreviewed counterevidence suspends it.
      hash(d.citations)===d.proposal && !log.some(x=>owner(x) && x.kind==="reject" && x.target===d.proposal) &&
      d.citations.every(id=>observations.some(o=>o.id===id && evidence(o).problem===d.problem)) &&
      !groups.get(d.problem)?.some(o=>evidence(o).outcome!=="fixed" && !d.citations.includes(o.id));
  });
  const verified=(e:Signed)=>lesson(e).citations.every(id=>{
    const source=observations.find(o=>o.id===id)!;
    return checkBasis(evidence(source).basis,root,"").state==="unchanged";
  });
  const accepted=(e:Signed)=>log.some(x=>x.kind==="accept" && current(x) && x.actor===actor && x.target===e.id);
  if(action==="accept") {
    const entry=active.find(e=>e.id===input.id);
    if(!entry || !verified(entry)) throw new Error("No accessible, current lesson");
    if(accepted(entry)) return {saved:false,accepted:true};
    // Signing this exact content digest pins both the approved text and its sources.
    return append("accept",entry.id);
  }
  if(action==="pointers") {
    const lines:string[]=[];
    for(const e of active) {
      const d=lesson(e);
      if(!accepted(e) || !scopeMatches(d.scope,String(input.prompt),[]) || !verified(e)) continue;
      lines.push([d.problem,d.conditions,d.workaround,"Exceptions include "+d.exceptions,
        "Review "+d.citations.length+" sources with crosshead lesson show "+e.id].join(" · "));
      if(lines.length===1) break;
    }
    return {lines};
  }
  if(action==="list" || action==="show") {
    const entries=action==="list" && mine ? published : active.filter(verified);
    return {lessons:entries.filter(e=>action==="list" || e.id===input.id).map(e=>{
      const d=lesson(e);
      const accessible=active.includes(e) && verified(e);
      return {id:e.id,problem:d.problem,workaround:d.workaround,conditions:d.conditions,scope:d.scope,exceptions:d.exceptions,
        accepted:accepted(e),current:accessible,replaces:d.replaces,
        sources:accessible ? observations.filter(o=>d.citations.includes(o.id)).map(o=>({
          id:o.id,actor:o.actor,at:o.at,outcome:evidence(o).outcome,refs:evidence(o).refs,revision:evidence(o).revision
        })) : []};
    })};
  }
  throw new Error("Unknown lesson action");
}
