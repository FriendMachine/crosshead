import { SAFE_GIT_ARGS } from "./safe-git";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { writeManagedFile } from "./adapter-utils";
import { applicableDecisions, readDecisions, scopeMatches, type Decision } from "./decisions";
import type { HotSyncConfig } from "./hot-sync-manager";
import { privateEvidencePath, taskEvidenceCaptureEnabled } from "./task-evidence";

const execute = promisify(execFile);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const terms = (s: string): string[] => s.replace(/([a-z])([A-Z])/g,"$1 $2").toLowerCase().match(/[a-z0-9]+/g) ?? [];
const explicit = /\b(?:opt[_ -]?out|disabledByUser|override|userChoice|argv|flags?)\b|--[\w-]+\s+off/i;
type Hunk = { file:string; previous:string; line:number; added:string[]; removed:string[] };
type Finding = { id:string; decision:string; path:string; line:number; message:string; confidence:"likely"|"check" };

/** Deliberately small recognizers. Require executable evidence of a new default or
 * an alternative replacing a prior value. Do not treat comments or mentions as edits. */
function reversal(d: Decision, h: Hunk): {confidence: Finding["confidence"]; line:number; behavior:string} | null {
  const added = h.added.filter(s => !/^\s*(?:#|\/\/|\/\*|\*|<!--)/.test(s) && !explicit.test(s) && s.length < 1000);
  const choice = terms(d.choice), rejected = terms(d.rejected);
  const positive = choice.some(t => /^(?:on|true|enabled?|include|allow|capture)$/.test(t));
  const negative = choice.some(t => /^(?:off|false|disabled?|exclude|deny|without|never|no|not)$/.test(t));
  if (choice.includes("default") && positive !== negative) {
    for (const line of added) {
      const m = line.match(/([\w.]+)\s*(?::[^=;]{1,50})?\s*(?:=|:)\s*([^;{}]{0,350}?)(true|false)\s*[,;]?\s*(?:\/\/.*)?$/);
      if (!m || (m[3] === "true") === positive || (m[2].trim() && !/(?:\?\?|\|\|)\s*$/.test(m[2]))) continue;
      const name = terms(m[1]).filter(t=>t!=="default");
      if (!name.length || !name.every(t => choice.includes(t) || rejected.includes(t))) continue;
      const wasAlready = h.removed.some(s=>s.includes(m[1]) && s.includes(m[3]) && !s.includes(String(positive)));
      if (!wasAlready && (m[2] || /default/i.test(m[1]))) return {confidence:"likely",
        line:h.line+h.added.indexOf(line),behavior:m[1]+" now defaults to "+m[3]};
    }
  }
  const alt = rejected.filter(t => t.length > 3 && !choice.includes(t) && !["disable","enable","default","instead","using","with"].includes(t));
  if (choice.includes("default") && positive !== negative) return null;
  const old = choice.filter(t=>t.length>3 && !rejected.includes(t));
  const match = alt.length && added.find(s => {
    const tokens = terms(s);
    return /(?:=|:|\breturn\b|\w+\s*\()/.test(s) && !/(?:===?|!==?|!|\bfalse\b|\bdisabled?\b)/.test(s)
      && alt.every(word=>tokens.includes(word)) && !h.removed.some(r=>alt.every(word=>terms(r).includes(word)));
  });
  if (match) {
    const replaces = h.removed.some(s=>old.some(t=>terms(s).includes(t)));
    return {confidence:replaces ? "likely" : "check",line:h.line+h.added.indexOf(match),behavior:"Patch introduces "+d.rejected.slice(0,70)};
  }
  return null;
}

function* hunks(diff: string): Generator<Hunk> {
  let previous = "", file = "", current: Hunk | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ") || line.startsWith("@@ ")) {
      if (current) yield current;
      current = undefined;
      if (line.startsWith("diff --git ")) { previous = ""; file = ""; continue; }
      const header = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
      if (header && file) current = {file,previous,line:Number(header[1]),added:[],removed:[]};
    } else if (current) {
      if (line.startsWith("+")) current.added.push(line.slice(1));
      if (line.startsWith("-")) current.removed.push(line.slice(1));
    } else if (line.startsWith("--- a/")) previous = line.slice(6).trim();
    else if (line.startsWith("+++ b/")) file = line.slice(6).trim();
  }
  if (current) yield current;
}

export function reviewPatch(all: Decision[], host: string, diff: string): Finding[] {
  const decisions = applicableDecisions(all,host).flatMap(({tips})=>tips.length===1 ? tips : []);
  const findings: Finding[] = [];
  for (const h of hunks(diff)) {
    if ([h.file,h.previous].some(p => privateEvidencePath(p) || /[\p{Cc}\p{Cf}]/u.test(p))) continue;
    for (const d of decisions) {
      if (!scopeMatches(d.scope,h.added.join(" "),[h.file,h.previous])) continue;
      const change = reversal(d,h);
      if (!change) continue;
      const {confidence,line,behavior} = change;
      const id = hash([d.id,h.file,h.added[line-h.line],h.removed]).slice(0,20);
      const message = [
        confidence === "likely" ? "Possible reversal" : "Check the proposed behavior",
        h.file.slice(0,130)+"#L"+line,behavior,
        d.choice.slice(0,86)+" because "+d.because.slice(0,105),
        d.revisitIf && "Reconsider if "+d.revisitIf.slice(0,72),
        "Inspect with crosshead decide show "+d.id,
        "Correct the patch, revisit the decision or dismiss with crosshead decide dismiss "+id
      ].filter(Boolean).join(" · ");
      findings.push({id,decision:d.id,path:h.file,line,message,confidence});
      if (findings.length >= 10) return findings;
    }
  }
  return findings;
}

export function reviewDecisions(config: HotSyncConfig, workspace: string, request: Record<string,unknown>) {
  if (!workspace.startsWith("repo:") || !path.isAbsolute(workspace.slice(5))) throw new Error("Expected project root");
  const host = String(request.host ?? "");
  const file = path.join(config.stateDir,"decision-reviews",hash([config.npub,config.profileName,config.origin,workspace])+".json");
  const seen = (): Record<string,string> => {
    try { return JSON.parse(readFileSync(file,"utf8")); } catch { return {}; }
  };
  const save = (ids: string[], status: string) => {
    const state = seen();
    for (const id of ids) state[id] = status;
    writeManagedFile(file,JSON.stringify(Object.fromEntries(Object.entries(state).slice(-256))),config.stateDir);
  };
  if (request.action === "dismiss") {
    if (typeof request.id !== "string" || !/^[0-9a-f]{20}$/.test(request.id)) throw new Error("Expected a review ID");
    save([request.id],"dismissed");
    return {dismissed:request.id};
  }
  if (!taskEvidenceCaptureEnabled() || request.capture !== true) return {skipped:"excerpt capture off",findings:[]};
  const decisions = readDecisions(config,workspace);
  if (!decisions.length) return {findings:[]};
  const cwd = workspace.slice(5);
  const env = {...process.env, GIT_OPTIONAL_LOCKS:"0" } as NodeJS.ProcessEnv;
  for (const key of ["GIT_INDEX_FILE","GIT_DIR","GIT_WORK_TREE","GIT_COMMON_DIR"]) delete env[key];
  const git = async (...args:string[]) => (await execute("git",["--no-pager",...SAFE_GIT_ARGS,"-c","diff.relative=true","--literal-pathspecs",...args],
    {cwd,env,timeout:450,maxBuffer:512*1024,encoding:"utf8"})).stdout;
  return (async () => {
    try {
      const names = (await git("diff","--no-ext-diff","--no-textconv","--no-renames","--name-only","-z","HEAD","--",".")).split("\0");
      const staged = (await git("diff","--no-ext-diff","--no-textconv","--cached","--name-only","--no-renames","-z","--",".")).split("\0");
      const files = [...new Set([...names,...staged])].filter(s=>s && s.length<=300 && !privateEvidencePath(s)).slice(0,64);
      if (!files.length) return {findings:[]};
      const args = ["--no-color","--no-ext-diff","--no-textconv","--src-prefix=a/","--dst-prefix=b/","-M","--unified=0","HEAD","--",...files];
      const patches = [await git("diff",...args)];
      if (staged.some(Boolean)) patches.push(await git("diff","--cached",...args));
      const current = readDecisions(config,workspace);
      const dedup = new Map(patches.flatMap(p=>reviewPatch(current,host,p)).map(f=>[f.id,f]));
      const state = seen();
      const findings = [...dedup.values()].filter(f=>!state[f.id] || (request.automatic !== true && state[f.id]!=="dismissed")).slice(0,2);
      if (request.automatic === true && findings.length) save(findings.map(f=>f.id),"shown");
      return {findings, limited:names.length+staged.length>66};
    } catch { return {skipped:"Git diff unavailable or too large",findings:[]}; }
  })();
}
