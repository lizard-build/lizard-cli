import { AGENTS_HELP, AGENTS_OPTION, parseAgents } from "../lib/agent-choice.js";
import * as fs from "node:fs";
import * as path from "node:path";
import chalk from "chalk";
import * as p from "@clack/prompts";
import { Command, Option } from "commander";
import ora from "../lib/spinner.js";
import { openURL } from "../lib/auth.js";
import { api, APIError, getRawBytes, withQuery } from "../lib/api.js";
import { getProjectLink, resolveProjectId } from "../lib/config.js";
import { success, info, warn, fail, isJSONMode, isTTY, printJSON, table, statusColor, timeAgo } from "../lib/format.js";

// Lizard Browsers: a cloud browser in a sandbox, driven over CDP (automation libraries connect to
// cdpUrl) and watched or used by hand through liveUrl. Profiles keep logins, cookies and the
// fingerprint between launches (one 1 GB volume each). Server: /api/browsers, /api/browser-profiles.
//
// cdpUrl, liveUrl and desktopUrl carry an access token: they are printed only by the commands that
// exist to hand them over (launch, show, cdp, open), never by list.
//
// Residential proxies go by country for now: --city and `cities` still work but stay out of the help.

export const BROWSER_SIZES = ["small", "medium", "large", "big"] as const;
const MAX_TIMEOUT_MINUTES = 10_080; // 7 days, the server's limit
/** The server's limits on labels (metadata) and uploads. */
const LABEL_MAX_KEYS = 10;
const LABEL_KEY_MAX = 64;
const LABEL_VALUE_MAX = 256;
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

export interface Browser {
  id: string;
  status: string;
  region: string;
  size: string;
  country: string | null;
  /** The city of a Lizard proxy, when one was picked. Missing from older servers. */
  city?: string | null;
  proxy: string | null;
  profileId: string | null;
  profileName: string | null;
  solveCaptchas: boolean;
  viewport: { width: number; height: number };
  fixedViewport?: boolean;
  allowResizing?: boolean;
  cdpUrl: string | null;
  liveUrl: string | null;
  /** The whole desktop (VNC) while it runs; carries a token like the other two. */
  desktopUrl?: string | null;
  createdAt: string;
  stoppedAt: string | null;
  expiresAt: string | null;
  pricePerHour: number | null;
  /** Labels given at create (`--label k=v`). */
  metadata?: Record<string, string>;
  /** Seconds from start to stop (or now), and what that cost so far in USD. */
  durationSeconds?: number;
  browserCost?: number;
  /** Through a Lizard proxy, both ways, and what that cost in USD (not in browserCost). */
  proxyBytes?: number;
  proxyCost?: number;
  error?: string;
}

export interface BrowserProxy {
  mode: "lizard" | "custom" | "direct";
  country: string | null;
  proxy: string | null;
  exitIp: string | null;
}

export interface BrowserDownload {
  name: string;
  size: number;
  modifiedAt: string;
}

export interface BrowserLimits {
  running: number;
  runningLimit: number | null;
  unit: string | null;
  vcpuLimit: number | null;
}

export interface BrowserProfile {
  id: string;
  name: string;
  projectId: string;
  region: string;
  createdAt: string;
  lastUsedAt: string | null;
  inUseBy: string | null;
  /** Where its browsers go out from when `launch` names no place. Missing from older servers. */
  country?: string | null;
  city?: string | null;
}

interface Countries {
  countries: { code: string; name: string }[];
  proxyPricePerGb: number | null;
  proxiesAvailable: boolean;
  citiesAvailable?: boolean;
}

interface Cities {
  country: string;
  cities: string[];
  citiesAvailable?: boolean;
}

/**
 * The server answers a bare 404 {"error":"Not found"} while Browsers are off for the account.
 * Say that instead of "not found"; a 404 that names what is missing (a browser, a profile) stays.
 */
export async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof APIError && e.status === 404 && !e.code && /^not found$/i.test(e.message.trim())) {
      throw new APIError(404, "Lizard Browsers are not available on this account yet.", "BROWSERS_NOT_AVAILABLE", e.body);
    }
    throw e;
  }
}

/** --timeout: minutes ("90"), or 30m, 2h, 1d; 0 or "off" = no limit. Up to 7 days. Returns minutes. */
export function parseBrowserTimeout(value: string): number {
  const v = value.trim().toLowerCase();
  if (v === "0" || v === "off" || v === "none") return 0;
  const m = /^(\d+)(m|min|h|d)?$/.exec(v);
  const minutes = m ? Number(m[1]) * ({ m: 1, min: 1, h: 60, d: 1440 }[(m[2] ?? "m") as "m"]) : NaN;
  if (!Number.isSafeInteger(minutes) || minutes > MAX_TIMEOUT_MINUTES) {
    throw new Error("--timeout takes minutes or a duration like 30m, 2h, 1d (at most 7d); 0 = no limit");
  }
  return minutes;
}

/** --viewport 1920x1080. */
export function parseViewport(value: string): { width: number; height: number } {
  const m = /^(\d+)\s*[xX*]\s*(\d+)$/.exec(value.trim());
  const width = m ? Number(m[1]) : NaN;
  const height = m ? Number(m[2]) : NaN;
  if (!(width >= 640 && width <= 3840 && height >= 480 && height <= 2160)) {
    throw new Error("--viewport takes WIDTHxHEIGHT, 640x480 to 3840x2160 (e.g. 1920x1080)");
  }
  return { width, height };
}

