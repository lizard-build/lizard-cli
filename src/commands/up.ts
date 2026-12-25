import chalk from "chalk";
import ora from "../lib/spinner.js";
import { Command } from "commander";
import { execSync } from "child_process";
import { createTarball } from "../lib/archive.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { api, streamSSE, getBaseURL, clientHeaders, APIError, apiErrorFrom, isPaymentRequired, withScope, type ResourceScope } from "../lib/api.js";
import { updateProjectLink, DEFAULT_REGION } from "../lib/config.js";
import { resolveContext, getScope } from "../lib/resolve.js";
import { ensureLinked } from "./init.js";
import {
  success,
  info,
  warn,
  error,
  isJSONMode,
  isTTY,
  printJSON,
  statusColor,
} from "../lib/format.js";
import { termSafe } from "../lib/terminal.js";
import { isEnvFile, isSensitivePath, isTooBroadToUpload, loadLizardIgnore } from "../lib/upload-filter.js";

interface App {
  id: string;
  name: string;
  status: string;
  domain?: string;
  repoUrl?: string;
  branch?: string;
  sourceType?: string;
  /** In-flight operation (idle, building, deploying, restarting, failed); `status` is the live state. */
  deployStatus?: string;
  builds?: Array<{ id: string; status: string }>;
}

/**
 * Builds the `up` command:
 *   - upload local code (or `[path]`) as a tarball
 *   - target a service via --service / linked / first-in-project
 *   - --ci streams build logs only and exits when build finishes
 *   - --detach returns immediately after upload
 */
