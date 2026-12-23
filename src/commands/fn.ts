import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as zlib from "node:zlib";
import * as crypto from "node:crypto";
import { createHash } from "node:crypto";
import chalk from "chalk";
import { Command } from "commander";
import { api, getBaseURL, getRequestToken, clientHeaders, APIError } from "../lib/api.js";
import { resolveProjectScope } from "../lib/resolve.js";
import { success, info, warn, fail, isJSONMode, printJSON, table } from "../lib/format.js";
import { SUPPORT_HINT, wantsSupportHint } from "../lib/support.js";

/**
 * `lizard fn`: Lizard Functions (AWS Lambda-compatible) from the CLI, made for one-command
 * use by people and agents: `lizard fn deploy handler.py --packages requests --url`
 * creates or updates the function, installs its packages (kept in a layer: unchanged ones
 * are not reinstalled), waits until it is ready and prints how to call it.
 * Everything goes through the platform as the logged-in user (no AWS keys needed);
 * `lizard fn env` prints keys for the AWS SDKs / CLI when code needs them.
 */

// ---------------- detection ----------------
export type Lang = "python" | "node" | "ruby" | "go" | "rust" | "shell";
export const DEFAULT_RUNTIME: Record<Lang, string> = {
  python: "python3.13", node: "nodejs22.x", ruby: "ruby3.3", go: "provided.al2023", rust: "provided.al2023", shell: "provided.al2023",
};
const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", "target", ".lizard", "dist-lizard"]);

export interface Source { lang: Lang; files: { name: string; data: Buffer; mode?: number }[]; handler: string; entry: string; deps: boolean }

/** What a file or directory is: language, files to send, handler, and whether it has a dependency file. */
export function detectSource(p: string, opts: { runtime?: string; handler?: string; stdinName?: string; stdin?: string } = {}): Source {
  let files: Source["files"] = [];
  let entry: string;
  if (opts.stdin !== undefined) {
    entry = opts.stdinName || defaultFileFor(langOfRuntime(opts.runtime) ?? "python");
    files = [{ name: entry, data: Buffer.from(opts.stdin) }];
  } else {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      files = walk(p);
      entry = pickEntry(files.map((f) => f.name));
    } else {
      entry = path.basename(p);
      files = [{ name: entry, data: fs.readFileSync(p), mode: st.mode & 0o111 ? 0o100755 : undefined }];
      // A dependency file next to a single file is part of the function.
      for (const dep of ["requirements.txt", "package.json", "Gemfile", "go.mod", "go.sum"]) {
        const dp = path.join(path.dirname(p), dep);
        if (fs.existsSync(dp)) files.push({ name: dep, data: fs.readFileSync(dp) });
      }
    }
  }
  const names = files.map((f) => f.name);
  const lang: Lang = langOfRuntime(opts.runtime) ?? (names.includes("Cargo.toml") ? "rust" : names.includes("go.mod") || entry.endsWith(".go") ? "go"
    : /\.py$/.test(entry) ? "python" : /\.(m?js|cjs)$/.test(entry) ? "node" : /\.rb$/.test(entry) ? "ruby" : entry === "bootstrap" ? "shell"
    : /\.(ts|mts|cts)$/.test(entry) ? "node" // compiled on Lizard (esbuild)
    : (() => { throw Object.assign(new Error(`Can't tell the language of ${entry}: pass --runtime (e.g. python3.13, nodejs22.x, ruby3.3, provided.al2023)`), { code: "INVALID_INPUT", remediation: `lizard fn deploy ${entry} --runtime python3.13 --json` }); })());
  const text = files.find((f) => f.name === entry)?.data.toString("utf8") ?? "";
  const handler = opts.handler ?? (lang === "go" || lang === "rust" || lang === "shell" ? "bootstrap" : findHandler(lang, entry, text));
  const deps = names.some((n) => ["requirements.txt", "Gemfile", "go.mod", "Cargo.toml"].includes(n))
    || (names.includes("package.json") && hasNodeDeps(files.find((f) => f.name === "package.json")!.data));
  return { lang, files, handler, entry, deps };
}

function langOfRuntime(rt?: string): Lang | null {
  if (!rt) return null;
  if (/^python/.test(rt)) return "python";
  if (/^nodejs/.test(rt)) return "node";
  if (/^ruby/.test(rt)) return "ruby";
  if (rt === "go" || rt === "go1.x") return "go";
  if (rt === "rust") return "rust";
  if (/^provided/.test(rt)) return null; // decided by the files
  return null;
}
const defaultFileFor = (l: Lang) => ({ python: "lambda_function.py", node: "index.mjs", ruby: "lambda_function.rb", go: "main.go", rust: "src/main.rs", shell: "bootstrap" }[l]);

