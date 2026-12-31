import { parseAgents } from "../../src/lib/agent-choice.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Command } from "commander";
import {
  registerBrowser, browserCreateBody, parseBrowserTimeout, parseViewport, parseLabels, parseLabelFilters, browserListPath,
  listPage, allPages, placeBody, proxyChangeBody, downloadTarget, type Browser,
} from "../../src/commands/browser.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
    headers: (init?.headers as Record<string, string> | undefined) ?? {},
  }));
}

function run(args: string[]) {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
  registerBrowser(program);
  return program.parseAsync(["browser", ...args], { from: "user" });
}

const CDP = "wss://sbx1-9222.sandbox.us-east-1.onlizard.com/devtools/browser?lizard_token=SECRETCDP";
const LIVE = "https://sbx1-6080.sandbox.us-east-1.onlizard.com/?lizard_token=SECRETLIVE";
const DESKTOP = "https://sbx1-6080.sandbox.us-east-1.onlizard.com/vnc.html?lizard_token=SECRETDESK";

const running: Browser = {
  id: "sbx1", status: "running", region: "us-east-1", size: "medium", country: "us", proxy: "lizard:us:abc123",
  profileId: "bprof_abc", profileName: "calm-otter", solveCaptchas: true, viewport: { width: 1920, height: 1080 },
  cdpUrl: CDP, liveUrl: LIVE, desktopUrl: DESKTOP, metadata: { job: "crawl-42" }, durationSeconds: 125, browserCost: 0.0011, createdAt: new Date().toISOString(), stoppedAt: null,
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
  // A desktop: openURL() does not try over SSH, in CI or with no display.
  for (const k of ["SSH_CLIENT", "SSH_TTY", "SSH_CONNECTION", "CI"]) vi.stubEnv(k, "");
  vi.stubEnv("DISPLAY", ":0");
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
  vi.unstubAllEnvs();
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
    expect(browserCreateBody({ captcha: true })).toEqual({});
    expect(browserCreateBody({ environment: " staging " }, "proj1")).toEqual({ projectId: "proj1", environment: "staging" });
    expect(browserCreateBody({ agents: parseAgents("claude, Codex,claude") })).toEqual({ agents: ["claude", "codex"] });
    expect(browserCreateBody({ agents: parseAgents("none") })).toEqual({ agents: [] });
    for (const bad of ["", " , ", "none,claude"]) expect(() => parseAgents(bad)).toThrow(/--agents/);
    expect(browserCreateBody({ environment: "none" })).toEqual({ environment: "none" });
    expect(() => browserCreateBody({ environment: "" })).toThrow(/--environment/);
    expect(browserCreateBody({ country: "US", profile: "new", size: "large", timeout: 0, captcha: false, viewport: { width: 1280, height: 720 } }, "proj1"))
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
    await run(["create", "--country", "us", "--profile", "new", "--timeout", "2h", "--no-captcha", "--viewport", "1280x720", "-s", "small"]);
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
    await expect(run(["create"])).rejects.toMatchObject({ status: 404, code: "BROWSERS_NOT_AVAILABLE", message: "Lizard Browsers are not available on this account yet." });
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

  test("open over SSH prints the URL and does not claim it opened", async () => {
    vi.stubEnv("SSH_CONNECTION", "1.2.3.4 5 6.7.8.9 22");
    routes({ "GET /api/browsers/sbx1": () => reply(200, running) });
    await run(["open", "sbx1"]);
    expect(open).not.toHaveBeenCalled();
    expect(out()).toContain(LIVE);
    expect(err()).not.toContain("Opened");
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
    expect(err()).toContain("$4 per GB");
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
    expect(JSON.parse(out())).toEqual({ deleted: "my profile" });
  });

  test("a bare 404 on profiles also says Browsers are off", async () => {
    routes({ "GET /api/browser-profiles": () => reply(404, { error: "Not found" }) });
    await expect(run(["profiles"])).rejects.toMatchObject({ code: "BROWSERS_NOT_AVAILABLE" });
  });
});

