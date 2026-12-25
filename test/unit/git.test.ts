import { Command } from "commander";
import { afterEach, beforeEach, describe, test, expect, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), stream: vi.fn() }));
vi.mock("../../src/lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/api.js")>();
  return { ...actual, api: { ...actual.api, get: mocks.get, post: mocks.post }, streamSSE: mocks.stream };
});
vi.mock("../../src/lib/resolve.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/resolve.js")>()),
  resolveProjectScope: async () => ({ projectId: "p1", scope: {} }),
  resolveService: async () => ({ kind: "app", id: "a1", name: "web" }),
}));
import { applyRedeployed, installationLine, registerGit } from "../../src/commands/git.js";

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

describe("git checkout", () => {
  let output = "";
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = 0;
    output = "";
    const keep = (...parts: unknown[]) => { output += parts.join(" ") + "\n"; return true; };
    vi.spyOn(process.stdout, "write").mockImplementation(keep as any);
    vi.spyOn(process.stderr, "write").mockImplementation(keep as any);
    vi.spyOn(console, "log").mockImplementation(keep);
    vi.spyOn(console, "error").mockImplementation(keep);
    // config:apply redeploys the running app itself: a build newer than b1 appears.
    let reads = 0;
    mocks.get.mockImplementation(async () => ({ status: "running", deployStatus: "idle", domain: "web.test", builds: [{ id: reads++ === 0 ? "b1" : "b2", status: "building" }] }));
    mocks.post.mockResolvedValue({ services: [{ id: "a1", status: "running" }] });
  });
  afterEach(() => { process.exitCode = 0; vi.restoreAllMocks(); });

  const checkout = async () => {
    const program = new Command().exitOverride();
    registerGit(program);
    await program.parseAsync(["node", "lizard", "git", "checkout", "web", "next"]);
  };

  test("exits 1 after a failed build, though the app still runs its previous version", async () => {
    mocks.stream.mockImplementation(async (_url: string, receive: any) => { receive("error", '"failed"'); });
    await checkout();
    expect(mocks.stream.mock.calls[0][0]).toBe("/api/builds/b2/logs");
    expect(process.exitCode).toBe(1);
    expect(output).not.toContain("Deployed!");
  });

  test("starts one build and says Deployed when it succeeds", async () => {
    mocks.stream.mockImplementation(async (_url: string, receive: any) => { receive("done", '""'); });
    await checkout();
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
    expect(output).toContain("Deployed!");
  });
});
