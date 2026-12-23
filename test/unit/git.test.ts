import { describe, test, expect } from "vitest";
import { applyRedeployed, installationLine } from "../../src/commands/git.js";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("installationLine", () => {
  test("a scoped key's installation ({ id } only) prints without crashing", () => {
    expect(strip(installationLine({ id: 42 }))).toBe("  installation #42");
  });
  test("a full installation shows account, type and repos", () => {
    const line = strip(installationLine({ id: 7, account: { login: "acme", type: "Organization" }, repoCount: 3, privateCount: 1 }));
    expect(line).toContain("acme (org, installation #7)");
    expect(line).toContain("3 repos, 1 private");
  });
});

describe("applyRedeployed", () => {
  test("config:apply redeploys a running app itself", () => {
    expect(applyRedeployed({ services: [{ id: "a1", status: "running" }] }, "a1")).toBe(true);
  });
  test("crashed, stopped or unknown apps still need /redeploy", () => {
    expect(applyRedeployed({ services: [{ id: "a1", status: "crashed" }] }, "a1")).toBe(false);
    expect(applyRedeployed({ services: [{ id: "a1", status: "stopped" }] }, "a1")).toBe(false);
    expect(applyRedeployed({ services: [{ id: "a2", status: "running" }] }, "a1")).toBe(false);
    expect(applyRedeployed({}, "a1")).toBe(false);
    expect(applyRedeployed(null, "a1")).toBe(false);
  });
});
