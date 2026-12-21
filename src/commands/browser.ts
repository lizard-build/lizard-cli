import chalk from "chalk";
import ora from "ora";
import open from "open";
import { Command, Option } from "commander";
import { api, APIError, withQuery } from "../lib/api.js";
import { getProjectLink, resolveProjectId } from "../lib/config.js";
import { success, info, warn, isJSONMode, printJSON, table, statusColor, timeAgo } from "../lib/format.js";

// Lizard Browsers: a cloud browser in a sandbox, driven over CDP (automation libraries connect to
// cdpUrl) and watched or used by hand through liveUrl. Profiles keep logins, cookies and the
// fingerprint between launches (one 1 GB volume each). Server: /api/browsers, /api/browser-profiles.
//
// cdpUrl and liveUrl carry an access token: they are printed only by the commands that exist to
// hand them over (create, get, cdp, open), never by list.

export const BROWSER_SIZES = ["small", "medium", "large"] as const;
const MAX_TIMEOUT_MINUTES = 10_080; // 7 days, the server's limit

export interface Browser {
  id: string;
  status: string;
  region: string;
  size: string;
  country: string | null;
  proxy: string | null;
  profileId: string | null;
  profileName: string | null;
  solveCaptchas: boolean;
  viewport: { width: number; height: number };
  cdpUrl: string | null;
  liveUrl: string | null;
  createdAt: string;
  stoppedAt: string | null;
  expiresAt: string | null;
  pricePerHour: number | null;
  error?: string;
}

export interface BrowserProfile {
  id: string;
  name: string;
  projectId: string;
  region: string;
  createdAt: string;
  lastUsedAt: string | null;
  inUseBy: string | null;
}

