export type UsageSnapshot = {
	deviceId: string;
	consentRevision: number;
	revision: number;
	rows: {
		day: string;
		harness: "claude-code" | "codex" | "pi";
		model: string;
		inputTokens: number;
		cachedInputTokens: number;
		cacheWriteInputTokens: number;
		outputTokens: number;
		reasoningOutputTokens: number;
	}[];
	/** Requests a person typed that the agent finished, by the UTC day they finished. Older servers reject this field. */
	requests?: { day: string; harness: "claude-code" | "codex"; finished: number }[];
};
