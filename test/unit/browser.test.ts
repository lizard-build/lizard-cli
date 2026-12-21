import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Command } from "commander";
import { registerBrowser, browserCreateBody, parseBrowserTimeout, parseViewport, type Browser } from "../../src/commands/browser.js";
import { setAccessToken, setBaseURL } from "../../src/lib/api.js";
import { setJSONMode } from "../../src/lib/format.js";
import { getProjectLink } from "../../src/lib/config.js";
import open from "open";

vi.mock("open", () => ({ default: vi.fn(async () => undefined) }));
vi.mock("../../src/lib/config.js", async (orig) => ({
  ...(await orig<typeof import("../../src/lib/config.js")>()),
  getProjectLink: vi.fn(() => null),
}));

const fetchMock = vi.fn();
let stdout: string[];
let stderr: string[];
let argv: string[];

const ANSI = /\x1b\[[0-9;]*m/g;
const out = () => stdout.join("\n").replace(ANSI, "");
const err = () => stderr.join("").replace(ANSI, "");

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Answers each request by "METHOD path?query". */
function routes(table: Record<string, () => Response>) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const key = `${init?.method ?? "GET"} ${u.pathname}${u.search}`;
    const handler = table[key];
    if (!handler) return reply(500, { error: `no route ${key}` });
    return handler();
  });
}

function calls() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    key: `${init?.method ?? "GET"} ${new URL(url).pathname}${new URL(url).search}`,
    body: init?.body ? JSON.parse(init.body as string) : undefined,
    auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
  }));
}

function run(args: string[]) {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
  registerBrowser(program);
  return program.parseAsync(["browser", ...args], { from: "user" });
}

const CDP = "wss://sbx1-9222.sandbox.us-east-1.onlizard.com/devtools/browser?lizard_token=SECRETCDP";
const LIVE = "https://sbx1-6080.sandbox.us-east-1.onlizard.com/?lizard_token=SECRETLIVE";

const running: Browser = {
  id: "sbx1", status: "running", region: "us-east-1", size: "medium", country: "us", proxy: "lizard:us:abc123",
  profileId: "bprof_abc", profileName: "calm-otter", solveCaptchas: true, viewport: { width: 1920, height: 1080 },
  cdpUrl: CDP, liveUrl: LIVE, createdAt: new Date().toISOString(), stoppedAt: null,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(), pricePerHour: 0.0324,
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  setBaseURL("https://lizard.build");
  setAccessToken("liz_testkey_do_not_print");
  setJSONMode(false);
  vi.mocked(getProjectLink).mockReturnValue(null);
  vi.mocked(open).mockReset();
  stdout = [];
  stderr = [];
  argv = process.argv;
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.join(" ")); });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: any) => { stdout.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => { stderr.push(String(chunk)); return true; });
});

afterEach(() => {
  process.argv = argv;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setJSONMode(false);
});

describe("option parsing", () => {
  test("--timeout: minutes, durations, 0/off; refuses more than 7 days", () => {
    expect(parseBrowserTimeout("90")).toBe(90);
    expect(parseBrowserTimeout("30m")).toBe(30);
    expect(parseBrowserTimeout("2h")).toBe(120);
    expect(parseBrowserTimeout("1d")).toBe(1440);
    expect(parseBrowserTimeout("0")).toBe(0);
    expect(parseBrowserTimeout("off")).toBe(0);
    expect(() => parseBrowserTimeout("8d")).toThrow(/at most 7d/);
    expect(() => parseBrowserTimeout("soon")).toThrow();
  });
  test("--viewport WIDTHxHEIGHT within bounds", () => {
    expect(parseViewport("1280x720")).toEqual({ width: 1280, height: 720 });
    expect(() => parseViewport("100x100")).toThrow(/640x480/);
    expect(() => parseViewport("wide")).toThrow();
  });
  test("create body: only what was asked, country lowercased, no captchas only when off", () => {
    expect(browserCreateBody({})).toEqual({});
    expect(browserCreateBody({ captchas: true })).toEqual({});
    expect(browserCreateBody({ country: "US", profile: "new", size: "large", timeout: 0, captchas: false, viewport: { width: 1280, height: 720 } }, "proj1"))
      .toEqual({ projectId: "proj1", country: "us", profile: "new", size: "large", timeoutMinutes: 0, solveCaptchas: false, viewport: { width: 1280, height: 720 } });
  });
  test("create body: refuses --country with --proxy, a bad country or proxy URL", () => {
    expect(() => browserCreateBody({ country: "us", proxy: "http://h:1" })).toThrow(/not both/);
    expect(() => browserCreateBody({ country: "usa" })).toThrow(/2-letter/);
    expect(() => browserCreateBody({ proxy: "ftp://h" })).toThrow(/socks5/);
    expect(browserCreateBody({ proxy: "socks5://u:p@h:1080" })).toEqual({ proxy: "socks5://u:p@h:1080" });
  });
});

