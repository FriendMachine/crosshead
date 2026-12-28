import { expect, it, vi } from "vitest";

it("keeps tests away from the production service, also after a stub is removed", async () => {
	vi.stubGlobal("fetch", vi.fn());
	vi.unstubAllGlobals();
	await expect(fetch("https://crosshead.sh/health")).rejects.toThrow("Tests must not connect to crosshead.sh");
	await expect(fetch(new Request("https://crosshead.sh/health"))).rejects.toThrow("Tests must not connect");
});
