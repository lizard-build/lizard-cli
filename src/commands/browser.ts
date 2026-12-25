import chalk from "chalk";
import * as p from "@clack/prompts";
import { Command, Option } from "commander";
import { api, APIError, withQuery } from "../lib/api.js";
import { resolveProjectScope } from "../lib/resolve.js";
import { success, info, isJSONMode, printJSON, table, isTTY, statusColor, timeAgo } from "../lib/format.js";

interface Browser {
  id: string;
  status: string;
  region: string;
  size: string;
  country: string | null;
  city?: string | null;
  proxy: string | null;
  profileId: string | null;
  profileName: string | null;
  cdpUrl: string | null;
  liveUrl: string | null;
  desktopUrl: string | null;
  createdAt: string;
  stoppedAt: string | null;
  expiresAt: string | null;
  pricePerHour: number;
  durationSeconds: number;
  browserCost: number;
  proxyBytes?: number;
  proxyCost?: number;
  metadata: Record<string, string>;
  error?: string;
}

interface Profile {
  id: string;
  name: string;
  country: string | null;
  city?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  inUseBy: string | null;
}

interface ProxyState {
  mode: string;
  country: string | null;
  city?: string | null;
  proxy: string | null;
  exitIp: string | null;
}

/** An account without Lizard Browsers gets a bare 404 from every route: say what it means. */
async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof APIError && e.status === 404 && e.message === "Not found") {
      throw new APIError(404, "Lizard Browsers are not available on this account yet.", "BROWSERS_NOT_AVAILABLE", e.body);
    }
    throw e;
  }
}

function countryCode(v: string): string {
  if (!/^[a-zA-Z]{2}$/.test(v)) throw new Error(`Country is a 2-letter code such as us or de (got ${v}). List them: lizard browser countries`);
  return v.toLowerCase();
}

/** "30m", "2h", "1d" or plain minutes, as whole minutes; 0 = no limit. */
export function minutes(v: string): number {
  const m = /^(\d+)\s*(m|h|d)?$/.exec(v.trim().toLowerCase());
  const n = m ? Number(m[1]) * ({ m: 1, h: 60, d: 1440 }[m[2] ?? "m"] as number) : NaN;
  if (!Number.isSafeInteger(n) || n > 10080) throw new Error(`--timeout is a time such as 30m, 2h or 1d, at most 7d; 0 means no limit (got ${v}).`);
  return n;
}