function walk(root: string, rel = ""): Source["files"] {
  const out: Source["files"] = [];
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) out.push(...walk(root, r)); continue; }
    if (!e.isFile() || e.name === ".DS_Store") continue;
    const st = fs.statSync(path.join(root, r));
    out.push({ name: r, data: fs.readFileSync(path.join(root, r)), mode: st.mode & 0o111 ? 0o100755 : undefined });
  }
  const size = out.reduce((n, f) => n + f.data.length, 0);
  if (size > 50 * 1024 * 1024) throw Object.assign(new Error(`${root} is ${Math.round(size / 1048576)} MB; a function's source is at most 50 MB (dependencies are installed by Lizard: don't ship node_modules or venv)`), { code: "SOURCE_TOO_LARGE", remediation: "lizard fn deploy <smaller directory> --json" });
  return out;
}

function pickEntry(names: string[]): string {
  for (const n of ["Cargo.toml", "go.mod", "lambda_function.py", "handler.py", "app.py", "main.py", "index.mjs", "index.js", "handler.mjs", "handler.js", "app.js", "lambda_function.rb", "handler.rb", "bootstrap"]) {
    if (names.includes(n)) return n === "Cargo.toml" ? "src/main.rs" : n === "go.mod" ? (names.find((x) => !x.includes("/") && x.endsWith(".go")) ?? "main.go") : n;
  }
  for (const n of ["index.ts", "handler.ts", "app.ts"]) if (names.includes(n)) return n;
  const top = names.filter((n) => !n.includes("/"));
  const guess = top.find((n) => /\.(py|m?js|cjs|rb|go|ts)$/.test(n) && !n.endsWith(".d.ts"));
  if (!guess) throw Object.assign(new Error("No function file found: name it handler.py, index.mjs, index.ts, lambda_function.rb, main.go (or pass a file)"), { code: "INVALID_INPUT", remediation: "lizard fn deploy handler.py --json" });
  return guess!;
}

/** The handler (module.function) from the source, as Lambda names it. */
export function findHandler(lang: Lang, entry: string, text: string): string {
  const mod = entry.replace(/\.(py|m?js|cjs|rb|ts|mts|cts)$/, "");
  if (lang === "python") {
    const names = [...text.matchAll(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)/gm)].map((m) => m[1]);
    const fn = ["lambda_handler", "handler", "main"].find((n) => names.includes(n)) ?? names[0] ?? "lambda_handler";
    return `${mod}.${fn}`;
  }
  if (lang === "node") {
    const exported = [...text.matchAll(/export\s+(?:const|let|var|async\s+function|function)\s+([A-Za-z_$][\w$]*)/g), ...text.matchAll(/(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)].map((m) => m[1]);
    const fn = ["handler", "lambdaHandler", "main"].find((n) => exported.includes(n)) ?? exported[0] ?? "handler";
    return `${mod}.${fn}`;
  }
  if (lang === "ruby") {
    const names = [...text.matchAll(/^def\s+([a-z_]\w*)/gm)].map((m) => m[1]);
    return `${mod}.${["lambda_handler", "handler"].find((n) => names.includes(n)) ?? names[0] ?? "lambda_handler"}`;
  }
  return "bootstrap";
}
function hasNodeDeps(pkg: Buffer): boolean {
  try { return Object.keys(JSON.parse(pkg.toString("utf8")).dependencies ?? {}).length > 0; } catch { return false; }
}

// ---------------- zip (no dependency) ----------------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b: Buffer) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export function zipFiles(files: Source["files"]): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name), comp = zlib.deflateRawSync(f.data), crc = crc32(f.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(f.data.length, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(0x0314, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(f.data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE((((f.mode ?? (f.name === "bootstrap" ? 0o100755 : 0o100644)) << 16) >>> 0), 38); ch.writeUInt32LE(off, 42);
    central.push(ch, name);
    off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

// ---------------- platform calls ----------------
interface Account { accountId: string; region: string; endpoint: string }
const REGION_ALIASES: Record<string, string> = { us: "us-east-1", "us-east": "us-east-1", eu: "eu-west-lim-a", "eu-west": "eu-west-lim-a" };

async function regions(): Promise<string[]> {
  const r = await api.get<any>("/api/functions/regions").catch(() => null);
  const list: string[] = (Array.isArray(r) ? r : r?.regions ?? []).map((x: any) => (typeof x === "string" ? x : x.region ?? x.id)).filter(Boolean);
  return list.filter((x) => !x.startsWith("canary"));
}
async function resolveRegion(flag?: string): Promise<string> {
  const all = await regions();
  if (!flag) return all.includes("us-east-1") ? "us-east-1" : all[0] ?? "us-east-1";
  const r = REGION_ALIASES[flag] ?? flag;
  if (all.length && !all.includes(r)) fail(`Lizard Functions runs in ${all.join(", ")} (aliases: us, eu); not in ${flag}`, 3, "INVALID_INPUT");
  return r;
}
async function accounts(projectId: string): Promise<Account[]> {
  return api.get<Account[]>(`/api/functions/accounts?projectId=${encodeURIComponent(projectId)}`);
}
async function accountFor(projectId: string, region: string, create: boolean): Promise<Account | null> {
  const a = (await accounts(projectId)).find((x) => x.region === region);
  if (a || !create) return a ?? null;
  return api.post<Account>("/api/functions/accounts", { projectId, region, withKey: false });
}

