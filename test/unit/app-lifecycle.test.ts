import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

const mocks = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), stream: vi.fn(),
  success: vi.fn(), error: vi.fn(), info: vi.fn(),
}));
vi.mock("../../src/lib/api.js", () => ({
  api: { get: mocks.get, post: mocks.post },
  streamSSE: mocks.stream,
  withScope: (path: string) => path,
}));
vi.mock("../../src/lib/resolve.js", () => ({
  resolveProjectScope: vi.fn().mockResolvedValue({ projectId: "proj", scope: {} }),
  resolveService: vi.fn().mockResolvedValue({ kind: "app", id: "app1" }),
}));
vi.mock("../../src/lib/format.js", () => ({
  success: mocks.success, error: mocks.error, info: mocks.info,
  isJSONMode: () => false, printJSON: vi.fn(), isTTY: () => false,
  fail: (msg: string) => { throw new Error(msg); },
}));
vi.mock("ora", () => ({ default: () => ({ start() { return this; }, stop() {} }) }));

import { registerRedeploy } from "../../src/commands/redeploy.js";
import { registerRestart } from "../../src/commands/restart.js";
import { registerConfig } from "../../src/commands/config.js";

function run(register: (p: Command) => void, ...args: string[]) {
  const program = new Command().exitOverride();
  register(program);
  return program.parseAsync(args, { from: "user" });
}

beforeEach(() => { vi.clearAllMocks(); process.exitCode = 0; });
afterEach(() => { process.exitCode = 0; vi.restoreAllMocks(); });

describe("lizard redeploy without --wait", () => {
  it("a failed build exits 1 even though the app still runs its previous version", async () => {
    mocks.post.mockResolvedValue({ id: "build1", status: "building" });
    mocks.stream.mockImplementation(async (_url: string, receive: (e: string, d: string) => void) => { receive("error", "failed"); });
    mocks.get.mockResolvedValue({ status: "running", deployStatus: "failed", domain: "app.example.test" });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await run(registerRedeploy, "redeploy", "app1");
    expect(process.exitCode).toBe(1);
    expect(mocks.success).not.toHaveBeenCalledWith(expect.stringContaining("Redeployed!"));
    expect(mocks.error).toHaveBeenCalledWith("Build failed: failed");
  });

  it("a successful build still reports success", async () => {
    mocks.post.mockResolvedValue({ id: "build1", status: "building" });
    mocks.stream.mockImplementation(async (_url: string, receive: (e: string, d: string) => void) => { receive("done", ""); });
    mocks.get.mockResolvedValue({ status: "running", domain: "app.example.test" });
    await run(registerRedeploy, "redeploy", "app1");
    expect(process.exitCode).toBe(0);
    expect(mocks.success).toHaveBeenCalledWith(expect.stringContaining("Redeployed!"));
  });
});

describe("lizard restart without --wait", () => {
  function serve(snapshots: unknown[]) {
    let i = 0;
    mocks.get.mockImplementation(async () => snapshots[Math.min(i++, snapshots.length - 1)]);
  }

  it("does not report success while the restart has not happened yet, and fails on deployStatus failed", async () => {
    mocks.post.mockResolvedValue(undefined);
    serve([
      { status: "running", deployStatus: "idle", restartedAt: 1000 }, // baseline, before the restart
      { status: "running", deployStatus: "idle", restartedAt: 1000 }, // not picked up yet
      { status: "running", deployStatus: "restarting", restartedAt: 2000 },
      { status: "running", deployStatus: "failed", restartedAt: 2000 },
    ]);
    await run(registerRestart, "restart", "app1");
    expect(mocks.post).toHaveBeenCalledWith("/api/apps/app1/restart", undefined, { "X-Deploy-Source": "cli" });
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledWith("Restart failed (failed)");
    expect(process.exitCode).toBe(1);
  }, 15_000);

  it("reports success once the new attempt is running", async () => {
    mocks.post.mockResolvedValue(undefined);
    serve([
      { status: "running", deployStatus: "idle", restartedAt: 1000 },
      { status: "running", deployStatus: "idle", restartedAt: 2000, containerPort: 0, domain: "w.example.test" },
    ]);
    await run(registerRestart, "restart", "app1");
    expect(mocks.success).toHaveBeenCalledWith(expect.stringContaining("Restarted!"));
    expect(process.exitCode).toBe(0);
  }, 15_000);
});

describe("lizard config apply", () => {
  it("lists the services and addons it applied, with the revision, though the platform sends no `changed` field", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lizard-config-apply-"));
    const file = path.join(dir, "lizard-config.json");
    fs.writeFileSync(file, JSON.stringify({ services: [{ name: "web", desiredReplicas: 2 }] }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    mocks.post.mockResolvedValue({
      services: [{ id: "app1", name: "web", status: "running" }],
      addons: [{ id: "ad1", instanceName: "postgres", status: "running" }],
      revision: 7,
    });
    try {
      await run(registerConfig, "config", "apply", "-f", file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(mocks.success).toHaveBeenCalledWith("Config applied (revision 7)");
    const printed = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toContain("web");
    expect(printed).toContain("postgres");
  });
});