export function registerUp(program: Command) {
  const up = program
    .command("up")
    .description("Upload and deploy code to Lizard")
    .argument("[path]", "Path to deploy (default: current directory)")
    .option("-d, --detach", "Don't attach to the log stream")
    .option("-c, --ci", "Stream build logs only, exit on completion")
    .option("-s, --service <name>", "Service to deploy to (defaults to linked)")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .option("--no-gitignore", "Don't ignore paths from .gitignore")
    .option("--region <code>", `Region to create the service in (default ${DEFAULT_REGION}; new services only)`)
    .option("--build-command <cmd>", "Build command to run (e.g. 'npm run build')")
    .option("--start-command <cmd>", "Start command to run (e.g. 'node dist/index.js')")
    .option("--pre-deploy-command <cmd>", "Pre-deploy command (e.g. 'node dist/migrate.js')")
    .option("--port <number>", "Container port (default: 3000; 0 = worker mode, no HTTP listener)")
    .action(async (pathArg: string | undefined, opts, cmd) => {
      const merged = cmd.optsWithGlobals();
      const serviceFlag = merged.service ?? opts.service;
      const projectFlag = merged.project;
      const region: string | undefined = opts.region;

      // An unlinked folder goes to the default project (or --project, or init's questions)
      await ensureLinked({ projectName: projectFlag, useDefault: true });

      // Resolve target service: --service flag → linked → first-in-project → prompt-or-fail.
      // `--service <name>` that doesn't exist yet names the new service instead of failing:
      // agents (and people) reach for it to choose the name of a first deploy.
      let ctx: Awaited<ReturnType<typeof resolveContext>>;
      try {
        ctx = await resolveContext({ projectFlag, serviceFlag });
      } catch (e: any) {
        if (!serviceFlag || !/not found in project/.test(String(e?.message))) throw e;
        ctx = { ...(await resolveContext({ projectFlag })), service: undefined };
        info(chalk.dim(`Service ${serviceFlag} doesn't exist yet: creating it.`));
      }
      // A folder linked to an addon (`lizard add postgres` links it) must not send code there.
      if (ctx.service) {
        const services = await api.get<{ addons?: { id: string }[] }>(withScope(`/api/projects/${ctx.projectId}/services`, getScope(ctx)));
        if (services.addons?.some((a) => a.id === ctx.service!.id)) {
          if (serviceFlag) throw new Error(`${ctx.service.name} is a managed addon, not a service you deploy code to. Pass the app's --service.`);
          ctx = { ...ctx, service: undefined };
        }
      }
      const projectId = ctx.projectId;
      const scope = getScope(ctx);

      const targetPath = pathArg ? path.resolve(pathArg) : process.cwd();

      // `up` always uploads a local tarball. For redeploy of an existing
      // build without re-uploading, use `lizard redeploy`.
      await deployFromLocal({
        projectId,
        scope,
        targetPath,
        useGitignore: opts.gitignore !== false,
        serviceFlag,
        existingServiceId: ctx.service?.id,
        region,
        buildCommand: opts.buildCommand,
        startCommand: opts.startCommand,
        preDeployCommand: opts.preDeployCommand,
        // Use undefined check, not truthy — "0" is worker mode and must reach the server.
        port: opts.port !== undefined ? parseInt(opts.port, 10) : undefined,
        opts,
      });
    });

  // `lizard up status <id>` — show build/deploy status
  up
    .command("status")
    .argument("<id>", "App or deploy ID")
    .description("Show deployment status")
    .action(async (id: string) => {
      const app = await api.get<App>(`/api/apps/${id}`);
      if (isJSONMode()) {
        printJSON(app);
        return;
      }
      console.log(`${chalk.bold(app.name)}  ${statusColor(app.status)}`);
      if (app.domain) console.log(`  URL: ${chalk.cyan(`https://${app.domain}`)}`);
      if (app.builds?.length)
        console.log(`  Latest build: ${statusColor(app.builds[0].status)}`);
    });
}

// ── deploy strategies ────────────────────────────────────────────────────────

export async function deployFromLocal(args: {
  projectId: string;
  scope: ResourceScope;
  targetPath: string;
  buildCommand?: string;
  startCommand?: string;
  preDeployCommand?: string;
  port?: number;
  useGitignore: boolean;
  serviceFlag: string | undefined;
  existingServiceId: string | undefined;
  region: string | undefined;
  opts: any;
}) {
  const defaultName = args.serviceFlag || getDefaultAppName(args.targetPath);
  info(
    `${args.existingServiceId ? "Uploading" : "Creating service from"} ${chalk.dim(args.targetPath)}`,
  );

  let appName = args.serviceFlag || defaultName;
  if (!args.existingServiceId && !args.serviceFlag && isTTY()) {
    const nameInput = await prompt(`Service name [${defaultName}]: `);
    appName = nameInput || defaultName;
  }

  const { files, skipped, untrackedEnv } = getUploadFiles(args.targetPath, args.useGitignore);
  if (skipped.length) {
    warn(`Not uploading files that look like secrets: ${skipped.join(", ")}`);
    info(chalk.dim("  Set their values with `lizard secrets set` instead."));
  }
  if (untrackedEnv.length) {
    warn(
      `Uploading ${untrackedEnv.join(", ")}: not in git and not ignored. ` +
        "Add to .gitignore or .lizardignore to keep out of the upload, and use `lizard secrets set` for its values.",
    );
  }
  if (files.length === 0) {
    throw new Error(
      "No files to upload. Run from a directory with files, or pass a path: `lizard up <path>`.",
    );
  }
  info(chalk.dim(`  ${files.length} files selected`));

  const detectedPort = args.port === undefined ? detectLocalPort(args.targetPath) : undefined;
  if (detectedPort) info(`Detected port ${chalk.bold(detectedPort)} from Dockerfile`);

  const tarball = await createTarball(files, args.targetPath);
  info(chalk.dim(`  Tarball: ${(tarball.length / 1024 / 1024).toFixed(1)} MB`));

  const spinner = ora("Uploading...").start();
  let newApp: App & { buildId?: string };
  try {
    const resolvedPort = args.port ?? detectedPort;
    const qs = new URLSearchParams();
    // Only send port when explicitly given or detected — lets server keep the stored
    // containerPort on redeploy instead of overwriting it with the 3000 default.
    if (resolvedPort !== undefined) qs.set("port", String(resolvedPort));
    if (!args.existingServiceId) {
      qs.set("name", appName);
      // No --region: us-east-1, like sandbox create and add. Leaving it out let the
      // platform pick the region of whichever server answered, and DNS sends
      // European users to the EU one.
      qs.set("region", args.region || DEFAULT_REGION);
      // New services with no detected port default to 3000
      if (resolvedPort === undefined) qs.set("port", "3000");
    }
    if (args.existingServiceId) qs.set("appId", args.existingServiceId);
    if (args.buildCommand) qs.set("buildCommand", args.buildCommand);
    if (args.startCommand) qs.set("startCommand", args.startCommand);
    if (args.preDeployCommand) qs.set("preDeployCommand", args.preDeployCommand);
    if (args.scope.workspaceId) qs.set("workspaceId", args.scope.workspaceId);

    const url = `${getBaseURL()}/api/projects/${args.projectId}/apps/upload?${qs.toString()}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        // Without these the platform cannot tell `lizard up` from a folder
        // uploaded in the dashboard, and filed every CLI deploy as a dashboard one.
        ...clientHeaders(),
        "Content-Type": "application/octet-stream",
        Authorization: `Bearer ${(await import("../lib/auth.js")).getToken()}`,
      },
      body: tarball.buffer as ArrayBuffer,
    });
    if (!res.ok) {
      // Parse the JSON error envelope when present so structured failures
      // (e.g. the trashed-project write guard's 409) survive to the central
      // handler; fall back to raw text for non-JSON bodies.
      const text = await res.text();
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {}
      if (parsed && typeof parsed === "object") {
        const err = apiErrorFrom(res.status, res.statusText, parsed);
        // "Start Pro to deploy" is not an upload failure: print the platform's
        // sentence and its Billing link as they are.
        if (!isPaymentRequired(err)) err.message = `Upload failed (${res.status}): ${err.message}`;
        throw err;
      }
      throw new APIError(res.status, `Upload failed (${res.status}): ${text || res.statusText}`, "", null);
    }
    newApp = (await res.json()) as App & { buildId?: string };
    spinner.succeed(`Service ${chalk.bold(newApp.name)} ${args.existingServiceId ? "updated" : "created"}`);
  } catch (err: any) {
    spinner.fail("Upload failed");
    throw err;
  }

  saveServiceToConfig(args.projectId, newApp.id, newApp.name);

  if (args.opts.detach) {
    isJSONMode()
      ? printJSON({ appId: newApp.id, version: 1, status: "deploying" })
      : success(`Deploy started  ${chalk.dim(`lizard up status ${newApp.id}`)}`);
    return;
  }
  await streamBuildLogs(newApp.id, args.opts.ci, newApp.buildId);
}

// ── helpers ──────────────────────────────────────────────────────────────────

function saveServiceToConfig(_projectId: string, serviceId: string, serviceName: string) {
  try {
    updateProjectLink({ serviceId, serviceName });
  } catch {}
}

function getDefaultAppName(cwd: string = process.cwd()): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    if (pkg.name) return pkg.name.replace(/^@[^/]+\//, "");
  } catch {}
  return path.basename(cwd);
}

interface UploadFiles {
  files: string[];
  /** Left out because they look like credentials (folder walk only). */
  skipped: string[];
  /** Untracked, not ignored .env files the git listing will upload. */
  untrackedEnv: string[];
}

const toPosix = (p: string) => p.split(path.sep).join("/");

export function getUploadFiles(cwd: string, useGitignore: boolean): UploadFiles {
  const ignored = loadLizardIgnore(cwd);
  if (useGitignore) {
    try {
      // `-z` outputs NUL-separated paths and disables git's default behaviour
      // of double-quoting names with unusual characters. Without it, a file
      // called `weird\nname.txt` would either get quoted (and never matched
      // by tar) or split the listing across newlines.
      const tracked = execSync("git ls-files -z", {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
      })
        .toString("utf8")
        .split("\0")
        .filter(Boolean);
      const untracked = execSync("git ls-files --others --exclude-standard -z", {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
      })
        .toString("utf8")
        .split("\0")
        .filter(Boolean);
      const files = [...new Set([...tracked, ...untracked])]
        .filter((f) => f !== ".lizard-git" && !f.startsWith(".lizard-git/"))
        .filter((f) => !ignored?.(f));
      const kept = new Set(files);
      const untrackedEnv = untracked.filter((f) => kept.has(f) && isEnvFile(path.posix.basename(f)));
      return { files, skipped: [], untrackedEnv };
    } catch {
      // fall through to manual collection
    }
  }
  if (isTooBroadToUpload(cwd)) {
    throw new Error(
      `Refusing to upload ${cwd}: it is your home folder or the file system root. ` +
        "Run `lizard up` from the project's folder, or pass it: `lizard up <path>`.",
    );
  }
  const skipped: string[] = [];
  const files = collectFilesManually(cwd, cwd, skipped, ignored);
  return { files, skipped, untrackedEnv: [] };
}

const EXCLUDE_DIRS = new Set([
  "node_modules",
  ".git",
  ".lizard-git", // a Lizard Git checkout's own state (and unpushed commits' contents)
  "dist",
  ".next",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  "coverage",
  ".turbo",
  ".vercel",
]);
const EXCLUDE_EXT = new Set([".pyc", ".pyo", ".log"]);
// Matched by full name — `path.extname(".DS_Store")` is "" (dotfile), so
// extension matching never catches these.
const EXCLUDE_FILES = new Set([".DS_Store"]);

function collectFilesManually(
  root: string,
  dir: string,
  skipped: string[],
  ignored: ((rel: string, isDir?: boolean) => boolean) | null,
): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    if (EXCLUDE_FILES.has(entry.name)) continue;
    if (EXCLUDE_EXT.has(path.extname(entry.name))) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full);
    const relPosix = toPosix(rel);
    const isDir = entry.isDirectory();
    if (ignored?.(relPosix, isDir)) continue;
    if (isSensitivePath(relPosix)) {
      skipped.push(isDir ? relPosix + "/" : relPosix);
      continue;
    }
    if (isDir) results.push(...collectFilesManually(root, full, skipped, ignored));
    else results.push(rel);
  }
  return results;
}


function detectLocalPort(dir: string): number | undefined {
  for (const name of ["Dockerfile", "dockerfile", "Dockerfile.production"]) {
    try {
      const text = fs.readFileSync(path.join(dir, name), "utf8");
      const match = text.match(/^EXPOSE\s+(\d+)/m);
      if (match) return parseInt(match[1], 10);
    } catch {}
  }
  return undefined;
}

function prompt(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export async function streamBuildLogs(appId: string, ciMode: boolean = false, knownBuildId?: string) {
  // Prefer the buildId returned by the upload/redeploy response — polling
  // builds[0] races against a still-running previous build and can attach
  // to the wrong one.
  let buildId: string | null = knownBuildId ?? null;
  if (!buildId) {
    const spinner = ora("Waiting for build...").start();
    for (let i = 0; i < 30; i++) {
      await sleep(2000);
      try {
        const app = await api.get<App>(`/api/apps/${appId}`);
        if (app.builds?.length) {
          const latest = app.builds[0];
          if (["building", "deploying", "running", "failed"].includes(latest.status)) {
            buildId = latest.id;
            break;
          }
        }
      } catch {}
    }
    spinner.stop();
  }
  if (!buildId) {
    info(chalk.dim("No build found. Check `lizard up status <id>`."));
    return;
  }
  info(chalk.dim("Streaming build logs...\n"));

  // Stream with auto-reconnect — connections can drop mid-build (Cloudflare
  // idle timeout, network blips). Reconnect until the build itself reports
  // a terminal status, with a hard cap so we don't loop forever.
  const deadline = Date.now() + 15 * 60 * 1000; // 15 min max
  let buildFailed = false;
  // Log characters already shown: every connection replays the build's log from the start
  // (it only grows), so a reconnect skips what was printed before.
  let shown = 0;
  let over = false;
  while (Date.now() < deadline) {
    let ended = false;
    let received = 0;
    try {
      await streamSSE(`/api/builds/${buildId}/logs`, (event, data) => {
        if (event === "done" || event === "error") {
          ended = true;
          if (event === "error") {
            buildFailed = true;
            emitBuildError(data);
          }
          else emitBuildDone();
          return false;
        }
        let text: unknown = data;
        try { text = JSON.parse(data); } catch {}
        if (typeof text !== "string") { emitBuildLine(data); return true; }
        const start = received;
        received += text.length;
        if (received <= shown) return true;
        const fresh = start < shown ? text.slice(shown - start) : text;
        shown = received;
        emitBuildLine(JSON.stringify(fresh));
        return true;
      });
    } catch {}
    if (ended) { over = true; break; }

    // The stream ended without the build's result: a dropped connection, or the server's
    // 10-minute cap on one stream. Reconnect until the build itself is over.
    try {
      const build = await api.get<{ status: string }>(`/api/builds/${buildId}`);
      if (build.status === "failed") buildFailed = true;
      if (build.status === "done" || build.status === "failed" || build.status === "cancelled") { over = true; break; }
    } catch {}

    await sleep(2000);
  }

  if (buildFailed) {
    process.exitCode = 1;
    return;
  }
  if (ciMode) return;

  const app = await api.get<App>(`/api/apps/${appId}`);
  // An app that already ran keeps status "running" (its previous version) while a new build
  // is still going or after its deploy failed: deployStatus says which.
  const deploying = !over || app.deployStatus === "building" || app.deployStatus === "deploying";
  if (app.status === "running" && !deploying && app.deployStatus !== "failed") {
    if (isJSONMode()) {
      process.stdout.write(
        JSON.stringify({
          event: "deployed",
          status: "running",
          url: app.domain ? `https://${app.domain}` : null,
        }) + "\n",
      );
    } else {
      success(`Deployed! ${app.domain ? chalk.cyan(`https://${app.domain}`) : ""}`);
    }
  } else if (app.status === "failed" || app.deployStatus === "failed") {
    process.exitCode = 1;
    if (isJSONMode()) {
      process.stdout.write(
        JSON.stringify({ event: "failed", status: "failed" }) + "\n",
      );
    } else {
      error("Deploy failed. Check logs with `lizard logs --build`");
    }
  } else if (app.status === "deploying" || deploying) {
    if (isJSONMode()) {
      process.stdout.write(
        JSON.stringify({ event: "deploying", status: "deploying" }) + "\n",
      );
    } else {
      info(chalk.dim("Still deploying... check status with `lizard ps`"));
    }
  }
}

// ── build stream emitters ────────────────────────────────────────────────────

function emitBuildLine(data: string) {
  let parsed: any;
  try {
    parsed = JSON.parse(data);
  } catch {
    parsed = { line: data };
  }
  if (typeof parsed === "string") parsed = { line: parsed };
  const line = parsed.line ?? parsed.message ?? "";

  if (isJSONMode()) {
    process.stdout.write(
      JSON.stringify({ event: "log", line, ...stripLine(parsed) }) + "\n",
    );
    return;
  }
  const out = termSafe(line || data, { keepColors: true });
  process.stdout.write(out + "\n");
}

function stripLine(obj: any): Record<string, unknown> {
  const { line: _l, message: _m, ...rest } = obj;
  return rest;
}

function emitBuildDone() {
  if (isJSONMode()) {
    process.stdout.write(JSON.stringify({ event: "done" }) + "\n");
  } else {
    success("Build complete");
  }
}

function emitBuildError(data: string) {
  if (isJSONMode()) {
    process.stdout.write(
      JSON.stringify({ event: "error", message: data }) + "\n",
    );
  } else {
    error(`Build failed: ${data}`);
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