/** One AWS API call as the account, through the platform (no AWS keys on this machine). */
async function aws<T = any>(acct: Account, method: string, p: string, body?: unknown, opts: { target?: string; headers?: Record<string, string> } = {}): Promise<{ data: T; headers: Headers; status: number }> {
  const headers: Record<string, string> = { ...clientHeaders(), ...(opts.headers ?? {}) };
  const tok = getRequestToken();
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (opts.target) headers["x-lizard-target"] = opts.target;
  const res = await fetch(`${getBaseURL()}/api/functions/accounts/${acct.accountId}/aws/${p.replace(/^\//, "")}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(900_000),
  });
  const text = await res.text();
  let data: any = undefined;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) {
    const msg = (data && (data.message || data.Message || data.error)) || text || res.statusText;
    throw new APIError(res.status, String(msg), String(data?.__type ?? data?.Type ?? ""), data);
  }
  return { data, headers: res.headers, status: res.status };
}
const fnPath = (name: string) => `2015-03-31/functions/${encodeURIComponent(name)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getFn(acct: Account, name: string): Promise<any | null> {
  try { return (await aws(acct, "GET", fnPath(name))).data; }
  catch (e) { if (e instanceof APIError && e.status === 404) return null; throw e; }
}
async function waitReady(acct: Account, name: string, limitMs = 15 * 60_000, onTick?: (c: any) => void): Promise<any> {
  const end = Date.now() + limitMs;
  for (;;) {
    const f = (await getFn(acct, name))?.Configuration;
    if (f) {
      onTick?.(f);
      if (f.State === "Failed") throw new Error(f.StateReason || "the function failed to start");
      if (f.LastUpdateStatus === "Failed") throw new Error(f.LastUpdateStatusReason || "the update failed");
      if (f.State === "Active" && f.LastUpdateStatus !== "InProgress") return f;
    }
    if (Date.now() > end) throw new Error("timed out waiting for the function");
    await sleep(400);
  }
}
async function waitBuild(acct: Account, id: string, spinner: (s: string) => void): Promise<any> {
  const t0 = Date.now();
  for (;;) {
    const b = (await aws(acct, "GET", `lizard/builds/${id}`)).data;
    if (b.Status !== "InProgress") return b;
    spinner(`${b.Kind === "layer" ? "installing packages" : `building (${b.Language})`}… ${Math.round((Date.now() - t0) / 1000)}s`);
    await sleep(1000);
  }
}
type LogPage = { events?: any[]; nextToken?: string };

/**
 * FilterLogEvents from body.startTime through every page (it pages with nextToken, oldest
 * first), keeping the newest `keep` events: one page of a busy function holds only its
 * oldest lines.
 */
export async function filterLogEvents(page: (body: Record<string, unknown>) => Promise<LogPage>, body: Record<string, unknown>, keep = 1000, maxPages = 100): Promise<any[]> {
  let events: any[] = [];
  let nextToken: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const r = await page(nextToken ? { ...body, nextToken } : body);
    events = events.concat(r.events ?? []);
    if (events.length > keep) events = events.slice(-keep);
    if (!r.nextToken || r.nextToken === nextToken) break;
    nextToken = r.nextToken;
  }
  return events;
}

function parseEnv(list: string[] | undefined): Record<string, string> | undefined {
  if (!list?.length) return undefined;
  const out: Record<string, string> = {};
  for (const kv of list) { const i = kv.indexOf("="); if (i < 1) fail(`--env takes KEY=VALUE (got ${kv})`, 3, "INVALID_INPUT"); out[kv.slice(0, i)] = kv.slice(i + 1); }
  return out;
}
const splitList = (v?: string[] | string) => (Array.isArray(v) ? v : v ? [v] : []).flatMap((x) => x.split(/[,\s]+/)).map((x) => x.trim()).filter(Boolean);

const DEBUG = !!process.env.LIZARD_DEBUG_FN;
let tStart = Date.now();
function status(msg: string) {
  if (DEBUG) process.stderr.write(`[${((Date.now() - tStart) / 1000).toFixed(2)}s] ${msg}\n`); if (!isJSONMode() && process.stderr.isTTY) process.stderr.write(`\r\x1b[2K${chalk.dim(msg)}`); }
function statusDone() { if (!isJSONMode() && process.stderr.isTTY) process.stderr.write("\r\x1b[2K"); }

// ---------------- commands ----------------
export function registerFn(program: Command) {
  const fn = program.command("fn").alias("functions")
    .description("Lizard Functions (AWS Lambda-compatible): deploy, invoke, logs")
    .addHelpText("after", `
Examples:
  lizard fn deploy handler.py --packages requests       # create or update, install, wait, done
  lizard fn deploy ./scraper --url                       # a directory (requirements.txt / package.json / go.mod / Cargo.toml)
  echo 'def handler(e, c): return e' | lizard fn deploy - --name echo --runtime python3.13
  lizard fn deploy main.go --schedule "rate(5 minutes)"  # Go and Rust are compiled on Lizard
  lizard fn invoke scraper '{"url": "https://example.com"}'
  lizard fn logs scraper --since 10m
  lizard fn ls
  eval "$(lizard fn env)"                                # AWS SDK / CLI credentials and endpoint`);

  fn.command("deploy")
    .description("Create or update a function from a file, a directory or stdin (-): packages, build, start check, URL, schedule; waits until it is ready")
    .argument("[path]", "file, directory or - for stdin", ".")
    .option("--name <name>", "function name (default: from the file or directory)")
    .option("--runtime <runtime>", "e.g. python3.13, nodejs22.x, ruby3.3, provided.al2023 (default: from the source)")
    .option("--handler <handler>", "e.g. app.handler (default: found in the source)")
    .option("--packages <list...>", "libraries, e.g. requests numpy==2.1.3 (comma or space separated; '' removes them). Default: a requirements.txt / package.json in the source, else what the imports need")
    .option("--no-infer", "don't install packages from the imports when none are declared")
    .option("--env <KEY=VALUE...>", "environment variables")
    .option("--memory <mb>", "memory in MB", (v) => parseInt(v, 10))
    .option("--timeout <seconds>", "timeout in seconds", (v) => parseInt(v, 10))
    .option("--url", "give it a public HTTPS URL (default: on for handlers that read HTTP events)")
    .option("--no-url", "no URL")
    .option("--auth <mode>", "URL access: none (public, default) or key (requests must be signed with an access key)")
    .option("--schedule <when>", 'run it on a schedule: "every hour", "daily at 09:00", "*/5 * * * *", rate(...) or cron(...); "off" removes it')
    .option("--test [event]", "after deploying, call it with this event (default {} / GET / for URL functions) and fail if it errors")
    .option("--no-check", "skip the start check (the new code takes traffic without being started first)")
    .option("--region <region>", "us-east-1 (us) or eu-west-lim-a (eu)")
    .option("--project <id>", "project (default: the linked one)")
    .action(async (p: string, o: any) => {
      const t0 = Date.now(); tStart = t0;
      const stdin = p === "-" ? fs.readFileSync(0, "utf8") : undefined;
      if (p !== "-" && !fs.existsSync(p)) failEnv({ code: "INVALID_INPUT", error: `${p} does not exist`, remediation: "lizard fn deploy <file or directory> --json" }, 3);
      if (stdin !== undefined && !o.name) failEnv({ code: "INVALID_INPUT", error: "--name is required with stdin", remediation: "echo '...' | lizard fn deploy - --name <name> --runtime python3.13 --json" }, 3);
      let src: Source;
      try { src = detectSource(p, { runtime: o.runtime, handler: o.handler, stdin }); }
      catch (e: any) { failEnv({ code: e.code || "INVALID_INPUT", error: e.message, remediation: e.remediation || "lizard fn deploy <path> --runtime python3.13 --json" }, 3); }
      const name: string = o.name ?? defaultName(p, src!);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) failEnv({ code: "INVALID_INPUT", error: `Function name ${name}: letters, numbers, hyphens and underscores, up to 64`, remediation: `lizard fn deploy ${p} --name my-function --json` }, 3);
      const runtime = o.runtime && !/^(go|rust)$/.test(o.runtime) ? o.runtime : DEFAULT_RUNTIME[src!.lang];
      const { projectId } = await resolveProjectScope(o.project);
      const region = await resolveRegion(o.region);
      status(`account in ${region}…`);
      const acct = (await accountFor(projectId, region, true))!;
      const body: Record<string, unknown> = { ZipFile: zipFiles(src!.files).toString("base64"), Runtime: runtime, Handler: src!.handler };
      if (o.packages !== undefined) body.Packages = splitList(o.packages);
      if (o.infer === false) body.Infer = false;
      if (o.check === false) body.Check = false;
      if (o.memory) body.MemorySize = o.memory;
      if (o.timeout) body.Timeout = o.timeout;
      const env = parseEnv(o.env);
      if (env) body.Environment = { Variables: env };
      // --url / --no-url / default: "auto" (the service decides from the handler).
      if (process.argv.includes("--no-url")) body.Url = false; else if (process.argv.includes("--url")) body.Url = true;
      if (o.auth) {
        if (!["none", "key", "public", "iam"].includes(o.auth)) failEnv({ code: "INVALID_INPUT", error: "--auth is none or key", remediation: `lizard fn deploy ${p} --auth key --json` }, 3);
        body.UrlAuth = ["key", "iam"].includes(o.auth) ? "AWS_IAM" : "NONE";
        if (!body.Url) body.Url = true;
      }
      if (o.schedule !== undefined) body.Schedule = /^(off|none|no)$/i.test(o.schedule) ? "" : o.schedule;

      status("deploying…");
      let start;
      try { start = (await aws(acct, "POST", `lizard/functions/${encodeURIComponent(name)}/deploy`, body)).data; }
      catch (e) {
        if (e instanceof APIError && e.status === 400) failEnv({ code: /schedule/i.test(e.message) ? "INVALID_SCHEDULE" : "INVALID_INPUT", error: e.message, remediation: /schedule/i.test(e.message) ? `lizard fn deploy ${p} --schedule "every hour" --json` : `lizard fn deploy ${p} --json` }, 3);
        if (e instanceof APIError && e.status === 409) failEnv({ code: "BUSY", error: e.message, remediation: `lizard fn deploy ${p} --json` }, 1);
        throw e;
      }
      let d: any;
      const end = Date.now() + 20 * 60_000;
      for (;;) {
        d = (await aws(acct, "GET", `lizard/deploys/${start.deployId}`)).data;
        if (d.status !== "deploying") break;
        status({ prepare: "preparing…", build: "building…", packages: "installing packages…", check: "starting the new code…" }[d.phase as string] ?? "deploying…");
        if (Date.now() > end) failEnv({ code: "TIMEOUT", error: "The deploy did not finish in 20 minutes", remediation: `lizard fn deploy ${p} --json` }, 4);
        await sleep(500);
      }
      statusDone();
      const where = o.region ? ` --region ${region}` : "";
      if (d.status !== "ready") {
        failEnv({ ...d, phase: d.phase, remediation: remediationFor(d, p, src!, o), next: undefined }, 1);
      }

      // --test: call it now (a URL function gets a GET / unless an event is given).
      let test: any = null;
      if (o.test !== undefined) {
        status("testing…");
        if (d.url?.value && o.test === true) {
          const r = await fetch(d.url.value, { signal: AbortSignal.timeout(60_000) }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) } as any));
          const text = await r.text();
          test = { kind: "http", request: "GET /", status: r.status, ok: r.status > 0 && r.status < 500, body: text.slice(0, 2000) };
        } else {
          let ev: unknown = {};
          if (typeof o.test === "string") { try { ev = JSON.parse(o.test); } catch { failEnv({ code: "INVALID_INPUT", error: "--test takes event JSON", remediation: `lizard fn deploy ${p} --test '{}' --json` }, 3); } }
          const r = await aws(acct, "POST", `${fnPath(name)}/invocations`, ev, { headers: { "x-amz-log-type": "Tail" } });
          const err = r.headers.get("x-amz-function-error");
          const tail = r.headers.get("x-amz-log-result");
          test = { kind: "invoke", ok: !err, error: err || undefined, result: r.data ?? null, logTail: tail ? Buffer.from(tail, "base64").toString("utf8").slice(-3000) : undefined };
        }
        statusDone();
        if (!test.ok) failEnv({ schemaVersion: 1, status: "failed", phase: "test", code: "TEST_FAILED", name, region, version: d.version,
          error: test.kind === "http" ? `GET / answered ${test.status}` : `The test invocation raised ${test.error}`, test, remediation: `lizard fn logs ${name}${where} --since 5m --json`,
          serving: { version: d.version, unchanged: false } }, 1);
      }

      const next = [
        d.schedule ? { label: "run the schedule now", command: `lizard fn invoke ${name}${where} --as-schedule --json` } : { label: "call it", command: `lizard fn invoke ${name}${where} '{}' --json` },
        ...(d.url?.value ? [{ label: "call the URL", command: `curl -s ${d.url.value}` }] : []),
        { label: "logs", command: `lizard fn logs ${name}${where} --since 5m --json` },
      ];
      const out = { schemaVersion: 1, status: "ready", name, region, version: d.version, created: d.created, changed: d.changed, runtime: d.runtime, handler: d.handler, language: d.language,
        packages: d.packages, check: d.check, test, url: d.url ?? null, schedule: d.schedule ?? null, seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), next };
      if (isJSONMode()) return printJSON(out);
      const pk = d.packages ?? {};
      const resolved = pk.resolved ? Object.entries(pk.resolved).map(([k, v]) => `${k} ${v}`).join(", ") : (pk.requested ?? []).join(", ");
      const srcLabel = { file: "from the dependency file", flag: "from --packages", imports: "from the imports", none: "" }[pk.source as string] ?? "";
      if (pk.source !== "none" && resolved) console.log(`${chalk.dim("Packages ")} ${resolved}   ${chalk.dim(`(${srcLabel}${pk.cache === "hit" ? ", cached" : pk.installSeconds ? `, installed in ${pk.installSeconds}s` : ""})`)}`);
      console.log(`${chalk.green(d.created ? "Created " : d.changed?.length ? "Updated " : "Unchanged")} ${chalk.bold(name)} in ${region} · ${d.runtime} · ${d.handler} · version ${d.version} · ${out.seconds}s`);
      if (d.check?.kind === "start") console.log(`${chalk.dim("Checked  ")} module loads and handler found${d.check.coldStartMs ? ` (cold start ${d.check.coldStartMs} ms)` : ""}`);
      if (test) console.log(`${chalk.dim("Tested   ")} ${test.kind === "http" ? `GET / -> ${test.status}` : "invoked, no error"}`);
      if (d.url?.value) console.log(`${chalk.dim("URL      ")} ${chalk.cyan(d.url.value)}   ${d.url.auth === "none" ? "public  (--auth key to require a key)" : "requires a signed request"}`);
      if (d.schedule) console.log(`${chalk.dim("Schedule ")} ${d.schedule.input !== d.schedule.expression ? `${d.schedule.input} = ` : ""}${d.schedule.expression} ${d.schedule.timezone} · next ${d.schedule.nextRuns?.[0] ?? "-"}`);
      console.log(`${chalk.dim("Next     ")} ${next.map((n) => n.command).join("\n          ")}`);
    });

  fn.command("invoke")
    .description("Call a function and print its result (and its log with --logs)")
    .argument("<name>")
    .argument("[event]", "event JSON (default {}; - reads stdin)", "{}")
    .option("--logs", "print the invocation's log")
    .option("--async", "queue it (InvocationType Event) and return at once")
    .option("--as-schedule", "send the event its schedule sends (run a scheduled job now)")
    .option("--region <region>").option("--project <id>")
    .action(async (name: string, event: string, o: any) => {
      const acct = await existingAccount(o, name);
      const body = event === "-" ? fs.readFileSync(0, "utf8") : event;
      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch { fail("The event must be JSON", 3, "INVALID_INPUT"); }
      if (o.asSchedule) {
        // EventBridge Scheduler's event for a function, as `lizard fn deploy --schedule` sets it.
        const s = await aws(acct, "GET", `schedules/${encodeURIComponent(name)}`).catch(() => null);
        let input: any = { source: "lizard.schedule", "detail-type": "Scheduled Event", detail: {} };
        try { if (s?.data?.Target?.Input) input = JSON.parse(s.data.Target.Input); } catch { /* default */ }
        parsed = { ...input, time: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), id: crypto.randomUUID() };
      }
      const r = await aws(acct, "POST", `${fnPath(name)}/invocations`, parsed, { headers: { "x-amz-log-type": "Tail", ...(o.async ? { "x-amz-invocation-type": "Event" } : {}) } });
      const err = r.headers.get("x-amz-function-error");
      const tail = r.headers.get("x-amz-log-result");
      const logs = tail ? Buffer.from(tail, "base64").toString("utf8") : "";
      if (isJSONMode()) { if (err) process.exitCode = EXIT.FAILED; return printJSON({ status: o.async ? "queued" : err ? "error" : "ok", error: err || undefined, result: r.data ?? null, logs: o.logs ? logs : undefined }); }
      if (o.logs && logs) process.stderr.write(chalk.dim(logs.endsWith("\n") ? logs : logs + "\n"));
      if (o.async) return success("Queued");
      process.stdout.write((typeof r.data === "string" ? r.data : JSON.stringify(r.data ?? null, null, 2)) + "\n");
      if (err) { process.stderr.write(chalk.red(`Function error (${err})\n`)); if (!o.logs && logs) process.stderr.write(chalk.dim(logs)); process.exitCode = 1; }
    });

  fn.command("logs")
    .description("A function's logs (CloudWatch Logs format)")
    .argument("<name>")
    .option("--since <duration>", "e.g. 10m, 2h, 1d", "1h")
    .option("-f, --follow", "keep printing new lines")
    .option("--region <region>").option("--project <id>")
    .action(async (name: string, o: any) => {
      const acct = await existingAccount(o, name);
      let start = Date.now() - parseDuration(o.since);
      const seen = new Set<string>();
      for (;;) {
        const all = await filterLogEvents((body) => aws<any>(acct, "POST", "", body, { target: "Logs_20140328.FilterLogEvents" }).then((r) => r.data).catch((e) => {
          if (e instanceof APIError && (e.status === 400 || e.status === 404)) return { events: [] }; throw e; }),
        { logGroupName: `/aws/lambda/${name}`, startTime: start, limit: 1000 });
        const events = all.filter((e: any) => !seen.has(e.eventId ?? `${e.timestamp}${e.message}`));
        if (isJSONMode() && !o.follow) return printJSON(events);
        for (const e of events) {
          seen.add(e.eventId ?? `${e.timestamp}${e.message}`);
          if (isJSONMode()) printJSON(e);
          else process.stdout.write(`${chalk.dim(new Date(e.timestamp).toISOString())} ${e.message}${String(e.message).endsWith("\n") ? "" : "\n"}`);
          start = Math.max(start, e.timestamp);
        }
        if (!o.follow) return;
        await sleep(2000);
      }
    });

  fn.command("ls").alias("list")
    .description("Functions of the project, in every region")
    .option("--project <id>")
    .action(async (o: any) => {
      const { projectId } = await resolveProjectScope(o.project);
      const rows: any[] = [];
      for (const a of await accounts(projectId)) {
        const r = await aws<any>(a, "GET", "2015-03-31/functions/?MaxItems=200").catch(() => ({ data: { Functions: [] } }));
        for (const f of r.data.Functions ?? []) rows.push({ name: f.FunctionName, region: a.region, runtime: f.Runtime ?? f.PackageType, state: f.State ?? "Active", memory: f.MemorySize, modified: f.LastModified });
      }
      if (isJSONMode()) return printJSON(rows);
      if (!rows.length) return info("No functions yet: lizard fn deploy handler.py");
      table(["NAME", "REGION", "RUNTIME", "STATE", "MEMORY", "MODIFIED"], rows.map((r) => [r.name, r.region, r.runtime, r.state, `${r.memory} MB`, String(r.modified).slice(0, 19)]));
    });

  fn.command("rm").alias("delete")
    .description("Delete a function (and its schedule)")
    .argument("<name>")
    .option("--region <region>").option("--project <id>")
    .action(async (name: string, o: any) => {
      const acct = await existingAccount(o, name);
      await aws(acct, "DELETE", `schedules/${encodeURIComponent(name)}`).catch(() => {});
      await aws(acct, "DELETE", fnPath(name));
      if (isJSONMode()) return printJSON({ deleted: name, region: acct.region });
      success(`Deleted ${name} (${acct.region})`);
    });

  fn.command("env")
    .description("Print AWS credentials and endpoints for the project's functions (for the AWS SDKs / CLI): eval \"$(lizard fn env)\"")
    .option("--new", "create a new access key instead of reusing this machine's")
    .option("--region <region>").option("--project <id>")
    .action(async (o: any) => {
      const { projectId } = await resolveProjectScope(o.project);
      const region = await resolveRegion(o.region);
      await accountFor(projectId, region, true);
      // One key per project on this machine, reused (eval'd in a shell profile, a key per run
      // would pile up); kept only while the project still lists it.
      const file = path.join(os.homedir(), ".lizard", "functions-keys.json");
      let saved: Record<string, { accessKeyId: string; secretAccessKey: string; endpoints: Record<string, string> }> = {};
      try { saved = JSON.parse(fs.readFileSync(file, "utf8")); } catch { saved = {}; }
      let k = o.new ? null : saved[projectId] ?? null;
      if (k) {
        const live = await api.get<any>(`/api/functions/projects/${encodeURIComponent(projectId)}/keys`).catch(() => null);
        if (!live?.keys?.some((x: any) => x.accessKeyId === k!.accessKeyId)) k = null;
        else k.endpoints = live.endpoints ?? k.endpoints;
      }
      let created = false;
      if (!k) {
        k = await api.post<any>(`/api/functions/projects/${encodeURIComponent(projectId)}/keys`);
        saved[projectId] = { accessKeyId: k!.accessKeyId, secretAccessKey: k!.secretAccessKey, endpoints: k!.endpoints };
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(saved, null, 2), { mode: 0o600 });
        created = true;
      }
      const ep = k!.endpoints?.[region];
      if (!ep) fail(`No Functions endpoint for ${region}`, 1);
      const sh = (v: string) => `'${String(v).replace(/'/g, "'\\''")}'`;
      // Shell exports by default even when stdout is a pipe: `eval "$(lizard fn env)"` is the point.
      if (process.argv.includes("--json")) return printJSON({ AWS_ACCESS_KEY_ID: k!.accessKeyId, AWS_SECRET_ACCESS_KEY: k!.secretAccessKey, AWS_REGION: region, AWS_ENDPOINT_URL_LAMBDA: ep, endpoints: k!.endpoints, created });
      const vars: [string, string][] = [["AWS_ACCESS_KEY_ID", k!.accessKeyId], ["AWS_SECRET_ACCESS_KEY", k!.secretAccessKey], ["AWS_REGION", region], ["AWS_DEFAULT_REGION", region],
        ...["LAMBDA", "SQS", "SCHEDULER", "EVENTBRIDGE", "CLOUDWATCH_LOGS"].map((s2) => [`AWS_ENDPOINT_URL_${s2}`, ep] as [string, string])];
      process.stdout.write(vars.map(([n, v]) => `export ${n}=${sh(v)}`).join("\n") + "\n");
      if (created && process.stderr.isTTY) warn(`Created an access key for this project (saved in ${file}; Access keys in the dashboard lists and deletes keys).`);
    });
}