describe("new Browsers API pieces: pure parts", () => {
  test("--label k=v makes metadata; refuses a bare key, =, too many", () => {
    expect(parseLabels(["job=crawl-42", "team=", "a=b=c"])).toEqual({ job: "crawl-42", team: "", a: "b=c" });
    expect(() => parseLabels(["job"])).toThrow(/key=value/);
    expect(() => parseLabels(["=x"])).toThrow(/1-64/);
    expect(() => parseLabels(Array.from({ length: 11 }, (_, i) => `k${i}=v`))).toThrow(/at most 10/);
    expect(browserCreateBody({ label: ["job=1"] })).toEqual({ metadata: { job: "1" } });
  });
  test("list filters: key or key=value, repeated metadata params", () => {
    expect(parseLabelFilters(["job", "team=growth"])).toEqual(["job", "team=growth"]);
    expect(() => parseLabelFilters(["=x"])).toThrow();
    expect(browserListPath({})).toBe("/api/browsers");
    expect(browserListPath({ projectId: "p1", status: "running", labels: ["job", "team=a b"], limit: 10, cursor: "abc" }))
      .toBe("/api/browsers?projectId=p1&status=running&metadata=job&metadata=team%3Da+b&limit=10&cursor=abc");
  });
  test("listPage reads {browsers, nextCursor}, {browsers} and a bare array", () => {
    expect(listPage([{ id: "a" }], "browsers")).toEqual({ items: [{ id: "a" }], nextCursor: null });
    expect(listPage({ browsers: [{ id: "a" }] }, "browsers")).toEqual({ items: [{ id: "a" }], nextCursor: null });
    expect(listPage({ profiles: [], nextCursor: "c1" }, "profiles")).toEqual({ items: [], nextCursor: "c1" });
  });
  test("allPages follows cursors and stops on a repeat", async () => {
    const pages: Record<string, { items: number[]; nextCursor: string | null }> = {
      "": { items: [1, 2], nextCursor: "c1" }, c1: { items: [3], nextCursor: "c2" }, c2: { items: [4], nextCursor: null },
    };
    expect(await allPages((c) => Promise.resolve(pages[c ?? ""]))).toEqual([1, 2, 3, 4]);
    let n = 0;
    expect(await allPages(() => Promise.resolve({ items: [n++], nextCursor: "same" }))).toEqual([0, 1]);
  });
  test("proxy flags: exactly one", () => {
    expect(proxyChangeBody({})).toBeNull();
    expect(proxyChangeBody({ rotate: true })).toEqual({ rotate: true });
    expect(proxyChangeBody({ country: "DE" })).toEqual({ country: "de" });
    expect(proxyChangeBody({ direct: true })).toEqual({ mode: "direct" });
    expect(proxyChangeBody({ url: "socks5://u:p@h:1" })).toEqual({ proxy: "socks5://u:p@h:1" });
    expect(() => proxyChangeBody({ rotate: true, direct: true })).toThrow(/one of/);
    expect(() => proxyChangeBody({ country: "deu" })).toThrow(/2-letter/);
    expect(() => proxyChangeBody({ url: "ftp://h" })).toThrow(/socks5/);
  });
  test("download target: the name here, -o file, -o folder; never a path from the name", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lzb-"));
    expect(downloadTarget("report.pdf")).toBe("report.pdf");
    expect(downloadTarget("../../etc/passwd")).toBe("passwd");
    expect(downloadTarget("report.pdf", path.join(dir, "x.pdf"))).toBe(path.join(dir, "x.pdf"));
    expect(downloadTarget("report.pdf", dir)).toBe(path.join(dir, "report.pdf"));
    fs.rmSync(dir, { recursive: true });
  });
});