function viewport(v: string): { width: number; height: number } {
  const m = /^(\d+)x(\d+)$/i.exec(v.trim());
  if (!m) throw new Error(`--viewport is <width>x<height>, such as 1280x800 (got ${v}).`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

function label(v: string, all: Record<string, string> = {}): Record<string, string> {
  const at = v.indexOf("=");
  if (at < 1) throw new Error(`--label is <key>=<value> (got ${v}).`);
  return { ...all, [v.slice(0, at)]: v.slice(at + 1) };
}

/** A label filter of `list`: key=value, or key alone for any value. */
function labelFilter(v: string, all: string[] = []): string[] {
  if (!v || v.startsWith("=")) throw new Error(`--label is <key>=<value> or <key> (got ${v}).`);
  return [...all, v];
}

function place(b: { country: string | null; city?: string | null; proxy?: string | null }): string {
  if (b.country) return `${b.city ? `${b.city}, ` : ""}${b.country.toUpperCase()}`;
  return b.proxy ? "own proxy" : "no proxy";
}

function traffic(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  return `${(bytes / 1e6).toFixed(bytes >= 1e7 ? 0 : 1)} MB`;
}

function usd(v: number): string {
  return `$${v > 0 && v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`;
}

function runFor(seconds: number): string {
  const m = Math.floor(seconds / 60);
  if (m < 1) return `${Math.round(seconds)}s`;
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function printBrowser(b: Browser) {
  console.log(`${chalk.bold(b.id)} ${statusColor(b.status)}`);
  const row = (name: string, value: string) => console.log(`  ${`${name}:`.padEnd(15)}${value}`);
  row("Size", `${b.size} ($${b.pricePerHour}/hour)`);
  row("Goes out from", place(b));
  if (b.profileName) row("Profile", b.profileName);
  row("Started", timeAgo(b.createdAt));
  if (b.status === "running") row("Stops", b.expiresAt ? new Date(b.expiresAt).toLocaleString() : "when you stop it");
  row("Cost so far", `${usd(b.browserCost)} for ${runFor(b.durationSeconds)}${b.proxyBytes ? `, ${usd(b.proxyCost ?? 0)} for ${traffic(b.proxyBytes)} of proxy traffic` : ""}`);
  const labels = Object.entries(b.metadata ?? {});
  if (labels.length) row("Labels", labels.map(([k, v]) => `${k}=${v}`).join(", "));
  if (b.error) row("Error", chalk.red(b.error));
  if (b.cdpUrl) row("CDP URL", b.cdpUrl);
  if (b.liveUrl) row("Live view", b.liveUrl);
}

export function registerBrowser(program: Command) {
  const br = program
    .command("browser")
    .alias("browsers")
    .description("Lizard Browsers: Chrome in the cloud for Playwright, Puppeteer or any CDP client");

  br.command("launch")
    .alias("create")
    .description("Start a browser and print its CDP URL (takes 2 to 15 seconds)")
    .option("--country <code>", "Browse through a residential proxy in this country, e.g. us", countryCode)
    .option("--city <name>", "One city of --country, e.g. Berlin")
    .addOption(new Option("--proxy <url>", "Your own proxy: http://user:pass@host:port").conflicts(["country", "city"]))
    .option("--profile <name>", "A saved profile (cookies and logins) by name or id; \"new\" makes one")
    .addOption(new Option("-s, --size <size>", "small (2 vCPU, 4 GB), medium (4 vCPU, 8 GB, default), large (8 vCPU, 16 GB) or big (16 vCPU, 32 GB, paid plans)").choices(["small", "medium", "large", "big"]))
    .option("--timeout <time>", "Stop it after this long, e.g. 30m or 2h (default 1h, 0 = no limit)", minutes)
    .option("--viewport <size>", "Page size, e.g. 1280x800 (default 1920x1080)", viewport)
    .option("--no-captcha", "Do not solve CAPTCHAs")
    .option("--label <key=value>", "A label to find it by later (repeat for more)", label)
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (opts) => {
      if (opts.city && !opts.country) throw new Error("--city needs --country, e.g. --country de --city Berlin");
      const { projectId } = await resolveProjectScope(opts.project);
      if (!isJSONMode()) info("Starting a browser...");
      const b = await call(() => api.post<Browser>("/api/browsers", {
        projectId,
        ...(opts.country ? { country: opts.country } : {}),
        ...(opts.city ? { city: opts.city } : {}),
        ...(opts.proxy ? { proxy: opts.proxy } : {}),
        ...(opts.profile ? { profile: opts.profile } : {}),
        ...(opts.size ? { size: opts.size } : {}),
        ...(opts.timeout !== undefined ? { timeoutMinutes: opts.timeout } : {}),
        ...(opts.viewport ? { viewport: opts.viewport } : {}),
        ...(opts.captcha === false ? { solveCaptchas: false } : {}),
        ...(opts.label ? { metadata: opts.label } : {}),
      }));
      if (isJSONMode()) return printJSON(b);
      success(`Browser ${b.id} is running`);
      printBrowser(b);
      info(chalk.dim(`  The URLs carry access tokens: do not share them. Stop it: lizard browser stop ${b.id}`));
    });

  br.command("list")
    .alias("ls")
    .description("List the project's browsers, running ones first")
    .addOption(new Option("--status <status>", "Only these").choices(["running", "stopped", "all"]).default("all"))
    .option("--label <key=value>", "Only browsers with this label; a key alone matches any value (repeat for more)", labelFilter)
    .option("--limit <n>", "How many, 1 to 100", "50")
    .option("--cursor <cursor>", "The next page: nextCursor of the page before")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      let path = withQuery("/api/browsers", { projectId, status: opts.status, limit: opts.limit, cursor: opts.cursor });
      for (const f of (opts.label ?? []) as string[]) path += `&metadata=${encodeURIComponent(f)}`;
      const page = await call(() => api.get<{ browsers: Browser[]; nextCursor: string | null }>(path));
      if (isJSONMode()) return printJSON(page);
      if (!page.browsers.length) return console.log("No browsers. Start one: lizard browser launch");
      table(["ID", "Status", "Size", "Goes out from", "Profile", "Ran for", "Cost"], page.browsers.map((b) => [
        b.id, statusColor(b.status), b.size, place(b), b.profileName ?? chalk.dim("—"),
        runFor(b.durationSeconds), usd(b.browserCost + (b.proxyCost ?? 0)),
      ]));
      if (page.nextCursor) info(chalk.dim(`More: lizard browser list --cursor ${page.nextCursor}`));
    });

  br.command("show <id>")
    .description("Show a browser: its URLs, cost so far and proxy traffic")
    .action(async (id: string) => {
      const b = await call(() => api.get<Browser>(`/api/browsers/${encodeURIComponent(id)}`));
      if (isJSONMode()) return printJSON(b);
      printBrowser(b);
    });

  br.command("stop <ids...>")
    .alias("rm")
    .description("Stop browsers; a browser's profile is saved first")
    .action(async (ids: string[]) => {
      const stopped: { id: string; status: string }[] = [];
      for (const id of ids) {
        stopped.push(await call(() => api.delete<{ id: string; status: string }>(`/api/browsers/${encodeURIComponent(id)}`)));
        if (!isJSONMode()) success(`Browser ${id} stopped`);
      }
      if (isJSONMode()) printJSON(ids.length === 1 ? stopped[0] : stopped);
    });

  br.command("proxy <id>")
    .description("Show how a browser goes out and its IP address, or change it while it runs")
    .addOption(new Option("--rotate", "A new residential IP in the same place").conflicts(["country", "direct", "url"]))
    .addOption(new Option("--country <code>", "A residential proxy in another country").argParser(countryCode).conflicts(["direct", "url"]))
    .option("--city <name>", "One city of --country")
    .addOption(new Option("--url <url>", "Your own proxy: http://user:pass@host:port").conflicts(["direct"]))
    .option("--direct", "No proxy")
    .action(async (id: string, opts) => {
      if (opts.city && !opts.country) throw new Error("--city needs --country, e.g. --country de --city Berlin");
      const path = `/api/browsers/${encodeURIComponent(id)}/proxy`;
      const change = opts.rotate ? { rotate: true }
        : opts.country ? { country: opts.country, ...(opts.city ? { city: opts.city } : {}) }
        : opts.url ? { proxy: opts.url }
        : opts.direct ? { mode: "direct" }
        : null;
      if (change) {
        await call(() => api.patch<Browser>(path, change));
        if (!isJSONMode()) success(`Proxy of ${id} changed. Connections that are already open keep their route.`);
      }
      const now = await call(() => api.get<ProxyState>(path));
      if (isJSONMode()) return printJSON(now);
      console.log(`  Goes out from: ${place(now)}${now.proxy ? chalk.dim(` (${now.proxy})`) : ""}`);
      console.log(`  IP address:    ${now.exitIp ?? "could not be checked"}`);
    });

  br.command("countries")
    .description("List the countries of the residential proxies and the price per GB")
    .action(async () => {
      const r = await call(() => api.get<{
        countries: { code: string; name: string }[]; proxyPricePerGb: number; proxiesAvailable: boolean; citiesAvailable?: boolean;
      }>("/api/browsers/countries"));
      if (isJSONMode()) return printJSON(r);
      table(["Code", "Country"], r.countries.map((c) => [c.code, c.name]));
      info(chalk.dim(`$${r.proxyPricePerGb} per GB, sent and received.${r.proxiesAvailable ? "" : " Not available right now."}`));
    });

  br.command("cities <country>")
    .description("List the cities of a country that --city takes")
    .action(async (country: string) => {
      const r = await call(() => api.get<{ country: string; cities: string[]; citiesAvailable: boolean }>(
        withQuery("/api/browsers/cities", { country: countryCode(country) })));
      if (isJSONMode()) return printJSON(r);
      if (!r.cities.length) return console.log(`No cities in ${r.country.toUpperCase()}: use only the country.`);
      for (const c of r.cities) console.log(c);
      if (!r.citiesAvailable) info(chalk.dim("Cities cannot be used right now: use only the country."));
    });

  const prof = br
    .command("profile")
    .alias("profiles")
    .description("Saved profiles: cookies, logins and local storage kept between browsers");

  const profilePath = (nameOrId: string, projectId: string) =>
    withQuery(`/api/browser-profiles/${encodeURIComponent(nameOrId)}`, { projectId });

  prof.command("list")
    .alias("ls")
    .description("List the project's profiles, newest first")
    .option("--query <text>", "Only names that contain this")
    .option("--limit <n>", "How many, 1 to 100", "50")
    .option("--cursor <cursor>", "The next page: nextCursor of the page before")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      const page = await call(() => api.get<{ profiles: Profile[]; nextCursor: string | null }>(
        withQuery("/api/browser-profiles", { projectId, query: opts.query, limit: opts.limit, cursor: opts.cursor })));
      if (isJSONMode()) return printJSON(page);
      if (!page.profiles.length) return console.log("No profiles. Create one: lizard browser profile create <name>");
      table(["Name", "ID", "Goes out from", "Last used", "In use by"], page.profiles.map((x) => [
        x.name, chalk.dim(x.id), x.country ? place(x) : chalk.dim("—"),
        x.lastUsedAt ? timeAgo(x.lastUsedAt) : chalk.dim("never"), x.inUseBy ?? chalk.dim("—"),
      ]));
      if (page.nextCursor) info(chalk.dim(`More: lizard browser profile list --cursor ${page.nextCursor}`));
    });

  prof.command("create [name]")
    .description("Create an empty profile (no name: a random one)")
    .option("--country <code>", "Its browsers go out from this country unless a launch names another", countryCode)
    .option("--city <name>", "One city of --country")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (name: string | undefined, opts) => {
      if (opts.city && !opts.country) throw new Error("--city needs --country, e.g. --country de --city Berlin");
      const { projectId } = await resolveProjectScope(opts.project);
      const made = await call(() => api.post<Profile>("/api/browser-profiles", {
        projectId,
        ...(name ? { name } : {}),
        ...(opts.country ? { country: opts.country } : {}),
        ...(opts.city ? { city: opts.city } : {}),
      }));
      if (isJSONMode()) return printJSON(made);
      success(`Profile ${chalk.bold(made.name)} created`);
      info(chalk.dim(`  Use it: lizard browser launch --profile ${made.name}`));
    });

  prof.command("rename <profile> <new-name>")
    .description("Rename a profile")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (nameOrId: string, newName: string, opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      const r = await call(() => api.patch<Profile>(profilePath(nameOrId, projectId), { name: newName }));
      if (isJSONMode()) return printJSON(r);
      success(`Profile ${nameOrId} is now ${chalk.bold(r.name)}`);
    });

  prof.command("delete <profile>")
    .alias("rm")
    .description("Delete a profile with its cookies and logins (stop the browser that uses it first)")
    .option("-y, --yes", "Skip confirmation")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (nameOrId: string, opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      if (!opts.yes && isTTY() && !isJSONMode()) {
        const ok = await p.confirm({ message: `Delete profile ${chalk.bold(nameOrId)} with its cookies and logins? This cannot be undone.`, initialValue: false });
        if (p.isCancel(ok) || !ok) process.exit(5);
      }
      await call(() => api.delete(profilePath(nameOrId, projectId)));
      if (isJSONMode()) return printJSON({ deleted: nameOrId });
      success(`Profile ${nameOrId} deleted`);
    });
}