interface Countries {
  countries: { code: string; name: string }[];
  proxyPricePerGb: number | null;
  proxiesAvailable: boolean;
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
      throw new APIError(404, "Browsers are not enabled for this account", "BROWSERS_NOT_ENABLED", e.body);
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

export interface CreateOptions {
  country?: string;
  proxy?: string;
  profile?: string;
  size?: string;
  timeout?: number;
  captchas?: boolean;
  viewport?: { width: number; height: number };
}

/** The POST /api/browsers body for `browser create`: only what was asked for, so the server's defaults apply. */
export function browserCreateBody(opts: CreateOptions, projectId?: string): Record<string, unknown> {
  if (opts.country && opts.proxy) throw new Error("Use --country (a Lizard residential proxy) or --proxy (your own), not both");
  if (opts.country && !/^[a-z]{2}$/i.test(opts.country)) throw new Error("--country takes a 2-letter country code, e.g. us, de, gb (`lizard browser countries`)");
  if (opts.proxy && !/^(https?|socks5h?):\/\//i.test(opts.proxy)) throw new Error("--proxy takes an http://, https:// or socks5:// URL, e.g. http://user:pass@host:port");
  return {
    ...(projectId ? { projectId } : {}),
    ...(opts.country ? { country: opts.country.toLowerCase() } : {}),
    ...(opts.proxy ? { proxy: opts.proxy } : {}),
    ...(opts.profile ? { profile: opts.profile } : {}),
    ...(opts.size ? { size: opts.size } : {}),
    ...(opts.timeout !== undefined ? { timeoutMinutes: opts.timeout } : {}),
    ...(opts.captchas === false ? { solveCaptchas: false } : {}),
    ...(opts.viewport ? { viewport: opts.viewport } : {}),
  };
}

/** A browser as `list` shows it: no URL, since both carry an access token. */
export function withoutUrls(b: Browser): Omit<Browser, "cdpUrl" | "liveUrl"> {
  const { cdpUrl: _cdp, liveUrl: _live, ...rest } = b;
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
  info(chalk.dim(`  Proxy: ${b.proxy ?? "none"}${b.country ? `  Country: ${b.country}` : ""}`));
  info(chalk.dim(`  Captchas: ${b.solveCaptchas ? "solved automatically" : "not solved"}  Viewport: ${b.viewport.width}x${b.viewport.height}`));
  if (b.status === "running" || b.status === "starting") info(chalk.dim(`  Lifetime: ${lifetime(b.expiresAt)}`));
  if (b.error) info(chalk.yellow(`  Error: ${b.error}`));
  if (b.cdpUrl) console.log(`CDP:  ${b.cdpUrl}`);
  if (b.liveUrl) console.log(`Live: ${b.liveUrl}`);
  if (b.cdpUrl || b.liveUrl) info(chalk.yellow("These links control the browser; treat them like a password."));
}

function printBrowserList(browsers: Browser[]) {
  if (isJSONMode()) return printJSON({ browsers: browsers.map(withoutUrls) });
  if (!browsers.length) return console.log("No browsers. Use `lizard browser create`.");
  table(
    ["ID", "Status", "Profile", "Proxy", "Country", "Size", "Created"],
    browsers.map((b) => [b.id, statusColor(b.status), b.profileName ?? b.profileId ?? "-", b.proxy ?? "-", b.country ?? "-", b.size, timeAgo(b.createdAt)]),
  );
}

function printProfileList(profiles: BrowserProfile[]) {
  if (isJSONMode()) return printJSON({ profiles });
  if (!profiles.length) return console.log("No profiles. Use `lizard browser profile create` or `lizard browser create --profile new`.");
  table(
    ["ID", "Name", "Region", "In use by", "Last used", "Created"],
    profiles.map((p) => [p.id, p.name, p.region, p.inUseBy ?? "-", p.lastUsedAt ? timeAgo(p.lastUsedAt) : "never", timeAgo(p.createdAt)]),
  );
}

const profilePath = (ref: string, projectId?: string) =>
  withQuery(`/api/browser-profiles/${encodeURIComponent(ref)}`, { projectId });

export function registerBrowser(program: Command) {
  const br = program
    .command("browser")
    .alias("browsers")
    .description("Cloud browsers: drive them over CDP from your code, watch and use them live, keep logins in profiles")
    .addHelpText("after", `
  lizard browser create --country us --profile new     # residential IP in the US, a new saved profile
  lizard browser cdp <id>                              # the CDP URL: connect your automation library to it
  lizard browser open <id>                             # watch and use it live in your web browser
  lizard browser stop <id>                             # stop it; its profile is saved first

Not enabled for every account yet.`);

  const project = (c: Command) => c.option("-p, --project <id>", "Project (name, slug, or ID). Defaults to the linked project, else your default project.");

  project(br.command("create")
    .alias("start")
    .description("Start a browser; answers once it is running (10-20 s) with its CDP URL and live URL")
    .option("--country <code>", "Go out through a Lizard residential proxy in this country (2 letters: us, de, gb...; `lizard browser countries`)")
    .option("--proxy <url>", "Go out through your own proxy: http://user:pass@host:port, https://... or socks5://...")
    .option("--profile <ref>", "Keep logins and cookies: `new` makes a profile with a random name, or give a profile's name or id")
    .addOption(new Option("-s, --size <size>", "Machine size (default medium)").choices([...BROWSER_SIZES]))
    .option("--timeout <duration>", "Stop it after this long: minutes or 30m, 2h, 1d (at most 7d); 0 = no limit (default 60m)", parseBrowserTimeout)
    .option("--no-captchas", "Do not solve captchas automatically")
    .option("--viewport <WxH>", "Window size, e.g. 1920x1080 (default)", parseViewport))
    .addHelpText("after", `
  lizard browser create
  lizard browser create --country de --profile new --json
  lizard browser create --profile shop-login --timeout 0
  lizard browser create --proxy socks5://user:pass@host:1080 --size large`)
    .action(async (opts) => {
      const projectId = await projectFor(opts.project);
      const body = browserCreateBody(opts, projectId);
      const spinner = isJSONMode() ? null : ora("Starting browser (10-20 s)...").start();
      let b: Browser;
      try {
        b = await call(() => api.post<Browser>("/api/browsers", body));
      } finally {
        spinner?.stop();
      }
      if (isJSONMode()) return printJSON(b);
      success(`Browser ${chalk.bold(b.id)} ${b.status}`);
      printBrowser(b);
      info("");
      info(chalk.dim(`  lizard browser stop ${b.id}   stop it${b.profileId ? " (the profile is saved first)" : ""}`));
    });

  project(br.command("list")
    .alias("ls")
    .description("List browsers (all you can reach; --project for one project). No URLs: use get, cdp or open"))
    .action(async (opts) => {
      const projectId = opts.project ? await resolveProjectId(opts.project) : undefined;
      const res = await call(() => api.get<{ browsers: Browser[] }>(withQuery("/api/browsers", { projectId })));
      printBrowserList(res.browsers ?? []);
    });

  br.command("get")
    .alias("show")
    .argument("<id>", "Browser ID")
    .description("Show a browser, with its CDP URL and live URL while it runs")
    .action(async (id: string) => {
      const b = await call(() => api.get<Browser>(`/api/browsers/${encodeURIComponent(id)}`));
      if (isJSONMode()) return printJSON(b);
      info(chalk.bold(b.id));
      printBrowser(b);
    });

  br.command("stop")
    .aliases(["delete", "rm"])
    .argument("<id>", "Browser ID")
    .description("Stop a browser (its profile is saved first; can take ~10 s)")
    .action(async (id: string) => {
      const spinner = isJSONMode() ? null : ora("Stopping browser...").start();
      let res: { id: string; status: string };
      try {
        res = await call(() => api.delete<{ id: string; status: string }>(`/api/browsers/${encodeURIComponent(id)}`));
      } finally {
        spinner?.stop();
      }
      if (isJSONMode()) return printJSON(res);
      success(`Browser ${chalk.bold(res.id ?? id)} stopped`);
    });

  br.command("cdp")
    .argument("<id>", "Browser ID")
    .description("Print only the browser's CDP URL, for scripts: $(lizard browser cdp <id>)")
    .action(async (id: string) => {
      const b = await call(() => api.get<Browser>(`/api/browsers/${encodeURIComponent(id)}`));
      if (!b.cdpUrl) throw new Error(`Browser ${b.id} is ${b.status}; it has a CDP URL only while it runs`);
      // Plain text even when stdout is a pipe (that is what $(...) is); JSON only when asked.
      if (isJSONMode() && process.argv.includes("--json")) return printJSON({ id: b.id, cdpUrl: b.cdpUrl });
      process.stdout.write(b.cdpUrl + "\n");
    });

  br.command("open")
    .argument("<id>", "Browser ID")
    .description("Open the browser's live view in your web browser (watch and use it); prints the URL when it cannot")
    .action(async (id: string) => {
      const b = await call(() => api.get<Browser>(`/api/browsers/${encodeURIComponent(id)}`));
      if (!b.liveUrl) throw new Error(`Browser ${b.id} is ${b.status}; it has a live view only while it runs`);
      if (isJSONMode()) return printJSON({ id: b.id, liveUrl: b.liveUrl, opened: false });
      let opened = true;
      await open(b.liveUrl).catch(() => { opened = false; });
      if (opened) success(`Opened the live view of ${chalk.bold(b.id)}`);
      else console.log(b.liveUrl);
      info(chalk.yellow("The live view link controls the browser; treat it like a password."));
    });

  br.command("countries")
    .description("Countries a Lizard residential proxy can go out from (--country), and its price")
    .action(async () => {
      const res = await call(() => api.get<Countries>("/api/browsers/countries"));
      if (isJSONMode()) return printJSON(res);
      table(["Code", "Country"], res.countries.map((c) => [c.code, c.name]));
      if (res.proxyPricePerGb != null) info(chalk.dim(`Residential proxy traffic: $${res.proxyPricePerGb}/GB`));
      if (res.proxiesAvailable === false) warn("Lizard proxies are not available right now; start without --country or use --proxy");
    });

  // ---- profiles ----------------------------------------------------------------------------------
  const listProfiles = async (opts: { project?: string }) => {
    const projectId = opts.project ? await resolveProjectId(opts.project) : undefined;
    const res = await call(() => api.get<{ profiles: BrowserProfile[] }>(withQuery("/api/browser-profiles", { projectId })));
    printProfileList(res.profiles ?? []);
  };

  project(br.command("profiles")
    .description("List browser profiles (same as `browser profile list`)"))
    .action(listProfiles);

  const pr = br.command("profile")
    .description("Browser profiles: saved logins, cookies and fingerprint, used by `browser create --profile <name>`")
    .addHelpText("after", `
  lizard browser profile create shop-login
  lizard browser create --profile shop-login
  lizard browser profile rename shop-login shop
  lizard browser profile delete shop

Names are per project: a name is looked up in the linked project (or --project), else your default project.`);

  project(pr.command("create")
    .argument("[name]", "Profile name (default: a random one like calm-otter)")
    .description("Create a profile"))
    .action(async (name: string | undefined, opts) => {
      const projectId = await projectFor(opts.project);
      const p = await call(() => api.post<BrowserProfile>("/api/browser-profiles", { ...(name ? { name } : {}), ...(projectId ? { projectId } : {}) }));
      if (isJSONMode()) return printJSON(p);
      success(`Profile ${chalk.bold(p.name)} created (${p.id})`);
      info(chalk.dim(`  lizard browser create --profile ${p.name}`));
    });

  project(pr.command("list")
    .alias("ls")
    .description("List profiles (all you can reach; --project for one project)"))
    .action(listProfiles);

  project(pr.command("get")
    .alias("show")
    .argument("<ref>", "Profile name or id")
    .description("Show a profile"))
    .action(async (ref: string, opts) => {
      const path = profilePath(ref, await projectFor(opts.project));
      const p = await call(() => api.get<BrowserProfile>(path));
      if (isJSONMode()) return printJSON(p);
      printProfileList([p]);
    });

  project(pr.command("rename")
    .argument("<ref>", "Profile name or id")
    .argument("<newName>", "New name")
    .description("Rename a profile"))
    .action(async (ref: string, newName: string, opts) => {
      const path = profilePath(ref, await projectFor(opts.project));
      const p = await call(() => api.patch<BrowserProfile>(path, { name: newName }));
      if (isJSONMode()) return printJSON(p);
      success(`Profile renamed to ${chalk.bold(p.name)} (${p.id})`);
    });

  project(pr.command("delete")
    .alias("rm")
    .argument("<ref>", "Profile name or id")
    .description("Delete a profile and its saved data (stop the browser using it first)"))
    .action(async (ref: string, opts) => {
      const path = profilePath(ref, await projectFor(opts.project));
      await call(() => api.delete(path));
      if (isJSONMode()) return printJSON({ ref, deleted: true });
      success(`Profile ${chalk.bold(ref)} deleted`);
    });
}
