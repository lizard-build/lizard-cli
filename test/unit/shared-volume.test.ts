import { beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import * as p from "@clack/prompts";
import { registerSharedVolume } from "../../src/commands/shared-volume.js";
import { api } from "../../src/lib/api.js";
import { isJSONMode, isTTY } from "../../src/lib/format.js";

vi.mock("@clack/prompts", () => ({ confirm: vi.fn(), isCancel: () => false }));
vi.mock("../../src/lib/api.js", () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }));
vi.mock("../../src/lib/resolve.js", () => ({ resolveProjectScope: vi.fn().mockResolvedValue({ projectId: "prj", scope: {} }) }));
vi.mock("../../src/lib/format.js", () => ({
  isJSONMode: vi.fn(() => true), isTTY: vi.fn(() => false), printJSON: vi.fn(), success: vi.fn(), table: vi.fn(),
}));

const VOL = { id: "svol1", name: "team", projectId: "prj", region: "us-east-1", sizeGb: 20, createdAt: "", attachments: [] as unknown[] };
const run = (...args: string[]) => {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerSharedVolume(program);
  return program.parseAsync(["shared-volume", ...args], { from: "user" });
};

describe("shared-volume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isJSONMode).mockReturnValue(true);
    vi.mocked(isTTY).mockReturnValue(false);
    vi.mocked(api.get).mockResolvedValue({ volumes: [VOL] });
    vi.mocked(api.delete).mockResolvedValue({ deleted: VOL.id });
    vi.mocked(api.post).mockResolvedValue({ ...VOL, path: "/mnt/t" });
  });

  it("always names the region: the server's default is wherever the caller is served", async () => {
    await run("create", "team", "--size", "20");
    expect(api.post).toHaveBeenCalledWith("/api/shared-volumes", { projectId: "prj", name: "team", sizeGb: 20, region: "us-east-1" });
  });

  it("refuses a bad size or name before calling the API", async () => {
    await expect(run("create", "team", "--size", "1.5")).rejects.toThrow("whole number");
    await expect(run("create", "Team!", "--size", "1")).rejects.toThrow("lowercase");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("attaches by name, read-only when asked", async () => {
    await run("attach", "team", "sb-1", "--path", "/mnt/t", "--read-only");
    expect(api.post).toHaveBeenCalledWith("/api/sandboxes/sb-1/shared-volumes", { volumeId: "svol1", path: "/mnt/t", readOnly: true });
  });

  it("rm asks in a terminal, and a no deletes nothing", async () => {
    vi.mocked(isJSONMode).mockReturnValue(false);
    vi.mocked(isTTY).mockReturnValue(true);
    vi.mocked(p.confirm).mockResolvedValue(false);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    await expect(run("rm", "team")).rejects.toThrow("exit");
    expect(exit).toHaveBeenCalledWith(5);
    expect(api.delete).not.toHaveBeenCalled();
    exit.mockRestore();
    await run("rm", "team", "--yes");
    expect(api.delete).toHaveBeenCalledWith("/api/shared-volumes/svol1");
  });

  it("rm refuses a mounted volume and names the sandboxes", async () => {
    vi.mocked(api.get).mockResolvedValue({ volumes: [{ ...VOL, attachments: [{ sandboxId: "sb-1", path: "/mnt/t" }] }] });
    await expect(run("rm", "team", "--yes")).rejects.toThrow("sb-1");
    expect(api.delete).not.toHaveBeenCalled();
  });
});