export interface PlaceFlags {
  /** false = --no-country. */
  country?: string | false;
  city?: string;
}

/** --country, --no-country and --city as the API takes them: {} when none was given. */
export function placeBody(opts: PlaceFlags): { country?: string | null; city?: string } {
  const city = opts.city?.trim();
  if (opts.city !== undefined && !city) throw new Error("--city takes a city name (`lizard browser cities <country>`)");
  if (city && !opts.country) throw new Error("--city needs its --country too, e.g. --country de --city Berlin");
  if (opts.country === undefined) return {};
  if (opts.country === false) return { country: null };
  if (!/^[a-z]{2}$/i.test(opts.country)) throw new Error("--country takes a 2-letter country code, e.g. us, de, gb (`lizard browser countries`)");
  return { country: opts.country.toLowerCase(), ...(city ? { city } : {}) };
}

export interface CreateOptions extends PlaceFlags {
  proxy?: string;
  profile?: string;
  size?: string;
  timeout?: number;
  /** false = --no-captcha. */
  captcha?: boolean;
  viewport?: { width: number; height: number };
  /** false = --no-fixed-viewport. */
  fixedViewport?: boolean;
  allowResizing?: boolean;
  label?: string[];
  /** The project's environment to start with; left out = its default, `none` = nothing. */
  environment?: string;
  /** Agents that get their logins; left out = every connected one, [] = none. */
  agents?: string[];
}

const LABEL_KEY_RE = /^[^=\u0000-\u001f\u007f]+$/;

function checkLabelKey(key: string, flag: string): void {
  if (!key.length || key.length > LABEL_KEY_MAX || !LABEL_KEY_RE.test(key)) {
    throw new Error(`${flag}: the key is 1-${LABEL_KEY_MAX} characters, no = or control characters`);
  }
}

/** --label k=v (repeatable) on create: the browser's metadata. At most 10 keys; key <= 64, value <= 256. */
export function parseLabels(labels: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of labels ?? []) {
    const eq = l.indexOf("=");
    if (eq < 0) throw new Error(`--label takes key=value (got ${JSON.stringify(l)})`);
    const key = l.slice(0, eq);
    const value = l.slice(eq + 1);
    checkLabelKey(key, "--label");
    if (value.length > LABEL_VALUE_MAX) throw new Error(`--label: values are at most ${LABEL_VALUE_MAX} characters`);
    out[key] = value;
  }
  if (Object.keys(out).length > LABEL_MAX_KEYS) throw new Error(`--label: at most ${LABEL_MAX_KEYS} labels`);
  return out;
}

/** --label key or key=value (repeatable, all must match) on list: the `metadata` query filters. */
export function parseLabelFilters(labels: string[] | undefined): string[] {
  const list = labels ?? [];
  if (list.length > LABEL_MAX_KEYS) throw new Error(`--label: at most ${LABEL_MAX_KEYS} filters`);
  for (const l of list) {
    const eq = l.indexOf("=");
    checkLabelKey(eq < 0 ? l : l.slice(0, eq), "--label");
    if (eq >= 0 && l.length - eq - 1 > LABEL_VALUE_MAX) throw new Error(`--label: values are at most ${LABEL_VALUE_MAX} characters`);
  }
  return list;
}

export const BROWSER_LIST_STATUSES = ["running", "stopped", "all"] as const;

export interface ListQuery {
  projectId?: string;
  status?: string;
  labels?: string[];
  limit?: number;
  cursor?: string | null;
}

/** GET /api/browsers with its filters; `metadata` repeats, one per --label. */
export function browserListPath(q: ListQuery): string {
  const search = new URLSearchParams();
  if (q.projectId) search.set("projectId", q.projectId);
  if (q.status) search.set("status", q.status);
  for (const l of q.labels ?? []) search.append("metadata", l);
  if (q.limit !== undefined) search.set("limit", String(q.limit));
  if (q.cursor) search.set("cursor", q.cursor);
  const qs = search.toString();
  return qs ? `/api/browsers?${qs}` : "/api/browsers";
}

/** --limit: a page of 1-100. */
export function parsePageLimit(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("--limit takes a number from 1 to 100");
  return n;
}

/** One page of a list: the server answers {browsers, nextCursor}; older ones {browsers} or a bare array. */
export function listPage<T>(res: unknown, key: "browsers" | "profiles"): { items: T[]; nextCursor: string | null } {
  if (Array.isArray(res)) return { items: res as T[], nextCursor: null };
  const r = (res ?? {}) as Record<string, unknown>;
  const items = Array.isArray(r[key]) ? (r[key] as T[]) : [];
  return { items, nextCursor: typeof r.nextCursor === "string" && r.nextCursor ? r.nextCursor : null };
}

/** Every page, following nextCursor (stops if a cursor repeats, so a confused server cannot loop us). */
export async function allPages<T>(fetchPage: (cursor: string | null) => Promise<{ items: T[]; nextCursor: string | null }>): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const page = await fetchPage(cursor);
    out.push(...page.items);
    if (!page.nextCursor || seen.has(page.nextCursor)) return out;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export interface ProxyFlags {
  rotate?: boolean;
  country?: string;
  city?: string;
  direct?: boolean;
  /** Your own proxy. */
  url?: string;
}

