import { closeSync, fstatSync, openSync, readSync } from "fs";
import path from "path";
import { PROGRESS_FILES, PROGRESS_NOTE_CHARS } from "./hot-continuity";
import { credentialLikeContent, privateEvidencePath } from "./task-evidence";

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const PROGRESS_BYTES = 1024 * 1024;
const SESSION_HEADER_BYTES = 256 * 1024;

const readAt = (fd: number, position: number, length: number): string => {
  const buffer = Buffer.alloc(length);
  return buffer.subarray(0, readSync(fd, buffer, 0, length, position)).toString("utf8");
};

/**
 * What the agent has said so far in the current turn, as paragraphs, newest kept. A turn cut off by
 * a usage limit or a crash never reports a final response, so this is saved after each tool call.
 */
export const readTurnNotes = (filePath: string | null, sessionId: string, since?: string | null): string[] => {
  if (!filePath) return [];
  const notes: string[] = [], said: string[] = [];
  let chars = 0, fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile()) return [];
    const length = Math.min(stat.size, PROGRESS_BYTES);
    // Codex names the session in a header record, not on each line. More than one can share a file.
    const header = length < stat.size ? readAt(fd, 0, SESSION_HEADER_BYTES).split("\n", 1)[0]! : "";
    let owner = /"type"\s*:\s*"session_meta"/.test(header.slice(0, 400)) ? /"payload"\s*:\s*\{[^{}]*?"id"\s*:\s*"([^"]+)"/.exec(header)?.[1] : undefined;
    for (const line of readAt(fd, stat.size - length, length).split(/\r?\n/)) {
      let entry: Record<string, unknown> | null;
      try { entry = object(JSON.parse(line)); } catch { continue; }
      if (!entry || entry.isSidechain === true || entry.isApiErrorMessage === true || entry.isMeta === true) continue;
      const payload = object(entry.payload), message = object(entry.message) ?? payload;
      if (entry.type === "session_meta" && typeof payload?.id === "string") { owner = payload.id; continue; }
      const session = entry.sessionId ?? entry.session_id ?? owner;
      if (!message || (typeof session === "string" && session !== sessionId)) continue;
      const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
      // Claude Code records tool results as user messages. Only typed text starts a turn.
      const typed = message.role === "user" && (typeof message.content === "string" || blocks.some(block => block?.type === "text" || block?.type === "input_text"));
      if (typed || payload?.type === "user_message" || payload?.type === "task_started") { said.length = 0; continue; }
      if (message.role !== "assistant" || (since && typeof entry.timestamp === "string" && Date.parse(entry.timestamp) < Date.parse(since))) continue;
      const text = (typeof message.content === "string" ? message.content : blocks.flatMap(block =>
	block && ["text", "output_text"].includes(String(block.type)) && typeof block.text === "string" ? [block.text] : []).join("\n\n")).trim();
      if (text) said.push(text);
    }
    for (const text of said.reverse()) {
      if (credentialLikeContent(text)) continue;
      if (notes.length && chars + text.length > PROGRESS_NOTE_CHARS) break;
      const kept = text.length > PROGRESS_NOTE_CHARS ? `${text.slice(0, PROGRESS_NOTE_CHARS - 20)} [note incomplete]` : text;
      notes.unshift(...kept.split(/\n{2,}/).map(part => part.trim()).filter(Boolean));
      chars += kept.length;
    }
  } catch { return []; }
  finally { if (fd !== undefined) closeSync(fd); }
  return notes;
};

