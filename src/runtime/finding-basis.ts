import { readFileSync } from "node:fs";
import path from "node:path";
import { hashFile, sourceFilePath, readWorkspaceGitState } from "./workspace-state";

// The installed package and the daemon protocol have different release numbers.
export const installedVersion = (() => {
  // Upgrade and standalone adapter bundles can contain only the compiled tree.
  try {
    const pkg=JSON.parse(readFileSync(path.join(__dirname,"../../package.json"),"utf8"));
    if (pkg.name === "@crosshead/runtime" && typeof pkg.version === "string" && /^\d+\.\d+\.\d+[a-zA-Z0-9+_.-]*$/.test(pkg.version)) return pkg.version as string;
  } catch { /* Treat an unversioned bundle as unknown. */ }
  return "unknown";
})();
const kinds = ["preference","decision","code","cli","failure","live"] as const;
export type FindingKind = typeof kinds[number];
export type FindingBasis = {
  kind: FindingKind;
  client: string;
  method: string;
  revision?: string;
  files: Array<{path:string; sha256:string|null}>;
};
export type Applicability = {state:"durable"|"unchanged"|"stale"|"unknown"|"live"; note:string};

const version = /^[a-zA-Z0-9][a-zA-Z0-9+_.-]{0,63}$/;
const method = /^[\p{L}\p{N} ._:#/-]{1,80}$/u;
const fileName = (value:unknown): value is string =>
  typeof value === "string" && value.length <= 160 && value.length > 0 &&
  !/^(?:ref:|\/)|[\\:\p{Cc}]|(?:^|\/)\./u.test(value) && sourceFilePath(value) === value;

export function parseBasis(value:unknown): FindingBasis | undefined {
  const b = value as FindingBasis;
  if (!b || !kinds.includes(b.kind) || typeof b.client !== "string" || !version.test(b.client) ||
      typeof b.method !== "string" || !method.test(b.method) ||
      (b.revision !== undefined && (typeof b.revision !== "string" || !/^[0-9a-f]{40,64}$/.test(b.revision))) ||
      !Array.isArray(b.files) || b.files.length>4 ||
      !b.files.every(f=>f && fileName(f.path) && (f.sha256===null || typeof f.sha256==="string" && /^[a-f0-9]{64}$/.test(f.sha256)))) return;
  return {kind:b.kind, client:b.client, method:b.method, ...(b.revision ? {revision:b.revision}:{}),
    files:b.files.map(f=>({path:f.path,sha256:f.sha256}))};
}

const send = /\bmessages\s+send\b/i;
const transient = /\b(?:pipeline|deployment|deploy(?:ed)?|build|ci|smoke|tests?|checks?)\b.{0,65}\b(?:passed|succeeded|green|red|failed|running|live|successful|ready|pending)\b|\b(?:deployed|shipped) (?:to|on)\b/i;
const failure = /\b(?:failed to|did not work|timed out|attempt failed|could not reproduce)\b/i;
const command = /\b(?:crosshead|cli)\b.{0,70}\b(?:supports?|missing|available|unknown|removed|no longer|does not|doesn't)\b/i;

export function classifyFinding(summary:string): FindingKind | undefined {
  if (transient.test(summary)) return "live";
  if (send.test(summary) || command.test(summary)) return "cli";
  if (failure.test(summary)) return "failure";
  return undefined;
}

/** Hash only explicitly referenced or already observed files. No stored command
 * is executed and the stamp contains no command output or source text. */
export function makeBasis(workspace:string|null, kind:unknown, refs:string[], verifiedBy:unknown, revision?:string): FindingBasis {
  const root = workspace?.startsWith("repo:") ? workspace.slice(5) : "";
  const files = ["decision","failure","code"].includes(String(kind)) ?
    [...new Set(refs.filter(fileName))].slice(0,4).map(file=>({path:file,sha256:root ? hashFile(root,file) : null})) : [];
  const parsed = parseBasis({kind,client:installedVersion,method:verifiedBy,revision,files});
  if (!parsed) throw new Error("Use a valid finding kind and short verification method");
  return parsed;
}

export function checkBasis(basis:FindingBasis|undefined, root:string|undefined, summary:string, current=installedVersion): Applicability {
  const kind = basis?.kind ?? classifyFinding(summary);
  if (kind === "preference") return {state:"durable",note:"User preference. Check for explicit corrections."};
  if (kind === "live") return {state:"live",note:"Historical status only. Check the live result before relying on it."};
  if (kind === "cli") {
    const then = basis?.client;
    if (current==="unknown") return {state:"unknown",note:"Crosshead CLI version unknown. Verify with this installation."};
    const changed = then !== current;
    const note = "Crosshead CLI "+(then ?? "version unknown")+" → "+current+". ";
    if (changed || (send.test(summary) && /missing|unavailable|does not exist|not (?:implemented|available)|no such|unknown/i.test(summary))) {
      const replacement = send.test(summary) && current===installedVersion ? "This client has messages send. Check current help and permissions." : "Verify against current help.";
      return {state:then ? "stale" : "unknown",note:"Historical claim. "+note+replacement};
    }
    return {state:"unchanged",note:note+"Same client version. Verify environment-specific behavior."};
  }
  if (basis?.files.length) {
    let missing=false;
    for(const f of basis.files) {
      const now = root && f.sha256 ? hashFile(root,f.path) : null;
      if (!now) missing=true;
      else if (now!==f.sha256) return {state:"stale",note:"Evidence changed in "+f.path+". Check the finding again."};
    }
    if (!missing) return {state:"unchanged",note:"Referenced file hashes match. Check external assumptions."};
  }
  if (root && basis?.revision && !basis.files.length) {
    const git = readWorkspaceGitState(root);
    if (git?.head && git.head !== basis.revision) return {state:"stale",note:"Recorded for "+basis.revision.slice(0,12)+". The checkout differs. Verify the finding."};
    if (git?.dirty) return {state:"unknown",note:"Uncommitted edits. Check the revision-bound finding again."};
    if (git?.head === basis.revision) return {state:"unchanged",note:"Checkout matches the recorded revision. Check external assumptions."};
  }
  return {state:"unknown",note:kind==="failure" ? "Previous failure. Recheck the conditions before ruling this out." : "Current evidence unknown. Verify before relying on it."};
}
