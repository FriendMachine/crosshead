import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { UsageHost } from "./token-usage-transcript";

const AUTOMATIC = /^(<(?!pasted_content)[a-z][\w-]*|\[SYSTEM|\/plan .{300}|You are (a|an|the|reviewing|running)\b|Review (only|this|the) .{0,60}(diff|below|commit|release)|Your claude\.ai usage limit)/is;

/** Whether a prompt reads like something a person typed, rather than a notification, a helper brief or a scheduled job. */
export const isPersonRequest = (prompt: string | null | undefined): boolean => {
	const typed = (prompt ?? "").trim().replace(/<pasted_content[^<>]*>[\s\S]*?<\/pasted_content[^<>]*>/g, " ").trim();
	return Boolean(prompt?.trim()) && typed.length <= 1_500 && !AUTOMATIC.test(typed);
};

export type FinishedTurn = { profile: string; harness: UsageHost; session: string; startedAt: number; finishedAt: number };

/** Finished requests recorded in the local event log, for days before the ledger counted them. Prompt text is read but never kept. */
const readFinishedTurns = async (file: string): Promise<FinishedTurn[]> => {
	const open = new Map<string, number>(), finished: FinishedTurn[] = [];
	const input = createReadStream(file, { encoding: "utf8" });
	try {
		for await (const line of createInterface({ input, crlfDelay: Infinity })) {
			if (!line.includes('"turn.started"') && !line.includes('"turn.completed"')) continue;
			let event: { type?: unknown; runtime?: unknown; profileName?: unknown; sessionId?: unknown; occurredAt?: unknown; payload?: { goal?: unknown } | null };
			try { event = JSON.parse(line); } catch { continue; }
			const { type, runtime, profileName, sessionId } = event;
			const at = typeof event.occurredAt === "string" ? Date.parse(event.occurredAt) : NaN;
			if ((runtime !== "claude-code" && runtime !== "codex") || typeof profileName !== "string" || typeof sessionId !== "string" || !Number.isFinite(at)) continue;
			const key = JSON.stringify([profileName, runtime, sessionId]);
			if (type === "turn.started") {
				const goal = event.payload?.goal;
				if (typeof goal === "string" && isPersonRequest(goal)) open.set(key, at);
			} else if (type === "turn.completed") {
				const startedAt = open.get(key);
				if (startedAt !== undefined) finished.push({ profile: profileName, harness: runtime, session: sessionId, startedAt, finishedAt: at });
				open.delete(key);
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return finished;
};

let recent: { file: string; at: number; turns: Promise<FinishedTurn[]> } | undefined;
/** Every profile shares one log, so profiles filled in together share one read. */
export const finishedTurns = (file: string): Promise<FinishedTurn[]> => {
	if (recent?.file !== file || Date.now() - recent.at > 60_000) recent = { file, at: Date.now(), turns: readFinishedTurns(file) };
	return recent.turns;
};
