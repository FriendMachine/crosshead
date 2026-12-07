import { describe, expect, it } from "vitest";

import { renderRuntimeStartupContext } from "../../src/runtime/startup-context";

// The capability line appears only when there is something to act on; a pending obligation is enough.
const render = (profileName: string, hostedMail: boolean): string =>
  renderRuntimeStartupContext({
    hostedMail,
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

  it("leaves deals out for local-only profiles", () => {
    const line = capabilityLine(render("default", false));
    expect(line).toContain("Capabilities: memory_hot");
    expect(line).not.toContain("deal");
    expect(line).not.toContain("organization");
  });
});
