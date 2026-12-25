import { beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import * as p from "@clack/prompts";
import { minutes, registerBrowser } from "../../src/commands/browser.js";
import { api, APIError } from "../../src/lib/api.js";
import { isJSONMode, isTTY, printJSON } from "../../src/lib/format.js";

vi.mock("@clack/prompts", () => ({ confirm: vi.fn(), isCancel: () => false }));
vi.mock("../../src/lib/api.js", async (original) => ({
  ...(await original<typeof import("../../src/lib/api.js")>()),
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
vi.mock("../../src/lib/resolve.js", () => ({ resolveProjectScope: vi.fn().mockResolvedValue({ projectId: "prj", scope: {} }) }));
vi.mock("../../src/lib/format.js", async (original) => ({
  ...(await original<typeof import("../../src/lib/format.js")>()),
  isJSONMode: vi.fn(() => true), isTTY: vi.fn(() => false), printJSON: vi.fn(), success: vi.fn(), info: vi.fn(),
}));

const BROWSER = {
  id: "calm-otter-1", status: "running", region: "us-east-1", size: "medium", country: "de", city: "Berlin", proxy: null,
  profileId: "bprof_1", profileName: "work", cdpUrl: "wss://x/devtools/browser?lizard_token=t", liveUrl: "https://x/live", desktopUrl: null,
  createdAt: new Date().toISOString(), stoppedAt: null, expiresAt: null, pricePerHour: 0.0324, durationSeconds: 600, browserCost: 0.0054,
  proxyBytes: 250_000_000, proxyCost: 0.75, metadata: { job: "a" },
};

const run = (...args: string[]) => {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerBrowser(program);
  return program.parseAsync(["browser", ...args], { from: "user" });
};

describe("browser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isJSONMode).mockReturnValue(true);
    vi.mocked(isTTY).mockReturnValue(false);
    vi.mocked(api.post).mockResolvedValue(BROWSER);
    vi.mocked(api.patch).mockResolvedValue(BROWSER);
    vi.mocked(api.delete).mockResolvedValue({ id: BROWSER.id, status: "stopped" });
  });

  it("launch sends only what was asked, so the server's defaults hold", async () => {
    await run("launch");
    expect(api.post).toHaveBeenCalledWith("/api/browsers", { projectId: "prj" });
    expect(printJSON).toHaveBeenCalledWith(BROWSER);
  });

  it("launch passes every option in the API's words", async () => {
    await run("launch", "--country", "DE", "--city", "Berlin", "--profile", "new", "-s", "large", "--timeout", "2h",
      "--viewport", "1280x800", "--no-captcha", "--label", "job=a", "--label", "team=x=y");
    expect(api.post).toHaveBeenCalledWith("/api/browsers", {
      projectId: "prj", country: "de", city: "Berlin", profile: "new", size: "large", timeoutMinutes: 120,
      viewport: { width: 1280, height: 800 }, solveCaptchas: false, metadata: { job: "a", team: "x=y" },
    });
  });

  it.each(["small", "medium", "large", "big"])("launch sends --size %s; other sizes are refused", async (size) => {
    await run("launch", "--size", size);
    expect(api.post).toHaveBeenCalledWith("/api/browsers", { projectId: "prj", size });
    await expect(run("launch", "--size", "nano")).rejects.toThrow("small, medium, large, big");
  });

  it("launch --timeout 0 is no limit, not the default", async () => {
    await run("launch", "--timeout", "0");
    expect(api.post).toHaveBeenCalledWith("/api/browsers", { projectId: "prj", timeoutMinutes: 0 });
  });

  it("refuses options that cannot work together before calling the API", async () => {
    await expect(run("launch", "--city", "Berlin")).rejects.toThrow("--country");
    await expect(run("launch", "--country", "us", "--proxy", "http://h:1")).rejects.toThrow("cannot be used with");
    await expect(run("launch", "--country", "usa")).rejects.toThrow("2-letter");
    await expect(run("proxy", "b1", "--rotate", "--direct")).rejects.toThrow("cannot be used with");
    await expect(run("profile", "create", "x", "--city", "Berlin")).rejects.toThrow("--country");
    expect(api.post).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it("reads times", () => {
    expect([minutes("45"), minutes("30m"), minutes("2h"), minutes("7d")]).toEqual([45, 30, 120, 10080]);
    for (const bad of ["", "2 weeks", "1.5h", "-5", "8d"]) expect(() => minutes(bad)).toThrow("--timeout");
  });

  it("list filters by status and labels", async () => {
    vi.mocked(api.get).mockResolvedValue({ browsers: [], nextCursor: null });
    await run("list", "--status", "running", "--label", "job=crawl 42", "--label", "team");
    expect(api.get).toHaveBeenCalledWith("/api/browsers?projectId=prj&status=running&limit=50&metadata=job%3Dcrawl%2042&metadata=team");
  });

  it("proxy shows the state, and changes it first when asked", async () => {
    vi.mocked(api.get).mockResolvedValue({ mode: "lizard", country: "de", city: null, proxy: null, exitIp: "1.2.3.4" });
    await run("proxy", "b1");
    expect(api.patch).not.toHaveBeenCalled();
    await run("proxy", "b1", "--rotate");
    await run("proxy", "b1", "--country", "de", "--city", "Berlin");
    await run("proxy", "b1", "--url", "http://u:p@h:1");
    await run("proxy", "b1", "--direct");
    expect(vi.mocked(api.patch).mock.calls).toEqual([
      ["/api/browsers/b1/proxy", { rotate: true }],
      ["/api/browsers/b1/proxy", { country: "de", city: "Berlin" }],
      ["/api/browsers/b1/proxy", { proxy: "http://u:p@h:1" }],
      ["/api/browsers/b1/proxy", { mode: "direct" }],
    ]);
  });

  it("stop takes several ids", async () => {
    await run("stop", "b1", "b2");
    expect(vi.mocked(api.delete).mock.calls.map((c) => c[0])).toEqual(["/api/browsers/b1", "/api/browsers/b2"]);
  });

  it("says what a bare 404 means, and leaves other errors alone", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new APIError(404, "Not found"));
    await expect(run("show", "b1")).rejects.toMatchObject({ code: "BROWSERS_NOT_AVAILABLE", status: 404 });
    vi.mocked(api.get).mockRejectedValueOnce(new APIError(404, "Browser not found"));
    await expect(run("show", "b1")).rejects.toThrow("Browser not found");
  });

  it("profile delete asks in a terminal, and a no deletes nothing", async () => {
    vi.mocked(isJSONMode).mockReturnValue(false);
    vi.mocked(isTTY).mockReturnValue(true);
    vi.mocked(p.confirm).mockResolvedValue(false);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    await expect(run("profile", "delete", "my work")).rejects.toThrow("exit");
    expect(api.delete).not.toHaveBeenCalled();
    exit.mockRestore();
    await run("profile", "delete", "my work", "--yes");
    expect(api.delete).toHaveBeenCalledWith("/api/browser-profiles/my%20work?projectId=prj");
  });

  it("prints the cost with the proxy traffic, and the URLs", async () => {
    vi.mocked(isJSONMode).mockReturnValue(false);
    vi.mocked(api.get).mockResolvedValue(BROWSER);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await run("show", BROWSER.id);
    const text = log.mock.calls.map((c) => c[0]).join("\n");
    log.mockRestore();
    expect(text).toContain("Berlin, DE");
    expect(text).toContain("$0.0054 for 10m, $0.75 for 250 MB of proxy traffic");
    expect(text).toContain(BROWSER.cdpUrl);
  });
});