// One table of exit codes for the whole CLI: 0 ok, 1 build/check/test failure, 2 authentication,
// 3 invalid input or not found, 4 timeout.
export const EXIT = { OK: 0, FAILED: 1, AUTH: 2, INVALID: 3, TIMEOUT: 4 } as const;

/** A failure for people and agents: stdout empty, one JSON envelope on stderr (--json / no TTY), or readable text. */
function failEnv(e: Record<string, any>, exit: number): never {
  statusDone();
  const env: Record<string, any> = { schemaVersion: 1, status: "failed", ...e };
  if (wantsSupportHint({ code: env.code, exitCode: exit })) env.support = SUPPORT_HINT;
  for (const k of Object.keys(env)) if (env[k] === undefined || k === "deployId" || k === "log" || k === "startedAt" || k === "endedAt") delete (env as any)[k];
  if (isJSONMode()) process.stderr.write(JSON.stringify(env, null, 2) + "\n");
  else {
    process.stderr.write(chalk.red(`Error (${env.code}): ${env.error}\n`));
    if (env.serving?.unchanged) process.stderr.write(chalk.dim(`Version ${env.serving.version} is still serving: nothing changed.\n`));
    if (env.logTail) process.stderr.write(chalk.dim(String(env.logTail).trim().split("\n").slice(-12).join("\n") + "\n"));
    if (env.remediation) process.stderr.write(`Fix: ${chalk.cyan(env.remediation)}\n`);
    if (env.support) process.stderr.write(chalk.dim(env.support) + "\n");
  }
  process.exit(exit);
}

