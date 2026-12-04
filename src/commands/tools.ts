import chalk from "chalk";
import { readFileSync } from "node:fs";
import { Command, Option } from "commander";
import { api, withQuery } from "../lib/api.js";
import { fail, isJSONMode, printJSON, table, timeAgo } from "../lib/format.js";

// `lizard tools`: services Lizard runs for sandboxes and agents -- a captcha solver and
// residential proxies, connected: a captcha solved for a sandbox goes out through that
// sandbox's proxy, so the token comes from the IP that will submit it.
// Server: routes/sandbox-tools.ts. Not open to every account yet (the API answers 404).

const TYPES = ["recaptcha2", "recaptcha3", "hcaptcha", "turnstile", "funcaptcha", "image"];

interface CaptchaView {
  id: string; type: string; status: "solving" | "solved" | "failed";
  token?: string | null; solution?: Record<string, unknown> | null; error?: string; costUsd?: number | null; viaProxy?: string | null;
}

async function notAvailable<T>(p: Promise<T>): Promise<T> {
  try { return await p; } catch (e: any) {
    if (e?.status === 404 && !e?.code && e?.message === "Not found") fail("Lizard tools are not available for this account yet.", 1, "TOOLS_NOT_AVAILABLE");
    throw e;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function registerTools(program: Command) {
  const tools = program
    .command("tools", { hidden: true })
    .description("Lizard tools for sandboxes and agents: captcha solver, residential proxies")
    .addHelpText("after", `
Tools work together: a captcha solved with --sandbox goes out through that sandbox's
proxy, so the site sees the token come from the same IP the sandbox submits it from.

  lizard tools                                          what is available
  lizard tools proxy --country us                       a residential proxy URL
  lizard sandbox create --proxy lizard:us               a sandbox whose traffic leaves from a US home IP
  lizard tools captcha turnstile --url <page> --sitekey <key> --sandbox <id>
  lizard tools captcha recaptcha2 --url <page> --sitekey <key>   prints the token
  lizard tools history                                  recent requests`);

  tools.action(async () => {
    const s = await notAvailable(api.get<{ captcha: { available: boolean; types: string[]; balanceUsd: number | null }; proxy: { available: boolean; name: string } }>("/api/tools"));
    if (isJSONMode()) return printJSON(s);
    const on = (b: boolean) => (b ? chalk.green("available") : chalk.yellow("not configured"));
    console.log(`${chalk.bold("captcha")}  ${on(s.captcha.available)}  ${chalk.dim(s.captcha.types.join(", "))}${s.captcha.balanceUsd !== null ? chalk.dim(`  balance $${s.captcha.balanceUsd.toFixed(2)}`) : ""}`);
    console.log(`${chalk.bold("proxy")}    ${on(s.proxy.available)}  ${chalk.dim(`${s.proxy.name}  (sandbox create --proxy lizard:us)`)}`);
  });

  tools
    .command("proxy")
    .description("A Lizard residential proxy URL (with its password) to use anywhere")
    .option("-c, --country <cc>", "Exit country, two letters (us, de, gb...); default any")
    .option("--session <name>", "Sticky session: the same name keeps the same exit IP for a while")
    .option("--sticky", "Start a new sticky session (random name)")
    .addOption(new Option("--scheme <scheme>", "http or socks5").choices(["http", "socks5"]).default("http"))
    .action(async (opts: { country?: string; session?: string; sticky?: boolean; scheme: string }) => {
      const r = await notAvailable(api.get<{ name: string; url: string; country: string | null; session: string | null }>(
        withQuery("/api/tools/proxy", { country: opts.country, session: opts.session, sticky: opts.sticky ? "true" : undefined, scheme: opts.scheme })));
      if (isJSONMode()) return printJSON(r);
      console.log(r.url);
      if (process.stderr.isTTY) console.error(chalk.dim(`${r.name}${r.session ? "  (sticky)" : "  (new IP per connection)"}  -- in a sandbox: lizard sandbox create --proxy ${r.name}`));
    });

  tools
    .command("captcha")
    .description("Solve a captcha and print the token")
    .argument("<type>", TYPES.join(" | "))
    .option("-u, --url <pageUrl>", "The page the captcha is on")
    .option("-k, --sitekey <key>", "The captcha's site key (data-sitekey; public key for funcaptcha)")
    .option("--sandbox <id>", "Solve through this sandbox's proxy (default: $LIZARD_SANDBOX_ID)")
    .option("--proxy <proxy>", "Solve through this proxy instead: lizard:<cc>[:session], a URL, or none")
    .option("--action <action>", "Page action (recaptcha3, turnstile)")
    .option("--min-score <n>", "recaptcha3 minimum score: 0.3, 0.7 or 0.9", parseFloat)
    .option("--invisible", "Invisible widget (recaptcha2, hcaptcha)")
    .option("--enterprise", "reCAPTCHA Enterprise")
    .option("--data <cData>", "turnstile: cData from a Cloudflare challenge page")
    .option("--page-data <chlPageData>", "turnstile: chlPageData from a Cloudflare challenge page")
    .option("--user-agent <ua>", "The browser's user agent, when the site checks it")
    .option("--image <file>", "image: the captcha picture")
    .option("--no-wait", "Print the request id and return; check it with `lizard tools captcha-status <id>`")
    .option("--timeout <seconds>", "Give up waiting after this long", (v) => Number(v), 180)
    .action(async (type: string, opts: any) => {
      if (!TYPES.includes(type)) fail(`type is one of: ${TYPES.join(", ")}`, 1, "INVALID_TYPE");
      let imageBase64: string | undefined;
      if (opts.image) {
        try { imageBase64 = readFileSync(opts.image).toString("base64"); } catch (e: any) { fail(`Cannot read ${opts.image}: ${e?.message}`, 1, "FILE_NOT_READABLE"); }
      }
      const sandboxId = opts.sandbox ?? process.env.LIZARD_SANDBOX_ID ?? undefined;
      const started = await notAvailable(api.post<CaptchaView>("/api/tools/captcha", {
        type, pageUrl: opts.url, siteKey: opts.sitekey, sandboxId, proxy: opts.proxy, action: opts.action,
        minScore: opts.minScore, invisible: opts.invisible || undefined, enterprise: opts.enterprise || undefined,
        data: opts.data, pageData: opts.pageData, userAgent: opts.userAgent, imageBase64,
      }));
      if (!opts.wait) {
        if (isJSONMode()) return printJSON(started);
        return console.log(started.id);
      }
      if (process.stderr.isTTY && !isJSONMode()) {
        console.error(chalk.dim(`Solving ${type}${started.viaProxy ? ` through ${started.viaProxy === "sandbox" ? "the sandbox's proxy" : started.viaProxy}` : ""}... (${started.id})`));
      }
      const deadline = Date.now() + opts.timeout * 1000;
      let r: CaptchaView = started;
      while (r.status === "solving") {
        if (Date.now() > deadline) fail(`Not solved within ${opts.timeout} s; check later: lizard tools captcha-status ${started.id}`, 1, "CAPTCHA_TIMEOUT");
        await sleep(3000);
        r = await api.get<CaptchaView>(`/api/tools/captcha/${encodeURIComponent(started.id)}`);
      }
      if (isJSONMode()) return printJSON(r);
      if (r.status === "failed") fail(`Captcha not solved: ${r.error}`, 1, "CAPTCHA_FAILED");
      console.log(r.token ?? JSON.stringify(r.solution));
    });

  tools
    .command("captcha-status")
    .description("A captcha request started with --no-wait")
    .argument("<id>")
    .action(async (id: string) => {
      const r = await notAvailable(api.get<CaptchaView>(`/api/tools/captcha/${encodeURIComponent(id)}`));
      if (isJSONMode()) return printJSON(r);
      if (r.status === "solved") return console.log(r.token ?? JSON.stringify(r.solution));
      if (r.status === "failed") fail(`Captcha not solved: ${r.error}`, 1, "CAPTCHA_FAILED");
      console.log("solving");
    });

  tools
    .command("history")
    .description("Your recent tool requests")
    .action(async () => {
      const { requests } = await notAvailable(api.get<{ requests: any[] }>("/api/tools/requests"));
      if (isJSONMode()) return printJSON(requests);
      if (!requests.length) return console.log("No requests yet.");
      table(["Id", "Tool", "Kind", "Status", "Via", "Cost", "When"], requests.map((r) => [
        r.id, r.tool, r.kind ?? "", r.status + (r.error ? ` (${r.error})` : ""), r.viaProxy ?? (r.sandboxId ? "direct" : ""),
        r.costUsd != null ? `$${Number(r.costUsd).toFixed(4)}` : "", timeAgo(r.createdAt),
      ]));
    });
}