/** Workspace files a finished edit call changed. A failed or unrecognized call names none. */
export const editedFiles = (toolName: string, input: unknown, response: unknown, workspaceRoot: string): string[] => {
  let args = input;
  if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* A raw patch. */ } }
  const fields = object(args), result = object(response);
  const named: string[] = [];
  if (["Edit", "MultiEdit", "Write"].includes(toolName)) {
    if (result?.success === false || result?.is_error === true) return [];
    if (typeof fields?.file_path === "string") named.push(fields.file_path);
  } else if (toolName === "apply_patch") {
    // Codex reports patches run through the shell under this name too. Only its confirmation counts:
    // it lists what was written, one "M path" per line.
    const output = typeof response === "string" ? response : [result?.output, result?.stdout, result?.content, result?.text].find((value): value is string => typeof value === "string") ?? "";
    const confirmed = !/^Exit code: [1-9]/m.test(output) ? /Success\. Updated the following files:\r?\n((?:[AMD] .+(?:\r?\n|$))+)/.exec(output.replace(/\\n/g, "\n"))?.[1] : undefined;
    for (const line of confirmed?.split(/\r?\n/) ?? []) if (/^[AMD] /.test(line)) named.push(line.slice(2).trim());
  }
  return [...new Set(named.flatMap(file => {
    const relative = path.relative(workspaceRoot, path.resolve(workspaceRoot, file));
    return !relative || relative.startsWith("..") || path.isAbsolute(relative) || /\p{C}/u.test(relative) || relative.length > 200 || privateEvidencePath(relative) ? [] : [relative];
  }))].slice(0, PROGRESS_FILES);
};

// Read only the tail of a native transcript. Partial JSONL records and a concurrent
// trailing write must not hide the preceding complete assistant message.
export const readLastAssistantMessage = (filePath: string | null, sessionId?: string | null, since?: string | null): string | null => {
  if (!filePath) return null;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, 4 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    const bytes = readSync(fd, buffer, 0, length, stat.size - length);
    const lines = buffer.subarray(0, bytes).toString("utf8").split(/\r?\n/);
    // Codex names a session once, in a header. If another session's header comes last before the answer, it is not ours.
    const foreign = (at: number): boolean => {
      for (let i = at - 1; sessionId && i >= 0; i--) {
	if (!lines[i]!.includes('"session_meta"')) continue;
	try {
	  const header = object(JSON.parse(lines[i]!));
	  if (header?.type === "session_meta" && typeof object(header.payload)?.id === "string") return object(header.payload)!.id !== sessionId;
	} catch { /* A partial record. */ }
      }
      return false;
    };
    for (let at = lines.length - 1; at >= 0; at--) {
      let entry: Record<string, unknown> | null;
      try { entry = object(JSON.parse(lines[at]!)); } catch { continue; }
      if (!entry) continue;
      const recordedSession = entry.sessionId ?? entry.session_id;
      if (sessionId && typeof recordedSession === "string" && recordedSession !== sessionId) continue;
      const payload = object(entry.payload);
      const message = object(entry.message) ?? object(payload?.payload) ?? payload;
      // A failed turn may have no reply yet. Do not borrow the answer from a
      // previous prompt or the profile that used this session before us.
      if (message?.role === "user" || entry.type === "user" || payload?.type === "user_message" || payload?.type === "task_started") return null;
      // What the agent said before its last tool call was commentary, not an answer.
      if (["function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "local_shell_call"].includes(String(payload?.type)) || message?.phase === "commentary" ||
	(Array.isArray(message?.content) && message.content.some(block => object(block)?.type === "tool_use"))) return null;
      if (since && !(typeof entry.timestamp === "string" && Date.parse(entry.timestamp) >= Date.parse(since))) continue;
      for (const key of ["last_agent_message", "lastAgentMessage", "last_assistant_message", "lastAssistantMessage"]) {
	if (typeof payload?.[key] === "string" && payload[key].trim()) return foreign(at) ? null : payload[key].trim();
      }
      if (message?.role !== "assistant") continue;
      const content = message.content;
      if (typeof content === "string" && content.trim()) return foreign(at) ? null : content.trim();
      if (!Array.isArray(content)) continue;
      const text = content.flatMap((block) => {
	const item = object(block);
	return item && ["text", "output_text"].includes(String(item.type)) && typeof item.text === "string" ? [item.text] : [];
      }).join("\n\n").trim();
      if (text) return foreign(at) ? null : text;
    }
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
  return null;
};