describe("lizard browser create", () => {
  test("posts the flags and prints id, profile, proxy and both URLs", async () => {
    routes({ "POST /api/browsers": () => reply(201, running) });
    await run(["create", "--country", "us", "--profile", "new", "--timeout", "2h", "--no-captchas", "--viewport", "1280x720", "-s", "small"]);
    expect(calls()[0].body).toEqual({ country: "us", profile: "new", timeoutMinutes: 120, solveCaptchas: false, viewport: { width: 1280, height: 720 }, size: "small" });
    expect(err()).toContain("Browser sbx1 running");
    expect(err()).toContain("Profile: calm-otter (bprof_abc)");
    expect(err()).toContain("Proxy: lizard:us:abc123");
    expect(out()).toContain(`CDP:  ${CDP}`);
    expect(out()).toContain(`Live: ${LIVE}`);
    expect(out() + err()).not.toContain("liz_testkey");
  });

  test("start is an alias; the linked project is sent", async () => {
    vi.mocked(getProjectLink).mockReturnValue({ projectId: "linkedProj" } as any);
    routes({ "POST /api/browsers": () => reply(201, running) });
    setJSONMode(true);
    await run(["start"]);
    expect(calls()[0].body).toEqual({ projectId: "linkedProj" });
    expect(JSON.parse(out())).toMatchObject({ id: "sbx1", cdpUrl: CDP, liveUrl: LIVE });
  });

  test("an API error with a code goes through as is", async () => {
    routes({ "POST /api/browsers": () => reply(409, { code: "PROFILE_IN_USE", error: "This profile is in use by browser sbx0; stop it first" }) });
    await expect(run(["create", "--profile", "calm-otter"])).rejects.toMatchObject({ status: 409, code: "PROFILE_IN_USE" });
  });

  test("a bare 404 means Browsers are off for the account", async () => {
    routes({ "POST /api/browsers": () => reply(404, { error: "Not found" }) });
    await expect(run(["create"])).rejects.toMatchObject({ status: 404, code: "BROWSERS_NOT_ENABLED", message: "Browsers are not enabled for this account" });
  });

  test("a 404 that names what is missing stays as it is", async () => {
    routes({ "GET /api/browsers/nope": () => reply(404, { error: "Browser not found" }) });
    await expect(run(["get", "nope"])).rejects.toMatchObject({ status: 404, message: "Browser not found" });
  });
});

describe("lizard browser list / get / stop / cdp / open / countries", () => {
  test("list never prints the URLs, in a table or in JSON", async () => {
    routes({ "GET /api/browsers": () => reply(200, { browsers: [running] }) });
    await run(["list"]);
    expect(out()).toContain("sbx1");
    expect(out()).toContain("calm-otter");
    expect(out()).toContain("lizard:us:abc123");
    expect(out()).not.toContain("SECRET");
    setJSONMode(true);
    stdout = [];
    await run(["ls"]);
    const json = JSON.parse(out());
    expect(json.browsers[0]).toMatchObject({ id: "sbx1", status: "running", profileName: "calm-otter" });
    expect(json.browsers[0]).not.toHaveProperty("cdpUrl");
    expect(out()).not.toContain("SECRET");
  });

  test("list --project filters by the project", async () => {
    routes({ "GET /api/browsers?projectId=AbcdefghijklmnopqrstU": () => reply(200, { browsers: [] }) });
    await run(["list", "-p", "AbcdefghijklmnopqrstU"]);
    expect(out()).toContain("No browsers");
  });

  test("get shows both URLs", async () => {
    routes({ "GET /api/browsers/sbx1": () => reply(200, running) });
    await run(["get", "sbx1"]);
    expect(out()).toContain(CDP);
    expect(out()).toContain(LIVE);
  });

  test("stop (and its alias delete) calls DELETE", async () => {
    routes({ "DELETE /api/browsers/sbx1": () => reply(200, { id: "sbx1", status: "stopped" }) });
    await run(["stop", "sbx1"]);
    await run(["delete", "sbx1"]);
    expect(calls().map((c) => c.key)).toEqual(["DELETE /api/browsers/sbx1", "DELETE /api/browsers/sbx1"]);
    expect(err()).toContain("Browser sbx1 stopped");
  });

  test("cdp prints only the URL, even when stdout is a pipe (JSON mode on its own)", async () => {
    routes({ "GET /api/browsers/sbx1": () => reply(200, running) });
    setJSONMode(true);
    process.argv = ["node", "lizard", "browser", "cdp", "sbx1"];
    await run(["cdp", "sbx1"]);
    expect(stdout.join("")).toBe(CDP + "\n");
  });

  test("cdp --json prints {id, cdpUrl}", async () => {
    routes({ "GET /api/browsers/sbx1": () => reply(200, running) });
    setJSONMode(true);
    process.argv = ["node", "lizard", "browser", "cdp", "sbx1", "--json"];
    await run(["cdp", "sbx1"]);
    expect(JSON.parse(out())).toEqual({ id: "sbx1", cdpUrl: CDP });
  });

  test("cdp of a stopped browser fails", async () => {
    routes({ "GET /api/browsers/sbx1": () => reply(200, { ...running, status: "stopped", cdpUrl: null, liveUrl: null }) });
    await expect(run(["cdp", "sbx1"])).rejects.toThrow(/stopped/);
  });

  test("open opens the live URL; prints it when it cannot", async () => {
    routes({ "GET /api/browsers/sbx1": () => reply(200, running) });
    await run(["open", "sbx1"]);
    expect(open).toHaveBeenCalledWith(LIVE);
    expect(out()).not.toContain(LIVE);
    vi.mocked(open).mockRejectedValueOnce(new Error("no display"));
    await run(["open", "sbx1"]);
    expect(out()).toContain(LIVE);
  });

  test("open in JSON mode reports the URL instead of opening", async () => {
    routes({ "GET /api/browsers/sbx1": () => reply(200, running) });
    setJSONMode(true);
    await run(["open", "sbx1"]);
    expect(open).not.toHaveBeenCalled();
    expect(JSON.parse(out())).toEqual({ id: "sbx1", liveUrl: LIVE, opened: false });
  });

  test("countries lists codes and the proxy price", async () => {
    routes({ "GET /api/browsers/countries": () => reply(200, { countries: [{ code: "us", name: "United States" }, { code: "de", name: "Germany" }], proxyPricePerGb: 4, proxiesAvailable: true }) });
    await run(["countries"]);
    expect(out()).toMatch(/us\s+United States/);
    expect(err()).toContain("$4/GB");
  });
});