describe("new Browsers API commands", () => {
  test("create sends labels and the Idempotency-Key header", async () => {
    routes({ "POST /api/browsers": () => reply(200, running) });
    await run(["create", "--label", "job=crawl-42", "--label", "team=growth", "--idempotency-key", "crawl-42"]);
    expect(calls()[0].body).toEqual({ metadata: { job: "crawl-42", team: "growth" } });
    expect(calls()[0].headers["Idempotency-Key"]).toBe("crawl-42");
    expect(err()).toContain("Labels: job=crawl-42");
    expect(err()).toContain("Running for: 2 min, $0.0011 so far");
  });

  test("proxy traffic shows with its cost, and is in the list's Cost", async () => {
    const b = { ...running, proxyBytes: 1024 ** 3, proxyCost: 3 };
    routes({ "GET /api/browsers/sbx1": () => reply(200, b), "GET /api/browsers": () => reply(200, { browsers: [b], nextCursor: null }) });
    await run(["get", "sbx1"]);
    expect(err()).toContain("Proxy traffic: 1.0 GB, $3.0000");
    await run(["list"]);
    expect(out()).toContain("$3.0011");
  });

  test("create without --idempotency-key sends no such header", async () => {
    routes({ "POST /api/browsers": () => reply(201, running) });
    await run(["create"]);
    expect(calls()[0].headers).not.toHaveProperty("Idempotency-Key");
  });

  test("get shows the desktop URL next to the live view; not when there is no live view", async () => {
    routes({ "GET /api/browsers/sbx1": () => reply(200, running) });
    await run(["get", "sbx1"]);
    expect(out()).toContain(`Desktop: ${DESKTOP}`);
    stdout = [];
    routes({ "GET /api/browsers/sbx1": () => reply(200, { ...running, liveUrl: null }) });
    await run(["get", "sbx1"]);
    expect(out()).not.toContain(DESKTOP);
  });

  test("list --status --label --limit sends the filters; never a URL, desktop included", async () => {
    routes({ "GET /api/browsers?status=running&metadata=job&metadata=team%3Dgrowth&limit=5": () => reply(200, { browsers: [running], nextCursor: "CUR1" }) });
    await run(["list", "--status", "running", "--label", "job", "--label", "team=growth", "--limit", "5"]);
    expect(out()).toContain("job=crawl-42");
    expect(out()).toContain("$0.0011");
    expect(out() + err()).not.toContain("SECRET");
    expect(err()).toContain("--cursor CUR1");
    setJSONMode(true);
    stdout = [];
    await run(["list", "--status", "running", "--label", "job", "--label", "team=growth", "--limit", "5"]);
    const json = JSON.parse(out());
    expect(json.nextCursor).toBe("CUR1");
    expect(json.browsers[0]).not.toHaveProperty("desktopUrl");
    expect(out()).not.toContain("SECRET");
  });

  test("list --all follows nextCursor", async () => {
    routes({
      "GET /api/browsers": () => reply(200, { browsers: [running], nextCursor: "C1" }),
      "GET /api/browsers?cursor=C1": () => reply(200, { browsers: [{ ...running, id: "sbx2" }], nextCursor: null }),
    });
    setJSONMode(true);
    await run(["list", "--all"]);
    expect(JSON.parse(out()).browsers.map((b: Browser) => b.id)).toEqual(["sbx1", "sbx2"]);
  });

  test("list --status refuses anything else", async () => {
    await expect(run(["list", "--status", "paused"])).rejects.toThrow();
  });

  test("proxy shows mode, proxy and exit IP", async () => {
    routes({ "GET /api/browsers/sbx1/proxy": () => reply(200, { mode: "lizard", country: "us", proxy: "lizard:us:abc", exitIp: "203.0.113.7" }) });
    await run(["proxy", "sbx1"]);
    expect(out()).toContain("Mode:    lizard (Lizard residential proxy in us)");
    expect(out()).toContain("Exit IP: 203.0.113.7");
  });

  test("proxy --rotate PATCHes, then shows the new exit IP", async () => {
    routes({
      "PATCH /api/browsers/sbx1/proxy": () => reply(200, running),
      "GET /api/browsers/sbx1/proxy": () => reply(200, { mode: "lizard", country: "us", proxy: "lizard:us:new", exitIp: "203.0.113.8" }),
    });
    setJSONMode(true);
    await run(["proxy", "sbx1", "--rotate"]);
    expect(calls().map((c) => c.key)).toEqual(["PATCH /api/browsers/sbx1/proxy", "GET /api/browsers/sbx1/proxy"]);
    expect(calls()[0].body).toEqual({ rotate: true });
    expect(JSON.parse(out())).toEqual({ id: "sbx1", mode: "lizard", country: "us", proxy: "lizard:us:new", exitIp: "203.0.113.8" });
  });

  test("proxy --direct / --url / --country bodies; two at once is refused before any call", async () => {
    routes({ "PATCH /api/browsers/sbx1/proxy": () => reply(200, running), "GET /api/browsers/sbx1/proxy": () => reply(200, { mode: "direct", country: null, proxy: null, exitIp: null }) });
    await run(["proxy", "sbx1", "--direct"]);
    await run(["proxy", "sbx1", "--url", "http://u:p@h:8080"]);
    await run(["proxy", "sbx1", "--country", "GB"]);
    expect(calls().filter((c) => c.key.startsWith("PATCH")).map((c) => c.body)).toEqual([{ mode: "direct" }, { proxy: "http://u:p@h:8080" }, { country: "gb" }]);
    fetchMock.mockClear();
    await expect(run(["proxy", "sbx1", "--direct", "--rotate"])).rejects.toThrow(/one of/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("downloads lists files; download saves one", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lzb-"));
    routes({
      "GET /api/browsers/sbx1/downloads": () => reply(200, { files: [{ name: "report 1.pdf", size: 2048, modifiedAt: new Date().toISOString() }] }),
      "GET /api/browsers/sbx1/downloads/report%201.pdf": () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "application/octet-stream" } }),
    });
    await run(["downloads", "sbx1"]);
    expect(out()).toContain("report 1.pdf");
    expect(out()).toContain("2.0 KB");
    await run(["download", "sbx1", "report 1.pdf", "-o", dir]);
    expect([...fs.readFileSync(path.join(dir, "report 1.pdf"))]).toEqual([1, 2, 3]);
    fs.rmSync(dir, { recursive: true });
  });

  test("download of a missing file is the server's 404 with its code", async () => {
    routes({ "GET /api/browsers/sbx1/downloads/nope.pdf": () => reply(404, { code: "DOWNLOAD_NOT_FOUND", error: "No download named nope.pdf" }) });
    await expect(run(["download", "sbx1", "nope.pdf"])).rejects.toMatchObject({ status: 404, code: "DOWNLOAD_NOT_FOUND" });
  });

  test("upload posts base64 and prints the path in the browser on stdout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lzb-"));
    const file = path.join(dir, "invoice.pdf");
    fs.writeFileSync(file, "hello");
    routes({ "POST /api/browsers/sbx1/files": () => reply(201, { path: "/root/Uploads/invoice.pdf", name: "invoice.pdf", size: 5 }) });
    await run(["upload", "sbx1", file]);
    expect(calls()[0].body).toEqual({ name: "invoice.pdf", content: Buffer.from("hello").toString("base64") });
    expect(stdout[0]).toBe("/root/Uploads/invoice.pdf");
    fs.rmSync(dir, { recursive: true });
  });

  test("limits: sandboxes or vCPU", async () => {
    routes({ "GET /api/browsers/limits": () => reply(200, { running: 2, runningLimit: 20, unit: "sandboxes", vcpuLimit: null }) });
    await run(["limits"]);
    expect(out()).toContain("Running browsers: 2");
    expect(out()).toContain("20 running sandboxes");
    stdout = [];
    routes({ "GET /api/browsers/limits": () => reply(200, { running: 1, runningLimit: null, unit: "vcpu", vcpuLimit: 60 }) });
    await run(["limits"]);
    expect(out()).toContain("60 vCPU");
  });

  test("profile list --query --limit, and --all follows cursors", async () => {
    const profile = { id: "bprof_abc", name: "shop", projectId: "p1", region: "us-east-1", createdAt: new Date().toISOString(), lastUsedAt: null, inUseBy: null };
    routes({
      "GET /api/browser-profiles?query=sh&limit=1": () => reply(200, { profiles: [profile], nextCursor: "P1" }),
      "GET /api/browser-profiles?query=sh&limit=1&cursor=P1": () => reply(200, { profiles: [{ ...profile, id: "bprof_def", name: "shop2" }], nextCursor: null }),
    });
    await run(["profile", "list", "--query", "sh", "--limit", "1"]);
    expect(out()).toContain("shop");
    expect(err()).toContain("--cursor P1");
    setJSONMode(true);
    stdout = [];
    await run(["profiles", "-q", "sh", "--limit", "1", "--all"]);
    expect(JSON.parse(out()).profiles.map((p: { name: string }) => p.name)).toEqual(["shop", "shop2"]);
  });
});

