import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerSandbox } from "../../src/commands/sandbox.js";
import { api, APIError } from "../../src/lib/api.js";
import * as format from "../../src/lib/format.js";

const project = "AuditLocalProject0001";
const validate = "/api/sandbox-schedules/validate";
function sandbox(...args: string[]) {
  const program = new Command().exitOverride();
  registerSandbox(program);
  return program.parseAsync(["sandbox", ...args, "-p", project], { from: "user" });
}

afterEach(() => {
  vi.restoreAllMocks();
  format.setJSONMode(false);
});

describe("sandbox create with a schedule", () => {
  it("does not start a sandbox if the schedule check fails", async () => {
    const post = vi.spyOn(api, "post").mockRejectedValue(new APIError(400, "invalid interval"));
    await expect(sandbox("create", "--every", "10s", "--command", "x")).rejects.toThrow("invalid interval");
    expect(post.mock.calls).toEqual([[validate, { every: "10s", command: "x" }]]);
  });

  it("validates the same draft it attaches and keeps the sandbox environment", async () => {
    format.setJSONMode(true);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({ valid: true })
      .mockResolvedValueOnce({ id: "box" })
      .mockResolvedValueOnce({ id: "sch" });
    await sandbox("create", "-e", "default", "--daily-at", "09:00", "--weekdays", "-t", "codex", "--prompt", "Check");
    const input = { cron: "0 9 * * 1-5", agent: "codex", prompt: "Check" };
    expect(post.mock.calls).toEqual([
      [validate, input], ["/api/sandboxes", expect.objectContaining({ environment: "default" })],
      ["/api/sandboxes/box/schedules", input],
    ]);
  });

  it("pauses a scheduled sandbox with no --timeout at the end of its lifetime, and does not leave it running", async () => {
    format.setJSONMode(true);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({ valid: true })
      .mockResolvedValueOnce({ id: "box" })
      .mockResolvedValueOnce({ id: "sch" });
    await sandbox("create", "--every", "10m", "--command", "x");
    expect(post).toHaveBeenCalledWith("/api/sandboxes", expect.objectContaining({ timeoutMs: 300_000, onTimeout: "pause" }));
  });

  it("falls back to the trial's 1-hour lifetime when the trial refuses the pause", async () => {
    format.setJSONMode(true);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({ valid: true })
      .mockRejectedValueOnce(new APIError(403, "not on the trial", "TRIAL_ON_TIMEOUT_PAUSE"))
      .mockResolvedValueOnce({ id: "box" })
      .mockResolvedValueOnce({ id: "sch" });
    await sandbox("create", "--every", "10m", "--command", "x");
    expect(post.mock.calls[2]).toEqual(["/api/sandboxes", expect.objectContaining({ timeoutMs: 3_600_000, onTimeout: undefined })]);
  });

  it.each([
    [["--timeout", "0"], { timeoutMs: 0 }],
    [["--on-timeout", "delete"], { timeoutMs: 300_000, onTimeout: "delete" }],
  ])("sends %j on a scheduled sandbox as given", async (flags, sent) => {
    format.setJSONMode(true);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({ valid: true })
      .mockResolvedValueOnce({ id: "box" })
      .mockResolvedValueOnce({ id: "sch" });
    await sandbox("create", ...(flags as string[]), "--every", "10m", "--command", "x");
    const body = post.mock.calls[1][1] as Record<string, unknown>;
    expect(body).toMatchObject(sent as object);
    if (!("onTimeout" in (sent as object))) expect(body).not.toHaveProperty("onTimeout");
  });

  it("keeps an explicit --timeout on a scheduled sandbox", async () => {
    format.setJSONMode(true);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({ valid: true })
      .mockResolvedValueOnce({ id: "box" })
      .mockResolvedValueOnce({ id: "sch" });
    await sandbox("create", "--timeout", "2h", "--on-timeout", "pause", "--every", "10m", "--command", "x");
    expect(post).toHaveBeenCalledWith("/api/sandboxes", expect.objectContaining({ timeoutMs: 7_200_000, onTimeout: "pause" }));
  });

  it.each([
    ["--every", "1m", "--cron", "@daily", "--command", "x"],
    ["--every", "1m", "--prompt", "test", "--command", "x"],
  ])("rejects conflicting options locally", async (...flags) => {
    const post = vi.spyOn(api, "post").mockRejectedValue(new Error("unexpected request"));
    vi.spyOn(format, "fail").mockImplementation((msg) => { throw new Error(msg); });
    await expect(sandbox("create", ...flags)).rejects.toThrow("Give one");
    expect(post).not.toHaveBeenCalled();
  });
});

describe("project schedule-runs", () => {
  const base = { scheduleId: "sch", sandboxId: "box", startedAt: new Date().toISOString(), status: "succeeded" };
  it("renders the input of each run, including old records without input", async () => {
    const table = vi.spyOn(format, "table").mockImplementation(() => {});
    vi.spyOn(format, "info").mockImplementation(() => {});
    const get = vi.spyOn(api, "get").mockResolvedValue({ runs: [
      { ...base, command: "echo second" }, { ...base, command: "echo first" },
      { ...base, prompt: "Read logs", agent: "claude" }, base,
    ] });
    await sandbox("schedule-runs", "--limit", "50");
    expect(get.mock.calls).toEqual([["/api/sandbox-schedules/runs?projectId=" + project + "&limit=50"]]);
    const cells = table.mock.calls[0][1].map((row) => row[2]);
    expect(cells).toEqual([expect.stringContaining("echo second"), expect.stringContaining("echo first"),
      expect.stringContaining("Read logs"), expect.stringContaining("Not recorded")]);
  });

  it("keeps all 50 rows in JSON even for one schedule", async () => {
    format.setJSONMode(true);
    const rows = Array.from({ length: 50 }, (_, i) => ({ ...base, id: String(i), command: "echo " + i }));
    const output = vi.spyOn(format, "printJSON").mockImplementation(() => {});
    vi.spyOn(api, "get").mockResolvedValue({ runs: rows });
    await sandbox("schedule-runs", "-n", "50");
    expect(output).toHaveBeenCalledWith(rows);
  });

  it("reports a failed history request instead of an empty list", async () => {
    vi.spyOn(api, "get").mockRejectedValue(new APIError(500, "history failed"));
    await expect(sandbox("schedule-runs")).rejects.toThrow("history failed");
  });
});
