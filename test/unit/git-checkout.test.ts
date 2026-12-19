import { beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerGit } from "../../src/commands/git.js";
import { api } from "../../src/lib/api.js";
import { printJSON } from "../../src/lib/format.js";

vi.mock("../../src/lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/api.js")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn() } };
});
vi.mock("../../src/lib/resolve.js", () => ({
  resolveProjectScope: vi.fn().mockResolvedValue({ projectId: "project-test", scope: { workspaceId: "workspace-test" } }),
  resolveService: vi.fn().mockResolvedValue({ id: "app-1", name: "api", kind: "app" }),
}));
vi.mock("../../src/lib/format.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/format.js")>();
  return { ...actual, isJSONMode: vi.fn(() => true), printJSON: vi.fn() };
});

function checkout(status: string) {
  vi.mocked(api.get).mockResolvedValue({ builds: [{ id: "build-old", status: "done" }] });
  vi.mocked(api.post).mockImplementation(async (path: string) =>
    path.includes("config:apply")
      ? { ok: true, services: [{ id: "app-1", name: "api", status, deletedAt: null }] }
      : { id: "build-new" });
  const program = new Command().exitOverride();
  registerGit(program);
  return program.parseAsync(["git", "checkout", "api", "staging"], { from: "user" });
}

const redeployCalls = () => vi.mocked(api.post).mock.calls.filter(([path]) => String(path).includes("/redeploy"));

describe("git checkout", () => {
  beforeEach(() => vi.clearAllMocks());

  it("does not redeploy a running service again: config:apply already started the build", async () => {
    await checkout("running");
    expect(api.post).toHaveBeenCalledWith(
      "/api/projects/project-test/config:apply?workspaceId=workspace-test",
      { services: [{ name: "api", branch: "staging" }] },
    );
    expect(redeployCalls()).toHaveLength(0);
  });

  it("redeploys a stopped or crashed service, which config:apply leaves alone", async () => {
    for (const status of ["stopped", "crashed"]) {
      vi.clearAllMocks();
      await checkout(status);
      expect(redeployCalls()).toHaveLength(1);
      expect(printJSON).toHaveBeenCalledWith(expect.objectContaining({ buildId: "build-new", branch: "staging" }));
    }
  });
});