describe("lizard browser profile", () => {
  const profile = { id: "bprof_abc", name: "calm-otter", projectId: "p1", region: "us-east-1", createdAt: new Date().toISOString(), lastUsedAt: null, inUseBy: null };

  test("create without a name sends none (the server picks one)", async () => {
    routes({ "POST /api/browser-profiles": () => reply(201, profile) });
    await run(["profile", "create"]);
    expect(calls()[0].body).toEqual({});
    expect(err()).toContain("Profile calm-otter created (bprof_abc)");
  });

  test("create with a name in the linked project", async () => {
    vi.mocked(getProjectLink).mockReturnValue({ projectId: "linkedProj" } as any);
    routes({ "POST /api/browser-profiles": () => reply(201, { ...profile, name: "shop" }) });
    await run(["profile", "create", "shop"]);
    expect(calls()[0].body).toEqual({ name: "shop", projectId: "linkedProj" });
  });

  test("a taken name is a 409 with its code", async () => {
    routes({ "POST /api/browser-profiles": () => reply(409, { code: "PROFILE_NAME_TAKEN", error: "A profile named shop already exists in this project" }) });
    await expect(run(["profile", "create", "shop"])).rejects.toMatchObject({ status: 409, code: "PROFILE_NAME_TAKEN" });
  });

  test("list, ls and `browser profiles` all list", async () => {
    routes({ "GET /api/browser-profiles": () => reply(200, { profiles: [profile] }) });
    await run(["profile", "list"]);
    await run(["profile", "ls"]);
    await run(["profiles"]);
    expect(calls()).toHaveLength(3);
    expect(out()).toContain("calm-otter");
  });

  test("rename PATCHes the ref (name or id), with the linked project", async () => {
    vi.mocked(getProjectLink).mockReturnValue({ projectId: "linkedProj" } as any);
    routes({ "PATCH /api/browser-profiles/calm-otter?projectId=linkedProj": () => reply(200, { ...profile, name: "shop" }) });
    await run(["profile", "rename", "calm-otter", "shop"]);
    expect(calls()[0].body).toEqual({ name: "shop" });
    expect(err()).toContain("Profile renamed to shop");
  });

  test("delete by name", async () => {
    routes({ "DELETE /api/browser-profiles/my%20profile": () => reply(200, { ok: true }) });
    setJSONMode(true);
    await run(["profile", "delete", "my profile"]);
    expect(JSON.parse(out())).toEqual({ ref: "my profile", deleted: true });
  });

  test("a bare 404 on profiles also says Browsers are off", async () => {
    routes({ "GET /api/browser-profiles": () => reply(404, { error: "Not found" }) });
    await expect(run(["profiles"])).rejects.toMatchObject({ code: "BROWSERS_NOT_ENABLED" });
  });
});