/** The exact command that fixes a failed deploy (every one is a command the CLI's tests run). */
function remediationFor(d: any, p: string, src: Source, o: any): string {
  const base = `lizard fn deploy ${p}${o.name ? ` --name ${o.name}` : ""}${o.region ? ` --region ${o.region}` : ""}`;
  const have: string[] = d.packages?.requested ?? splitList(o.packages);
  switch (d.code) {
    case "IMPORT_ERROR": return d.missing?.length ? `${base} --packages ${[...new Set([...have, ...d.missing])].join(",")} --json` : `${base} --json   # fix the error in the log, then deploy again`;
    case "HANDLER_NOT_FOUND": return d.candidates?.length ? `${base} --handler ${d.candidates[0]} --json` : `${base} --handler <module>.<function> --json`;
    case "PACKAGES_CONFLICT": return `${base} --json   # list packages in ${d.packages?.file ?? "the dependency file"} only (drop --packages)`;
    case "AMBIGUOUS_IMPORT": return `${base} --packages <the package you need, e.g. ${String(d.ambiguous?.[0]?.choices ?? "").split(",")[0].trim()}> --json`;
    case "BUILD_FAILED": return d.packages?.notFound ? `${base} --packages ${have.filter((x) => x !== d.packages.notFound).join(",") || "''"} --json   # ${d.packages.notFound} does not exist` : `${base} --json   # fix the build error in logTail`;
    case "INVALID_SCHEDULE": return `${base} --schedule "every hour" --json`;
    default: return `${base} --json`;
  }
}

