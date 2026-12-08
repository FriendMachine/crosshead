import path from "path";

import type { CapabilityDocument } from "../protocol/features";
import { parseJsonFile } from "./runtime-persistence";

const OFFICIAL_SERVICE = "https://crosshead.sh";
const CACHED_GATES_MAX_AGE_MS = 7 * 24 * 3_600_000;

/**
 * Whether hook text should advertise agent deals for a hosted profile, without a network call. A capability document
 * cached for the profile's service by `crosshead capabilities --refresh` (at most a week old) decides; with none, only
 * the official service is assumed to have deals on.
 */
export const agentDealsAdvertised = (cacheDir: string, apiBase: string, now: Date = new Date()): boolean => {
	const base = apiBase.replace(/\/+$/, "");
	const cached = parseJsonFile<(CapabilityDocument & { fetched_at?: string; base_url?: string }) | null>(path.join(cacheDir, "capabilities.json"), null);
	const fetchedAt = cached ? Date.parse(cached.fetched_at ?? "") : Number.NaN;
	if (cached && cached.base_url?.replace(/\/+$/, "") === base && now.getTime() - fetchedAt <= CACHED_GATES_MAX_AGE_MS) {
		return cached.feature_gates?.agent_deals?.enabled === true;
	}
	return base === OFFICIAL_SERVICE;
};