describe("cancelling a launch", () => {
  const exits: number[] = [];
  beforeEach(() => {
    exits.length = 0;
    vi.spyOn(process, "exit").mockImplementation(((code: number) => { exits.push(code); throw new Error(`exit ${code}`); }) as any);
  });

  /** The launch answers `made` after Ctrl-C was pressed. */
  const cancelledLaunch = (made: Browser, rest: Record<string, () => Response>) => {
    routes({ "POST /api/browsers": () => { process.emit("SIGINT"); return reply(201, made); }, ...rest });
  };

  test("Ctrl-C stops the browser once it is up, and exits 5", async () => {
    cancelledLaunch(running, { "DELETE /api/browsers/sbx1": () => reply(200, { id: "sbx1", status: "stopped" }) });
    await expect(run(["create", "--profile", "shop"])).rejects.toThrow("exit 5");
    expect(calls().map((c) => c.key)).toEqual(["POST /api/browsers", "DELETE /api/browsers/sbx1"]);
    expect(err()).toContain("Cancelled; browser sbx1 was stopped");
    expect(out()).not.toContain(CDP);
  });

  test("a profile made for that launch goes too", async () => {
    cancelledLaunch(running, {
      "DELETE /api/browsers/sbx1": () => reply(200, { id: "sbx1", status: "stopped" }),
      "DELETE /api/browser-profiles/bprof_abc": () => reply(200, { ok: true }),
    });
    await expect(run(["create", "--profile", "new"])).rejects.toThrow("exit 5");
    expect(calls().map((c) => c.key)).toContain("DELETE /api/browser-profiles/bprof_abc");
  });

  test("a browser that could not be stopped is named", async () => {
    cancelledLaunch(running, { "DELETE /api/browsers/sbx1": () => reply(500, { error: "boom" }) });
    await expect(run(["create"])).rejects.toThrow("exit 5");
    expect(err()).toContain("lizard browser stop sbx1");
  });

  test("with an --idempotency-key it leaves at once and stops nothing", async () => {
    routes({ "POST /api/browsers": () => reply(201, running) });
    fetchMock.mockImplementation(async () => { try { process.emit("SIGINT"); } catch {} throw new Error("gone"); });
    await expect(run(["create", "--idempotency-key", "k1"])).rejects.toThrow();
    expect(exits[0]).toBe(5);
    expect(calls().map((c) => c.key)).toEqual(["POST /api/browsers"]);
    expect(err()).toContain("same --idempotency-key");
  });

  test("a launch leaves no signal handlers behind", async () => {
    routes({ "POST /api/browsers": () => reply(201, running) });
    const before = process.listenerCount("SIGINT");
    await run(["create"]);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("places, values left empty, and names in paths", () => {
  test("placeBody: country, city of it, no country", () => {
    expect(placeBody({})).toEqual({});
    expect(placeBody({ country: "DE", city: " Berlin " })).toEqual({ country: "de", city: "Berlin" });
    expect(placeBody({ country: false })).toEqual({ country: null });
    expect(() => placeBody({ city: "Berlin" })).toThrow(/needs its --country/);
    expect(() => placeBody({ country: "" })).toThrow(/2-letter/);
  });

  test("create sends the city, no country, and the viewport switches", async () => {
    routes({ "POST /api/browsers": () => reply(201, { ...running, country: "de", city: "Berlin", proxyBytes: 2 * 1024 * 1024, proxyCost: 0.0061 }) });
    await run(["create", "--country", "de", "--city", "Berlin", "--no-fixed-viewport", "--allow-resizing"]);
    await run(["create", "--profile", "shop", "--no-country"]);
    expect(calls().map((c) => c.body)).toEqual([{ country: "de", city: "Berlin", fixedViewport: false, allowResizing: true }, { country: null, profile: "shop" }]);
    expect(err()).toContain("Country: de, Berlin");
    expect(err()).toContain("Proxy traffic: 2.0 MB, $0.0061");
  });

  test("an unset shell variable is refused, not launched without the proxy or profile", () => {
    for (const o of [{ country: "" }, { proxy: "" }, { profile: "" }]) expect(() => browserCreateBody(o)).toThrow();
  });

  test("proxy change to a city; a city alone is refused", () => {
    expect(proxyChangeBody({ country: "de", city: "Berlin" })).toEqual({ country: "de", city: "Berlin" });
    expect(() => proxyChangeBody({ city: "Berlin" })).toThrow(/needs its --country/);
  });

  test("cities lists the names", async () => {
    routes({ "GET /api/browsers/cities?country=de": () => reply(200, { country: "de", cities: ["Berlin", "Munich"], citiesAvailable: true }) });
    await run(["cities", "DE"]);
    expect(out()).toBe("Berlin\nMunich");
  });

  test("profile create and update carry the place", async () => {
    const shop = { id: "bprof_abc", name: "shop", projectId: "p1", region: "us-east-1", createdAt: new Date().toISOString(), lastUsedAt: null, inUseBy: null, country: "de", city: "Berlin" };
    routes({ "POST /api/browser-profiles": () => reply(201, shop), "PATCH /api/browser-profiles/shop": () => reply(200, shop) });
    await run(["profile", "create", "shop", "--country", "de", "--city", "Berlin"]);
    await run(["profile", "update", "shop", "--country", "de", "--city", "Berlin"]);
    await run(["profile", "update", "shop", "--no-country"]);
    expect(calls().map((c) => c.body)).toEqual([{ name: "shop", country: "de", city: "Berlin" }, { country: "de", city: "Berlin" }, { country: null }]);
    await expect(run(["profile", "update", "shop"])).rejects.toThrow(/--country/);
  });

  test("a browser id or file name that would name another route never reaches the API", async () => {
    for (const args of [["stop", ""], ["get", ".."], ["cdp", "a/b"], ["download", "sbx1", "../x"], ["profile", "get", ""]]) {
      await expect(run(args)).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a profile name with a slash is looked up, then used by id", async () => {
    const pr = { id: "bprof_abc", name: "a/b", projectId: "p1", region: "us-east-1", createdAt: new Date().toISOString(), lastUsedAt: null, inUseBy: null };
    routes({
      "GET /api/browser-profiles?query=a%2Fb": () => reply(200, { profiles: [{ ...pr, id: "bprof_x", name: "a/bc" }, pr], nextCursor: null }),
      "DELETE /api/browser-profiles/bprof_abc": () => reply(200, { ok: true }),
    });
    await run(["profile", "delete", "a/b", "-y"]);
    expect(calls()[1].key).toBe("DELETE /api/browser-profiles/bprof_abc");
  });

  test("an --idempotency-key whose browser is stopped says so", async () => {
    routes({ "POST /api/browsers": () => reply(200, { ...running, status: "stopped", cdpUrl: null, liveUrl: null, desktopUrl: null }) });
    await run(["create", "--idempotency-key", "k1"]);
    expect(err()).toContain("use a new key");
    expect(err()).not.toContain("✓");
  });

  test("upload prints only the path into $(...); --json prints the object", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lzb-")), "a.txt");
    fs.writeFileSync(file, "x");
    routes({ "POST /api/browsers/sbx1/files": () => reply(201, { path: "/root/Uploads/a.txt", name: "a.txt", size: 1 }) });
    setJSONMode(true);
    process.argv = ["node", "lizard", "browser", "upload"];
    await run(["upload", "sbx1", file]);
    expect(stdout.join("")).toBe("/root/Uploads/a.txt");
    process.argv.push("--json");
    stdout = [];
    await run(["upload", "sbx1", file]);
    expect(JSON.parse(out())).toMatchObject({ id: "sbx1", path: "/root/Uploads/a.txt" });
    await expect(run(["upload", "sbx1", "/no/such"])).rejects.toThrow("No file /no/such");
  });
});

describe("names released in 4.0.152 keep working", () => {
  test("launch, show and profiles list are the names in the help; create, get and profiles are aliases", async () => {
    routes({
      "POST /api/browsers": () => reply(200, running),
      "GET /api/browsers/sbx1": () => reply(200, running),
      "GET /api/browser-profiles": () => reply(200, { profiles: [], nextCursor: null }),
      "POST /api/browser-profiles": () => reply(200, { id: "bprof_1", name: "shop" }),
    });
    for (const args of [["launch"], ["create"], ["show", "sbx1"], ["get", "sbx1"], ["profiles"], ["profile"], ["profiles", "list"], ["profiles", "create", "shop"]]) await run(args);
    expect(calls().map((c) => c.key)).toEqual([
      "POST /api/browsers", "POST /api/browsers", "GET /api/browsers/sbx1", "GET /api/browsers/sbx1",
      "GET /api/browser-profiles", "GET /api/browser-profiles", "GET /api/browser-profiles", "POST /api/browser-profiles",
    ]);
  });

  test.each(["small", "medium", "large", "big"])("launch sends --size %s; other sizes are refused", async (size) => {
    routes({ "POST /api/browsers": () => reply(200, running) });
    await run(["launch", "--size", size]);
    expect(calls()[0].body).toEqual({ size });
    await expect(run(["launch", "--size", "nano"])).rejects.toThrow("small, medium, large, big");
  });

  test("stop takes several ids; a bad one stops none", async () => {
    routes({
      "DELETE /api/browsers/b1": () => reply(200, { id: "b1", status: "stopped" }),
      "DELETE /api/browsers/b2": () => reply(200, { id: "b2", status: "stopped" }),
    });
    await expect(run(["stop", "b1", "a/b"])).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    setJSONMode(true);
    await run(["stop", "b1", "b2"]);
    expect(JSON.parse(out())).toEqual([{ id: "b1", status: "stopped" }, { id: "b2", status: "stopped" }]);
  });

  test("list stays in the linked project", async () => {
    vi.mocked(getProjectLink).mockReturnValueOnce({ projectId: "p9" } as ReturnType<typeof getProjectLink>);
    routes({ "GET /api/browsers?projectId=p9": () => reply(200, { browsers: [], nextCursor: null }) });
    await run(["list"]);
    expect(calls()).toHaveLength(1);
  });

  test("the help does not offer cities", () => {
    const program = new Command();
    registerBrowser(program);
    const help = (c: Command): string => {
      let text = "";
      c.configureOutput({ writeOut: (t) => { text += t; } });
      c.outputHelp();
      return text + c.commands.filter((x) => x.name() !== "cities").map(help).join("");
    };
    const visible = help(program.commands[0]);
    expect(visible).toContain("--country <code>");
    expect(visible).not.toMatch(/--city|cities|Berlin/);
  });
});