function defaultName(p: string, src: Source): string {
  const base = p === "." ? path.basename(process.cwd()) : fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.basename(path.resolve(p)) : path.basename(p).replace(/\.[^.]+$/, "");
  const n = (["handler", "lambda_function", "index", "main", "app", "bootstrap"].includes(base) ? path.basename(path.resolve(path.dirname(p === "." ? "./x" : p))) : base)
    .replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return n || `fn-${src.lang}`;
}

/** The region holding the function: --region, or the one region where it exists. */
async function existingAccount(o: any, name: string): Promise<Account> {
  const { projectId } = await resolveProjectScope(o.project);
  const all = await accounts(projectId);
  if (o.region) {
    const region = await resolveRegion(o.region);
    const a = all.find((x) => x.region === region);
    if (!a) fail(`No functions in ${region} for this project`, 3, "NOT_FOUND");
    return a!;
  }
  const holding: Account[] = [];
  for (const a of all) if (await getFn(a, name).catch(() => null)) holding.push(a);
  if (!holding.length) fail(`Function ${name} not found (lizard fn ls)`, 3, "NOT_FOUND");
  if (holding.length > 1) fail(`${name} exists in ${holding.map((a) => a.region).join(" and ")}: pass --region`, 3, "REGION_REQUIRED");
  return holding[0];
}

function parseDuration(s: string): number {
  const m = String(s).match(/^(\d+)\s*(s|m|h|d)?$/);
  if (!m) fail(`--since takes e.g. 30s, 10m, 2h, 1d (got ${s})`, 3, "INVALID_INPUT");
  return Number(m![1]) * ({ s: 1e3, m: 6e4, h: 36e5, d: 864e5 } as Record<string, number>)[m![2] ?? "m"];
}