/** PATCH /api/browsers/:id/proxy body from `browser proxy` flags; null = no change asked (show it). */
export function proxyChangeBody(opts: ProxyFlags): Record<string, unknown> | null {
  const asked = [opts.rotate, opts.country, opts.direct, opts.url].filter((v) => v !== undefined && v !== false);
  if (!asked.length && opts.city === undefined) return null;
  if (asked.length > 1) throw new Error("Give one of --rotate, --country, --direct or --url");
  const place = placeBody(opts);
  if (opts.country !== undefined) return place;
  if (opts.rotate) return { rotate: true };
  if (opts.direct) return { mode: "direct" };
  if (!/^(https?|socks5h?):\/\//i.test(opts.url!)) throw new Error("--url takes an http://, https:// or socks5:// URL, e.g. http://user:pass@host:port");
  return { proxy: opts.url };
}

/** Where `browser download` writes: -o as given (a directory gets the name), else the name in the current folder. */
export function downloadTarget(name: string, output?: string): string {
  const base = path.basename(name.replace(/\\/g, "/")) || "download";
  if (!output) return base;
  try {
    if (fs.statSync(output).isDirectory()) return path.join(output, base);
  } catch {}
  return output;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

function formatCost(usd: number | undefined): string {
  return typeof usd === "number" ? `$${usd.toFixed(4)}` : "-";
}

/** Its time and its proxy traffic. */
function totalCost(b: Browser): number | undefined {
  return typeof b.browserCost === "number" ? b.browserCost + (b.proxyCost ?? 0) : undefined;
}

function labelsText(m: Record<string, string> | undefined): string {
  const e = Object.entries(m ?? {});
  return e.length ? e.map(([k, v]) => (v === "" ? k : `${k}=${v}`)).join(", ") : "-";
}

const collect = (value: string, prev: string[] = []) => [...prev, value];

/** The POST /api/browsers body for `browser launch`: only what was asked for, so the server's defaults apply. */
export function browserCreateBody(opts: CreateOptions, projectId?: string): Record<string, unknown> {
  if (opts.country && opts.proxy) throw new Error("Use --country (a Lizard residential proxy) or --proxy (your own), not both");
  const place = placeBody(opts);
  // An empty value is a shell variable that was not set: launching without the proxy or the profile
  // would go out from the wrong address, or lose the logins, without a word.
  if (opts.profile !== undefined && !opts.profile.trim()) throw new Error("--profile takes a profile's name or id, or `new`");
  if (opts.proxy !== undefined && !/^(https?|socks5h?):\/\//i.test(opts.proxy)) throw new Error("--proxy takes an http://, https:// or socks5:// URL, e.g. http://user:pass@host:port");
  if (opts.environment !== undefined && !opts.environment.trim()) throw new Error("--environment takes an environment's name, `default` or `none`");
  return {
    ...(projectId ? { projectId } : {}),
    ...(opts.environment ? { environment: opts.environment.trim() } : {}),
    ...(opts.agents ? { agents: opts.agents } : {}),
    ...place,
    ...(opts.proxy ? { proxy: opts.proxy } : {}),
    ...(opts.profile ? { profile: opts.profile } : {}),
    ...(opts.size ? { size: opts.size } : {}),
    ...(opts.timeout !== undefined ? { timeoutMinutes: opts.timeout } : {}),
    ...(opts.captcha === false ? { solveCaptchas: false } : {}),
    ...(opts.viewport ? { viewport: opts.viewport } : {}),
    ...(opts.fixedViewport === false ? { fixedViewport: false } : {}),
    ...(opts.allowResizing ? { allowResizing: true } : {}),
    ...(opts.label?.length ? { metadata: parseLabels(opts.label) } : {}),
  };
}

/** A browser as `list` shows it: no URL, since all three carry an access token. */
export function withoutUrls(b: Browser): Omit<Browser, "cdpUrl" | "liveUrl" | "desktopUrl"> {
  const { cdpUrl: _cdp, liveUrl: _live, desktopUrl: _desk, ...rest } = b;
  return rest;
}

/** --project, else the linked project, else nothing: the server then uses the account's default project. */
async function projectFor(flag?: string): Promise<string | undefined> {
  if (flag) return resolveProjectId(flag);
  return getProjectLink()?.projectId ?? undefined;
}

function profileLabel(b: Pick<Browser, "profileId" | "profileName">): string {
  if (!b.profileId) return "-";
  return b.profileName ? `${b.profileName} (${b.profileId})` : b.profileId;
}

/** "de" or "de, Berlin"; "-" for none. */
function placeText(x: { country?: string | null; city?: string | null }): string {
  return x.country ? `${x.country}${x.city ? `, ${x.city}` : ""}` : "-";
}

function lifetime(expiresAt: string | null): string {
  if (!expiresAt) return "no limit, runs until you stop it";
  const at = new Date(expiresAt);
  if (Number.isNaN(at.getTime())) return "no limit, runs until you stop it";
  const minutes = Math.max(0, Math.round((at.getTime() - Date.now()) / 60_000));
  const left = minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 6) / 10} h`;
  return `${left}, then it is stopped (at ${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`;
}

/** The details of one browser, on stderr; the two URLs on stdout. */
function printBrowser(b: Browser) {
  info(chalk.dim(`  Status: ${b.status}  Region: ${b.region}  Size: ${b.size}${b.pricePerHour != null ? ` ($${b.pricePerHour}/h)` : ""}`));
  info(chalk.dim(`  Profile: ${b.profileId ? profileLabel(b) : "none (nothing is kept after it stops)"}`));
  info(chalk.dim(`  Proxy: ${b.proxy ?? "none"}${b.country ? `  Country: ${placeText(b)}` : ""}`));
  info(chalk.dim(`  Captchas: ${b.solveCaptchas ? "solved automatically" : "not solved"}  Viewport: ${b.viewport.width}x${b.viewport.height}`));
  if (b.metadata && Object.keys(b.metadata).length) info(chalk.dim(`  Labels: ${labelsText(b.metadata)}`));
  if (b.status === "running" || b.status === "starting") info(chalk.dim(`  Lifetime: ${lifetime(b.expiresAt)}`));
  if (typeof b.durationSeconds === "number") {
    info(chalk.dim(`  ${b.stoppedAt ? "Ran" : "Running for"}: ${formatDuration(b.durationSeconds)}, ${formatCost(b.browserCost)}${b.stoppedAt ? "" : " so far"}`));
  }
  if (b.proxyBytes) info(chalk.dim(`  Proxy traffic: ${formatBytes(b.proxyBytes)}, ${formatCost(b.proxyCost)}`));
  if (b.error) info(chalk.yellow(`  Error: ${b.error}`));
  if (b.cdpUrl) console.log(`CDP:  ${b.cdpUrl}`);
  if (b.liveUrl) console.log(`Live: ${b.liveUrl}`);
  // The desktop goes where the live view does: only next to it.
  if (b.liveUrl && b.desktopUrl) console.log(`Desktop: ${b.desktopUrl}`);
  if (b.cdpUrl || b.liveUrl) info(chalk.yellow("These links control the browser; treat them like a password."));
}

function printProxy(id: string, p: BrowserProxy) {
  const how = p.mode === "lizard" ? `Lizard residential proxy${p.country ? ` in ${placeText(p)}` : ""}`
    : p.mode === "custom" ? "your own proxy" : "no proxy";
  info(chalk.bold(id));
  console.log(`Mode:    ${p.mode} (${how})`);
  if (p.proxy) console.log(`Proxy:   ${p.proxy}`);
  console.log(`Exit IP: ${p.exitIp ?? "unknown (the browser is not running, or its proxy does not answer)"}`);
}

function printBrowserList(browsers: Browser[], nextCursor: string | null = null) {
  if (isJSONMode()) return printJSON({ browsers: browsers.map(withoutUrls), nextCursor });
  if (!browsers.length) return console.log("No browsers. Start one: lizard browser launch");
  table(
    ["ID", "Status", "Profile", "Proxy", "Country", "Size", "Labels", "Cost", "Created"],
    browsers.map((b) => [b.id, statusColor(b.status), b.profileName ?? b.profileId ?? "-", b.proxy ?? "-", placeText(b), b.size,
      labelsText(b.metadata), formatCost(totalCost(b)), timeAgo(b.createdAt)]),
  );
  if (nextCursor) info(chalk.dim(`More: --all for every page, or --cursor ${nextCursor}`));
}

function printProfileList(profiles: BrowserProfile[], nextCursor: string | null = null) {
  if (isJSONMode()) return printJSON({ profiles, nextCursor });
  if (!profiles.length) return console.log("No profiles. Use `lizard browser profile create` or `lizard browser launch --profile new`.");
  table(
    ["ID", "Name", "Region", "Country", "In use by", "Last used", "Created"],
    profiles.map((p) => [p.id, p.name, p.region, placeText(p), p.inUseBy ?? "-", p.lastUsedAt ? timeAgo(p.lastUsedAt) : "never", timeAgo(p.createdAt)]),
  );
  if (nextCursor) info(chalk.dim(`More: --all for every page, or --cursor ${nextCursor}`));
}

/** /api/browsers/<id>...; an empty or odd id never reaches the API (it would name another route). */
function browserPath(id: string, rest = ""): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`${JSON.stringify(id)} is not a browser ID (\`lizard browser list\` shows them)`);
  return `/api/browsers/${id}${rest}`;
}

async function profilePath(ref: string, projectId?: string): Promise<string> {
  if (!ref.trim()) throw new Error("Give a profile's name or id (`lizard browser profiles` lists them)");
  if (ref.includes("/") || ref === "." || ref === "..") {
    // Such a name does not survive in a URL's path: look its id up.
    const all = await allPages(async (cursor) => listPage<BrowserProfile>(
      await call(() => api.get<unknown>(withQuery("/api/browser-profiles", { projectId, query: ref, cursor }))), "profiles"));
    const named = all.filter((x) => x.name.toLowerCase() === ref.toLowerCase());
    if (!named.length) throw new APIError(404, "Profile not found", "PROFILE_NOT_FOUND");
    if (named.length > 1) throw new Error(`Several projects have a profile named ${ref}; pass --project or the profile's id`);
    ref = named[0].id;
  }
  return withQuery(`/api/browser-profiles/${encodeURIComponent(ref)}`, { projectId });
}

/** JSON was asked for: `--json`, not only a stdout that is a pipe (which is what $(...) is). */
const jsonAsked = () => isJSONMode() && process.argv.includes("--json");

/**
 * POST /api/browsers. The server finishes a launch whatever happens to this process, so Ctrl-C (or
 * SIGTERM) does not just leave: that browser would run, and cost, with nobody knowing its id. It
 * waits for the browser and stops it; a second Ctrl-C leaves at once. With an --idempotency-key
 * nothing is stopped: the key may name a browser made before, and it is how to get this one.
 */
async function launch(body: Record<string, unknown>, key?: string): Promise<Browser> {
  const spinner = isJSONMode() ? null : ora("Starting browser...").start();
  const leave = (msg: string): never => { spinner?.stop(); return fail(msg, 5, "CANCELLED"); };
  let cancelled = false;
  const onSignal = () => {
    if (key !== undefined) leave("Cancelled, but the launch goes on: run it again with the same --idempotency-key to get the browser");
    if (cancelled) leave("Cancelled before the browser was stopped; find it with `lizard browser list --status running`");
    cancelled = true;
    if (spinner) spinner.text = "Cancelling: stopping the browser as soon as it is up (Ctrl-C again to leave it)...";
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const b = await call(() => api.post<Browser>("/api/browsers", body, key !== undefined ? { "Idempotency-Key": key } : undefined))
      .catch((e) => { if (cancelled) leave(`Cancelled; the launch had failed: ${e.message}`); throw e; });
    if (!cancelled) return b;
    try {
      await api.delete(browserPath(b.id));
      // A profile made for this launch holds nothing yet.
      if (body.profile === "new" && b.profileId) await api.delete(await profilePath(b.profileId));
    } catch (e: any) {
      leave(`Cancelled, but browser ${b.id} was not stopped (${e.message}); run \`lizard browser stop ${b.id}\``);
    }
    return leave(`Cancelled; browser ${b.id} was stopped`);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    spinner?.stop();
  }
}

export function registerBrowser(program: Command) {
  const br = program
    .command("browser")
    .alias("browsers")
    .description("Lizard Browsers: Chrome in the cloud for Playwright, Puppeteer or any CDP client")
    .addHelpText("after", `
  lizard browser launch --country us --profile new     # residential IP in the US, a new saved profile
  lizard browser cdp <id>                              # the CDP URL: connect your automation library to it
  lizard browser open <id>                             # watch and use it live in your web browser
  lizard browser proxy <id> --rotate                   # a new residential IP, same country
  lizard browser downloads <id>                        # files it downloaded; \`browser download <id> <name>\`
  lizard browser upload <id> ./invoice.pdf             # a file for a file input; prints its path in the browser
  lizard browser stop <id>                             # stop it; its profile is saved first

Not enabled for every account yet.`);

  const project = (c: Command) => c.option("-p, --project <id>", "Project (name, slug, or ID). Defaults to the linked project, else your default project.");

  // Out of the help while proxies go by country only.
  const cityOption = (text: string) => new Option("--city <name>", text).hideHelp();

  project(br.command("launch")
    .aliases(["create", "start"])
    .description("Start a browser and print its CDP URL and live URL (takes 2 to 15 seconds)")
    .option("--country <code>", "Go out through a Lizard residential proxy in this country (2 letters: us, de, gb...; `lizard browser countries`)")
    .option("--no-country", "No Lizard proxy, even when the profile has a country")
    .addOption(cityOption("A city of that country (`lizard browser cities <country>`)"))
    .option("--proxy <url>", "Go out through your own proxy: http://user:pass@host:port, https://... or socks5://...")
    .option("--profile <ref>", "Keep logins and cookies: `new` makes a profile with a random name, or give a profile's name or id")
    .addOption(new Option("-s, --size <size>", "small (2 vCPU, 4 GB), medium (4 vCPU, 8 GB, default), large (8 vCPU, 16 GB) or big (16 vCPU, 32 GB, paid plans)").choices([...BROWSER_SIZES]))
    .option("--timeout <duration>", "Stop it after this long: minutes or 30m, 2h, 1d (at most 7d); 0 = no limit (default 60m)", parseBrowserTimeout)
    .option("--no-captcha", "Do not solve CAPTCHAs automatically")
    .option("--viewport <WxH>", "Window size, e.g. 1920x1080 (default)", parseViewport)
    .option("--no-fixed-viewport", "Let your code emulate another viewport size (by default pages always render at --viewport)")
    .option("--allow-resizing", "Let your code resize the browser window (sites can notice a resized window)")
    .option("-e, --environment <name>", "Start with this environment of the project (`lizard sandbox environments`): its variables, agent instructions and GitHub access. Default: the project's default one; `none` = none of them")
    .option(AGENTS_OPTION, AGENTS_HELP, parseAgents)
    .option("--label <key=value>", "A label to find it by later (`browser list --label`); repeatable, up to 10", collect)
    .option("--idempotency-key <key>", "Retry-safe launch: the same key within 24 h answers the browser the first launch made, never a second one"))
    .addHelpText("after", `
  lizard browser launch
  lizard browser launch --country de --profile new --json
  lizard browser launch --profile shop-login --timeout 0
  lizard browser launch --proxy socks5://user:pass@host:1080 --size large
  lizard browser launch -e staging --agents claude
  lizard browser launch --label job=crawl-42 --label team=growth --idempotency-key crawl-42

Ctrl-C while it starts stops the browser again.`)
    .action(async (opts) => {
      const projectId = await projectFor(opts.project);
      const body = browserCreateBody(opts, projectId);
      const key: string | undefined = opts.idempotencyKey;
      if (key !== undefined && (!key.trim() || key.length > 128)) throw new Error("--idempotency-key is 1-128 characters");
      const b = await launch(body, key);
      const gone = b.status !== "running" && b.status !== "starting";
      if (gone) warn(`This --idempotency-key made browser ${b.id} before, and it is ${b.status}; use a new key for a new browser`);
      if (isJSONMode()) return printJSON(b);
      if (gone) return printBrowser(b);
      success(`Browser ${chalk.bold(b.id)} ${b.status}`);
      printBrowser(b);
      info("");
      info(chalk.dim(`  lizard browser stop ${b.id}   stop it${b.profileId ? " (the profile is saved first)" : ""}`));
    });

  project(br.command("list")
    .alias("ls")
    .description("List browsers, running first, then newest: the linked project's, or all you can reach when none is linked. No URLs: use show, cdp or open")
    .addOption(new Option("--status <status>", "running, stopped or all (default all)").choices([...BROWSER_LIST_STATUSES]))
    .option("--label <key[=value]>", "Only browsers with this label (key) or label value (key=value); repeatable, all must match", collect)
    .option("--limit <n>", "Browsers per page, 1-100 (default 50)", parsePageLimit)
    .option("--cursor <cursor>", "The page after this one (the nextCursor of a previous page)")
    .option("--all", "Every page, not only the first"))
    .addHelpText("after", `
  lizard browser list --status running
  lizard browser list --label job=crawl-42 --all --json`)
    .action(async (opts) => {
      const projectId = await projectFor(opts.project);
      const labels = parseLabelFilters(opts.label);
      const page = async (cursor: string | null) => listPage<Browser>(
        await call(() => api.get<unknown>(browserListPath({ projectId, status: opts.status, labels, limit: opts.limit, cursor }))), "browsers");
      if (opts.all) return printBrowserList(await allPages(page));
      const first = await page(opts.cursor ?? null);
      printBrowserList(first.items, first.nextCursor);
    });

  br.command("show")
    .alias("get")
    .argument("<id>", "Browser ID")
    .description("Show a browser, with its CDP URL, live URL and desktop URL while it runs, and its cost so far")
    .action(async (id: string) => {
      const b = await call(() => api.get<Browser>(browserPath(id)));
      if (isJSONMode()) return printJSON(b);
      info(chalk.bold(b.id));
      printBrowser(b);
    });

  br.command("stop")
    .aliases(["delete", "rm"])
    .argument("<ids...>", "Browser IDs")
    .description("Stop browsers (a browser's profile is saved first; can take ~10 s)")
    .action(async (ids: string[]) => {
      const paths = ids.map((id) => browserPath(id));
      const stopped: { id: string; status: string }[] = [];
      for (const [i, id] of ids.entries()) {
        const spinner = isJSONMode() ? null : ora(`Stopping browser ${id}...`).start();
        try {
          stopped.push(await call(() => api.delete<{ id: string; status: string }>(paths[i])));
        } finally {
          spinner?.stop();
        }
        if (!isJSONMode()) success(`Browser ${chalk.bold(id)} stopped`);
      }
      if (isJSONMode()) printJSON(ids.length === 1 ? stopped[0] : stopped);
    });

  br.command("cdp")
    .argument("<id>", "Browser ID")
    .description("Print only the browser's CDP URL, for scripts: $(lizard browser cdp <id>)")
    .action(async (id: string) => {
      const b = await call(() => api.get<Browser>(browserPath(id)));
      if (!b.cdpUrl) throw new Error(`Browser ${b.id} is ${b.status}; it has a CDP URL only while it runs`);
      if (jsonAsked()) return printJSON({ id: b.id, cdpUrl: b.cdpUrl });
      process.stdout.write(b.cdpUrl + "\n");
    });

  br.command("open")
    .argument("<id>", "Browser ID")
    .description("Open the browser's live view in your web browser (watch and use it); prints the URL where there is none (SSH, no display)")
    .action(async (id: string) => {
      const b = await call(() => api.get<Browser>(browserPath(id)));
      if (!b.liveUrl) throw new Error(`Browser ${b.id} is ${b.status}; it has a live view only while it runs`);
      if (isJSONMode()) return printJSON({ id: b.id, liveUrl: b.liveUrl, opened: false });
      if (await openURL(b.liveUrl)) success(`Opened the live view of ${chalk.bold(b.id)}`);
      else console.log(b.liveUrl);
      info(chalk.yellow("The live view link controls the browser; treat it like a password."));
    });

  br.command("countries")
    .description("Countries a Lizard residential proxy can go out from (--country), and its price")
    .action(async () => {
      const res = await call(() => api.get<Countries>("/api/browsers/countries"));
      if (isJSONMode()) return printJSON(res);
      table(["Code", "Country"], res.countries.map((c) => [c.code, c.name]));
      if (res.proxyPricePerGb != null) info(chalk.dim(`Residential proxy traffic: $${res.proxyPricePerGb} per GB, sent and received`));
      if (res.proxiesAvailable === false) warn("Lizard proxies are not available right now; start without --country or use --proxy");
    });

  br.command("cities", { hidden: true })
    .argument("<country>", "2-letter country code, e.g. de")
    .description("Cities of a country a Lizard residential proxy can go out from (--country with --city)")
    .action(async (cc: string) => {
      const { country } = placeBody({ country: cc });
      const res = await call(() => api.get<Cities>(withQuery("/api/browsers/cities", { country })));
      if (isJSONMode()) return printJSON(res);
      if (!res.cities.length) return console.log(`No cities to pick in ${res.country}; use --country ${res.country} alone.`);
      console.log(res.cities.join("\n"));
      if (res.citiesAvailable === false) warn("Cities cannot be used right now; start with only --country");
    });

  br.command("proxy")
    .argument("<id>", "Browser ID")
    .description("Show how the browser goes out (mode, proxy, exit IP), or change it while it runs")
    .option("--rotate", "A new Lizard residential IP in the same country")
    .option("--country <code>", "Go out through a Lizard residential proxy in this country instead")
    .addOption(cityOption("With --country: in this city of it (`lizard browser cities <country>`)"))
    .option("--direct", "Go out directly, no proxy")
    .option("--url <url>", "Go out through your own proxy: http://user:pass@host:port, https://... or socks5://...")
    .addHelpText("after", `
  lizard browser proxy <id>                    # mode, proxy (no password) and the exit IP the internet sees
  lizard browser proxy <id> --rotate
  lizard browser proxy <id> --country de
  lizard browser proxy <id> --url socks5://user:pass@host:1080
  lizard browser proxy <id> --direct

The browser's open connections are closed, so every page goes on from the new address.`)
    .action(async (id: string, opts: ProxyFlags) => {
      const change = proxyChangeBody(opts);
      const p = browserPath(id, "/proxy");
      const spinner = isJSONMode() ? null : ora(change ? "Changing the proxy..." : "Checking the exit IP...").start();
      let res: BrowserProxy;
      try {
        if (change) await call(() => api.patch<Browser>(p, change));
        if (spinner && change) spinner.text = "Checking the new exit IP...";
        res = await call(() => api.get<BrowserProxy>(p));
      } finally {
        spinner?.stop();
      }
      if (isJSONMode()) return printJSON({ id, ...res });
      if (change) success(`Proxy of ${chalk.bold(id)} changed`);
      printProxy(id, res);
    });

  br.command("downloads")
    .argument("<id>", "Browser ID")
    .description("List the files the browser downloaded (finished ones; while it runs)")
    .action(async (id: string) => {
      const res = await call(() => api.get<{ files: BrowserDownload[] }>(browserPath(id, "/downloads")));
      const files = res.files ?? [];
      if (isJSONMode()) return printJSON({ id, files });
      if (!files.length) return console.log("No downloads yet.");
      table(["Name", "Size", "Modified"], files.map((f) => [f.name, formatBytes(f.size), timeAgo(f.modifiedAt)]));
      info(chalk.dim(`  lizard browser download ${id} <name>   save one here`));
    });

  br.command("download")
    .argument("<id>", "Browser ID")
    .argument("<name>", "File name, as `browser downloads` lists it")
    .option("-o, --output <path>", "Where to save it: a file, a folder, or - for stdout (default: the name, in this folder)")
    .description("Save a file the browser downloaded")
    .action(async (id: string, name: string, opts: { output?: string }) => {
      if (!name || name.includes("/") || name === "." || name === "..") throw new Error("Give the file's name as `lizard browser downloads` lists it, not a path");
      const bytes = await call(() => getRawBytes(browserPath(id, `/downloads/${encodeURIComponent(name)}`)));
      if (opts.output === "-") {
        process.stdout.write(bytes);
        return;
      }
      const target = downloadTarget(name, opts.output);
      fs.writeFileSync(target, bytes);
      if (isJSONMode()) return printJSON({ id, name, path: target, size: bytes.length });
      success(`Saved ${chalk.bold(name)} to ${target} (${formatBytes(bytes.length)})`);
    });

  br.command("upload")
    .argument("<id>", "Browser ID")
    .argument("<file>", "Local file (up to 25 MB)")
    .option("--name <name>", "Name in the browser (default: the file's own name)")
    .description("Put a file into the browser's ~/Uploads, for a file input; prints only its path there")
    .addHelpText("after", `
  path=$(lizard browser upload <id> ./invoice.pdf)

The file is then on the browser's machine, not on yours. Give its path to a file input with
  Puppeteer:   await input.uploadFile(path)
  CDP:         DOM.setFileInputFiles {files: [path], objectId}
Playwright's setInputFiles() reads files from your machine and sends them itself: no upload needed.`)
    .action(async (id: string, file: string, opts: { name?: string }) => {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) throw new Error(`No file ${file}`);
      if (!stat.isFile()) throw new Error(`${file} is not a file`);
      if (stat.size > UPLOAD_MAX_BYTES) throw new Error(`${file} is ${formatBytes(stat.size)}; uploads are at most 25 MB`);
      const content = fs.readFileSync(file).toString("base64");
      const res = await call(() => api.post<{ path: string; name: string; size: number }>(
        browserPath(id, "/files"), { name: opts.name ?? path.basename(file), content }));
      if (jsonAsked()) return printJSON({ id, ...res });
      console.log(res.path);
      success(`Uploaded ${chalk.bold(res.name)} (${formatBytes(res.size)}) to browser ${id}`);
    });

  project(br.command("limits")
    .description("How many browsers run now, and the account limit they count toward (browsers are sandboxes)"))
    .action(async (opts) => {
      const projectId = await projectFor(opts.project);
      const res = await call(() => api.get<BrowserLimits>(withQuery("/api/browsers/limits", { projectId })));
      if (isJSONMode()) return printJSON(res);
      console.log(`Running browsers: ${res.running}`);
      if (res.unit === "vcpu" && res.vcpuLimit != null) console.log(`Account limit: ${res.vcpuLimit} vCPU of running sandboxes (browsers count toward it)`);
      else if (res.runningLimit != null) console.log(`Account limit: ${res.runningLimit} running sandboxes (browsers count toward it)`);
      else console.log("Account limit: none");
    });

  // ---- profiles ----------------------------------------------------------------------------------
  const listProfiles = async (opts: { project?: string; query?: string; limit?: number; cursor?: string; all?: boolean }) => {
    const projectId = await projectFor(opts.project);
    const page = async (cursor: string | null) => listPage<BrowserProfile>(await call(() => api.get<unknown>(
      withQuery("/api/browser-profiles", { projectId, query: opts.query, limit: opts.limit, cursor }))), "profiles");
    if (opts.all) return printProfileList(await allPages(page));
    const first = await page(opts.cursor ?? null);
    printProfileList(first.items, first.nextCursor);
  };
  const profileListOptions = (c: Command) => c
    .option("-q, --query <text>", "Only profiles whose name contains this")
    .option("--limit <n>", "Profiles per page, 1-100 (default 50)", parsePageLimit)
    .option("--cursor <cursor>", "The page after this one (the nextCursor of a previous page)")
    .option("--all", "Every page, not only the first");

  const pr = br.command("profile")
    .alias("profiles")
    .description("Browser profiles: saved logins, cookies and fingerprint, used by `browser launch --profile <name>`; alone, it lists them")
    .addHelpText("after", `
  lizard browser profile create shop-login
  lizard browser launch --profile shop-login
  lizard browser profile update shop-login --country de   # where its browsers go out from
  lizard browser profile rename shop-login shop
  lizard browser profile delete shop

Names are per project: a name is looked up in the linked project (or --project), else your default project.`);

  project(pr.command("create")
    .argument("[name]", "Profile name (default: a random one like calm-otter)")
    .option("--country <code>", "Its browsers go out through a Lizard residential proxy in this country, unless `launch` says otherwise")
    .addOption(cityOption("A city of that country (`lizard browser cities <country>`)"))
    .description("Create a profile"))
    .action(async (name: string | undefined, opts) => {
      const place = placeBody(opts);
      const projectId = await projectFor(opts.project);
      const p = await call(() => api.post<BrowserProfile>("/api/browser-profiles", { ...(name ? { name } : {}), ...place, ...(projectId ? { projectId } : {}) }));
      if (isJSONMode()) return printJSON(p);
      success(`Profile ${chalk.bold(p.name)} created (${p.id})`);
      info(chalk.dim(`  lizard browser launch --profile ${/^[\w.-]+$/.test(p.name) ? p.name : p.id}`));
    });

  project(profileListOptions(pr.command("list", { isDefault: true })
    .alias("ls")
    .description("List profiles, newest first: the linked project's, or all you can reach when none is linked")))
    .action(listProfiles);

  project(pr.command("show")
    .alias("get")
    .argument("<ref>", "Profile name or id")
    .description("Show a profile"))
    .action(async (ref: string, opts) => {
      const path = await profilePath(ref, await projectFor(opts.project));
      const p = await call(() => api.get<BrowserProfile>(path));
      if (isJSONMode()) return printJSON(p);
      printProfileList([p]);
    });

  project(pr.command("rename")
    .argument("<ref>", "Profile name or id")
    .argument("<newName>", "New name")
    .description("Rename a profile"))
    .action(async (ref: string, newName: string, opts) => {
      const path = await profilePath(ref, await projectFor(opts.project));
      const p = await call(() => api.patch<BrowserProfile>(path, { name: newName }));
      if (isJSONMode()) return printJSON(p);
      success(`Profile renamed to ${chalk.bold(p.name)} (${p.id})`);
    });

  project(pr.command("update")
    .argument("<ref>", "Profile name or id")
    .option("--country <code>", "Its browsers go out through a Lizard residential proxy in this country, unless `launch` says otherwise")
    .option("--no-country", "No country: its browsers go out directly")
    .addOption(cityOption("With --country: a city of it; without --city, the whole country"))
    .description("Change where a profile's browsers go out from"))
    .action(async (ref: string, opts) => {
      const place = placeBody(opts);
      if (place.country === undefined) throw new Error("Give --country or --no-country");
      const path = await profilePath(ref, await projectFor(opts.project));
      const p = await call(() => api.patch<BrowserProfile>(path, place));
      if (isJSONMode()) return printJSON(p);
      success(`Browsers of profile ${chalk.bold(p.name)} go out ${p.country ? `from ${placeText(p)}` : "directly"}`);
    });

  project(pr.command("delete")
    .alias("rm")
    .argument("<ref>", "Profile name or id")
    .option("-y, --yes", "Skip confirmation")
    .description("Delete a profile and its saved data (stop the browser using it first)"))
    .action(async (ref: string, opts) => {
      const path = await profilePath(ref, await projectFor(opts.project));
      if (!opts.yes && isTTY() && !isJSONMode()) {
        const ok = await p.confirm({ message: `Delete profile ${chalk.bold(ref)} with its saved logins? This cannot be undone.` });
        if (p.isCancel(ok) || !ok) process.exit(5);
      }
      await call(() => api.delete(path));
      if (isJSONMode()) return printJSON({ deleted: ref });
      success(`Profile ${chalk.bold(ref)} deleted`);
    });
}
