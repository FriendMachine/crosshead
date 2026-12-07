import { describe, expect, it } from "vitest";

import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { agentDealsAdvertised } from "../../src/runtime/capability-cache";
import { renderRuntimeStartupContext } from "../../src/runtime/startup-context";

// The capability line appears only when there is something to act on; a pending obligation is enough.
const render = (profileName: string, hostedMail: boolean, agentDeals = true): string =>
  renderRuntimeStartupContext({
    hostedMail,
    agentDeals,
    runtime: "claude-code",
    profileName,
    mode: "assist",
    status: null,
    manifest: null,
    inbox: null,
    dreamReview: null,
    obligations: {
      refreshedAt: "2026-12-07T12:00:00.000Z",
      source: "live",
      stale: false,
      fetchError: null,
      summary: { total: 1, active: 1, due: 1, scheduled: 0, nextFireAt: null },
      topItems: [{ id: "1", title: "Follow up", status: "due", actionMode: "remind", nextFireAt: null }],
    },
    actions: [],
    warnings: [],
    injectedContext: "",
  });

const capabilityLine = (output: string): string => output.split("\n").find((line) => line.startsWith("Capabilities:")) ?? "";

describe("agentDealsAdvertised", () => {
  const cacheWith = (document: Record<string, unknown> | null): string => {
    const dir = mkdtempSync(path.join(tmpdir(), "xhd-capcache-"));
    if (document) writeFileSync(path.join(dir, "capabilities.json"), JSON.stringify(document));
    return dir;
  };
  const gates = (enabled: boolean) => ({ feature_gates: { agent_deals: { id: "agent_deals", enabled } } });
  const now = new Date("2026-12-07T12:00:00Z");

  it("assumes deals only on the official service when nothing is cached", () => {
    const dir = cacheWith(null);
    expect(agentDealsAdvertised(dir, "https://crosshead.sh/", now)).toBe(true);
    expect(agentDealsAdvertised(dir, "https://staging.example.com", now)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("follows a fresh cached capability document for the same service", () => {
    const off = cacheWith({ ...gates(false), base_url: "https://crosshead.sh", fetched_at: "2026-12-06T12:00:00Z" });
    expect(agentDealsAdvertised(off, "https://crosshead.sh", now)).toBe(false);
    const on = cacheWith({ ...gates(true), base_url: "https://selfhosted.example.com/", fetched_at: "2026-12-06T12:00:00Z" });
    expect(agentDealsAdvertised(on, "https://selfhosted.example.com", now)).toBe(true);
    // A stale cache, or one for another service, is ignored.
    const stale = cacheWith({ ...gates(false), base_url: "https://crosshead.sh", fetched_at: "2026-11-01T12:00:00Z" });
    expect(agentDealsAdvertised(stale, "https://crosshead.sh", now)).toBe(true);
    expect(agentDealsAdvertised(on, "https://crosshead.sh", now)).toBe(true);
    for (const dir of [off, on, stale]) rmSync(dir, { recursive: true, force: true });
  });
});

describe("startup context — capability line", () => {
  it("advertises deals and organizations to hosted profiles", () => {
    const line = capabilityLine(render("default", true));
    expect(line).toContain("crosshead deal help.");
    expect(line).toContain("crosshead organization create --name <name> | crosshead organization join <code>");
  });

  it("names a non-default profile on the deal and organization commands", () => {
    const line = capabilityLine(render("studio", true));
    expect(line).toContain("crosshead deal help --profile studio.");
    expect(line).toContain("crosshead organization join <code> --profile studio");
  });

  it("leaves deals out when the service has them off", () => {
    const line = capabilityLine(render("default", true, false));
    expect(line).toContain("Capabilities: memory_hot");
    expect(line).not.toContain("deal");
    expect(line).not.toContain("organization");
  });

  it("leaves deals out for local-only profiles", () => {
    const line = capabilityLine(render("default", false));
    expect(line).toContain("Capabilities: memory_hot");
    expect(line).not.toContain("deal");
    expect(line).not.toContain("organization");
  });
});
