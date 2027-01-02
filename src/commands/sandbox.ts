import chalk from "chalk";
import ora from "../lib/spinner.js";
import fs from "node:fs";
import * as https from "node:https";
import * as http from "node:http";
import * as p from "@clack/prompts";
import { Command, Option } from "commander";
import open from "open";
import { api, APIError, getBaseURL, getRawBytes, apiErrorFrom, clientHeaders, getRequestToken, withQuery, withScope, type ResourceScope } from "../lib/api.js";
import { getToken } from "../lib/auth.js";
import { resolveProjectScope } from "../lib/resolve.js";
import { getProjectLink, resolveProjectId, looksLikeId, DEFAULT_REGION } from "../lib/config.js";
import { resolveVolume } from "../lib/volume.js";
import { sandboxShell } from "./sandbox-ssh.js";
import { startVncTunnel, vncTarget } from "./sandbox-vnc.js";
import { registerSandboxAgentCommands } from "./agents.js";
import { registerSandboxEnvironmentCommands } from "./sandbox-environments.js";
import { AGENTS_HELP, AGENTS_OPTION, parseAgents } from "../lib/agent-choice.js";
import { registerSandboxScheduleCommands, addCreateScheduleOptions, createScheduleBody, scheduleNewSandbox, scheduleLine } from "./sandbox-schedules.js";
import { success, info, warn, error, isJSONMode, printJSON, table, statusColor, timeAgo, isTTY, exitWhenWritten } from "../lib/format.js";

// Templates are per-region rows in sandbox_templates, not a constant. Hardcoding them
// here meant a template that was built, registered and sitting warm in every region was
// still rejected before a request was ever sent — codex and interpreter both were. The
// server validates against the region's actual list and answers with what IS available,
// so let it.
const TEMPLATE_HINT = "base, interpreter, codex, claude, desktop, t3os";

// The six machines a sandbox can be, each priced per hour, billed per second by the server. The
// platform rejects anything else, so the CLI offers exactly these. Mini has no warm pool, so it
// starts only from templates with a disk-only build (MINI_TEMPLATES); Nano (half a vCPU: 1 vCPU
// held to 50% of a core) only from NANO_TEMPLATES. The server answers SANDBOX_SIZE_NOT_ALLOWED
// for any other template. Big (16 vCPU) likewise boots only from a disk-only build, and needs a
// paid account (the trial runs up to 4 vCPU per sandbox).
const SANDBOX_SIZES = ["nano", "mini", "small", "medium", "large", "big"] as const;
const SIZE_HINT = "nano 0.5 vCPU/1 GB RAM/5 GB disk, mini 1/2/10, small 2/4/20, medium 4/8/40, large 8/16/80, big 16/32/120";
const MINI_TEMPLATES = "base, claude, codex and interpreter";
const NANO_TEMPLATES = "base, claude and codex";

interface SandboxRecord {
  sandboxId: string;
  id: string;
  template: string;
  status: string;
  region: string;
  cpus: number;
  memoryMb: number;
  /** null for sandboxes from a saved snapshot, or from before sizes existed. */
  size?: string | null;
  /** Flat USD/hour; null when the sandbox is billed by measured usage. */
  pricePerHour?: number | null;
  /** false: created with no internet (--no-internet). Absent from older platforms. */
  internetAccess?: boolean;
  /** With no internet: what is still reachable (--allow-host). */
  allowedHosts?: string[];
  /** The sandbox's proxy without its password (--proxy, `sandbox proxy`); null: none. Absent from older platforms. */
  proxy?: string | null;
  guestIp?: string;
  startedAt: number | string;
  endAt?: number | string;
  expiresAt?: number | string;
  /** What the end of the lifetime does: "delete" or "pause" (--on-timeout). Absent from older platforms. */
  onTimeout?: "delete" | "pause";
  /** Paused (files kept) after this long idle (--idle-timeout); null/absent = never. */
  idleTimeoutMs?: number | null;
  projectId?: string | null;
  /** Set by the platform when nothing named a project and it used the account's default. */
  projectName?: string;
  projectDefaulted?: boolean;
  /** Only when created with --with-token: whether the sandbox's own key is in its ~/.lizard/config.json. Absent from older platforms. */
  sessionKey?: boolean;
  /** Only when created with --repo. */
  repo?: { fullName: string; path: string | null; status: "cloned" | "cloning" | "failed"; error?: string; readOnly?: boolean; manageUrl?: string };
  /** Started from a snapshot at another size: the size the snapshot was taken at. */
  snapshotSize?: string;
  /** Started from a snapshot that had to keep its own size although another was asked: why. */
  sizeNotChanged?: string;
}

/** After a start from a snapshot with --size: say when the sandbox did not get that size. A files-only
 *  snapshot restores at any size; one saved with memory, or taken before 2026-11-11, keeps its own; an older platform keeps every snapshot's size. */
function snapshotSizeNote(sandbox: SandboxRecord, asked: string | undefined): void {
  if (!asked || sandbox.size === asked) return;
  info(chalk.yellow(`  Started at ${sandbox.size ?? "the snapshot's size"}, not ${asked}: ${sandbox.sizeNotChanged ?? "this region's platform restores a snapshot only at the size it was taken at"}`));
}

function parseIntOption(v: string): number {
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < 1 || n > 65535) {
    throw new Error("Port must be an integer between 1 and 65535");
  }
  return n;
}

const MAX_FORK_COUNT = 100;

/** One entry per requested copy, in order: the new sandbox, or why it could not start. */
interface ForkResult {
  sandbox?: SandboxRecord & { forkedFrom?: string };
  error?: string;
}

function parseForkCount(value: string): number {
  const count = Number(value);
  if (!/^\d+$/.test(value) || count < 1 || count > MAX_FORK_COUNT) {
    throw new Error(`Count must be an integer from 1 to ${MAX_FORK_COUNT}`);
  }
  return count;
}

// The platform reads 0 (or nothing) as "the source's lifetime", so 0 can't mean "no limit" here
// the way it does at create: refuse it rather than quietly give the copies something else.
function parseForkTimeout(value: string): number {
  const timeout = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 2_147_483_647) {
    throw new Error("Timeout must be an integer from 1000 to 2147483647 milliseconds; leave it out to keep the source's lifetime");
  }
  return timeout;
}

function parseTimeoutOption(value: string): number {
  // Milliseconds, or a duration as the schedule options take them: 90s, 20m, 2h, 1d.
  const d = value.trim().toLowerCase().match(/^(\d+)\s*(s|m|h|d)$/);
  const timeout = d ? Number(d[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[d[2] as "s"] : Number(value);
  if ((!d && !/^\d+$/.test(value)) || !Number.isSafeInteger(timeout) || timeout > 2_147_483_647) {
    throw new Error("Timeout must be milliseconds from 0 to 2147483647, or a duration like 90s, 20m, 2h (0 = never expires)");
  }
  return timeout;
}

/** An idle timeout: milliseconds, or a duration like 90s, 15m, 1h; 0 or "off" = never. 1 minute to 7 days. */
export function parseIdleTimeoutOption(value: string): number {
  const v = value.trim().toLowerCase();
  if (v === "off" || v === "never" || v === "0") return 0;
  const d = v.match(/^(\d+)\s*(s|m|h|d)$/);
  const ms = d ? Number(d[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[d[2] as "s"] : Number(v);
  if ((!d && !/^\d+$/.test(v)) || !Number.isSafeInteger(ms) || ms < 60_000 || ms > 604_800_000) {
    throw new Error("Idle timeout must be 1 minute to 7 days: milliseconds or a duration like 5m, 15m, 1h (0 or off = never)");
  }
  return ms;
}

/** "5 min", "1.5 h", "2 d" for an idle timeout. */
export function idleTimeoutText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 6) / 10} h`;
  return `${Math.round(minutes / 144) / 10} d`;
}

/**
 * When the sandbox goes away. The platform deletes it, files and all, once its
 * lifetime runs out, and the default is five minutes, so say it up front.
 */
export function lifetimeLine(expiresAt: number | string | null | undefined, now = Date.now(), onTimeout?: string | null): string {
  if (expiresAt == null) return "Lifetime: no limit. It runs until you delete it.";
  const at = new Date(expiresAt);
  if (Number.isNaN(at.getTime())) return "Lifetime: no limit. It runs until you delete it.";
  const minutes = Math.max(0, Math.round((at.getTime() - now) / 60_000));
  const left = minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 6) / 10} h`;
  const clock = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (onTimeout === "pause") return `Lifetime: ${left}, then it is paused, files kept (at ${clock})`;
  return `Lifetime: ${left}, then it is deleted with its files (at ${clock})`;
}

/** What to do with a sandbox you just made, as aligned lines with its id filled in. */
export function sandboxNextSteps(id: string): string {
  const rows: Array<[string, string]> = [
    [`lizard sandbox ssh ${id}`, "Open a shell in it"],
    [`lizard sandbox exec ${id} -- uname -a`, "Run a command"],
    [`lizard sandbox expose ${id} 3000`, "HTTPS URL for port 3000"],
    [`lizard sandbox timeout ${id} 3600000`, "Keep it for an hour"],
    [`lizard sandbox rm ${id}`, "Delete it now"],
  ];
  const width = Math.max(...rows.map(([cmd]) => cmd.length)) + 3;
  return [chalk.bold("Next"), ...rows.map(([cmd, why]) => `  ${chalk.cyan(cmd)}${" ".repeat(width - cmd.length)}${chalk.dim(why)}`)].join("\n");
}

function printSandboxList(sandboxes: SandboxRecord[]) {
  if (isJSONMode()) {
    printJSON(sandboxes);
    return;
  }
  if (sandboxes.length === 0) {
    console.log("No sandboxes. Use `lizard sandbox create`.");
    return;
  }
  table(
    ["ID", "Template", "Status", "Region", "Size", "CPU/Mem", "Created"],
    sandboxes.map((s) => [
      s.id,
      s.template,
      statusColor(s.status),
      s.region,
      s.size ?? "-",
      `${s.cpus} vCPU / ${s.memoryMb} MB`,
      timeAgo(s.startedAt as any),
    ]),
  );
}

/**
 * POST /api/sandboxes. When the CLI filled in the region itself and the platform has paused
 * new sandboxes there (503 region_unavailable), asks once more without one: the platform then
 * picks an open region, as it would for a create that never named one. A region the user
 * named is never swapped for another.
 */
async function createInDefaultRegion(body: Record<string, unknown>, defaultRegion: boolean): Promise<SandboxRecord> {
  try {
    return await api.post<SandboxRecord>("/api/sandboxes", body);
  } catch (e) {
    if (!defaultRegion || !(e instanceof APIError) || e.code !== "region_unavailable") throw e;
    return api.post<SandboxRecord>("/api/sandboxes", { ...body, region: undefined });
  }
}

export function registerSandbox(program: Command) {
  const sb = program
    .command("sandbox")
    .alias("sb")
    .description("Manage ephemeral compute sandboxes");

  addCreateScheduleOptions(sb.command("create")
    .description("Create a sandbox")
    .option("-t, --template <name>", `Template (${TEMPLATE_HINT}; server validates)`, "base")
    .addOption(new Option("-s, --size <size>", `Machine size (${SIZE_HINT}); default medium, small on the Pro trial (4 vCPU at a time, US regions only; Large and Big unlock after the first payment). Mini works only with the ${MINI_TEMPLATES} templates, Nano only with ${NANO_TEMPLATES}`).choices(SANDBOX_SIZES))
    .option("--timeout <ms>", "Lifetime in milliseconds, or a duration like 20m or 2h; 0 disables expiration (Pro trial: at most 3600000 = 1 hour, and 0 means 1 hour)", parseTimeoutOption, 300_000)
    .addOption(new Option("--on-timeout <action>", "What the end of the lifetime does: delete (default) or pause (files kept, resume later; not on the Pro trial)").choices(["delete", "pause"]))
    .option("--idle-timeout <duration>", "Pause the sandbox (files kept, running programs stop) once it has been idle this long: 5m, 15m, 1h, ... (1 minute to 7 days). Idle = almost no CPU, almost nothing sent, no commands or file calls. Firecracker sandboxes; not every account has it yet", parseIdleTimeoutOption)
    .option("--region <code>", `Region to create the sandbox in (default ${DEFAULT_REGION}; with --volume or --snapshot, theirs)`)
    .option("--snapshot <id>", "Create from a private saved snapshot: at the size it was taken at, or at --size")
    .option("--volume <name-or-id>", "Attach a persistent volume")
    .option("--with-token [key]", "Sign in `lizard` inside the sandbox with a new key limited to the sandbox's project and deleted with it (works with any sign-in; a liz_ key given here is only needed by older platforms)")
    .option("-p, --project <id>", "Project to create the sandbox in (name, slug, or ID). Defaults to the linked project.")
    .option("--allow-host <host>", "With no internet, still allow this host name (pypi.org, *.pythonhosted.org: ports 80/443) or IPv4 address/range (every port); repeat for more. Implies --no-internet", (v: string, all: string[] = []) => [...all, v])
    .option("--no-internet", "Fully closed sandbox, for its whole life (its resumes and forks too): no internet and no public ports; commands and files still work")
    .option("--proxy <url>", "Send all of the sandbox's internet traffic through your proxy, any supplier: http://user:pass@host:port or socks5://user:pass@host:port. See `lizard sandbox proxy --help`")
    .option("--repo <owner/name>", "Start with this GitHub repository cloned into /workspace/<name>; the sandbox can push and open pull requests to it (only it). Needs GitHub connected and Lizard's GitHub App on the repository's owner")
    .option("--repo-workflows", "With --repo: may also change .github/workflows")
    .option("-e, --environment <name>", "Start with this sandbox environment of the project (Environment in the dashboard): `default` for the project's own variables, agent instructions and GitHub access, or a named one. Without -e it is `default`; `none` starts with none of them")
    .option(AGENTS_OPTION, AGENTS_HELP, parseAgents))
    .addHelpText("after", `
A schedule can be set here, with the sandbox (or later: lizard sandbox schedule <id>):
  lizard sandbox create --every 10m --command "python3 /workspace/job.py"
  lizard sandbox create -t claude --cron "0 9 * * mon-fri" --tz Europe/Berlin --prompt "Write today's report to /workspace/report.md"
Each run wakes the sandbox, runs the command or prompt, and puts it back to sleep (files only).
With no --timeout the sandbox is paused, not deleted, 5 minutes after it starts, and sleeps
between runs. --timeout 0 keeps it running, and billed, all the time.
A prompt needs a sandbox from an agent template (claude or codex). For Grok, OpenCode, pi or
Prime, use -t claude with --agent grok, opencode, pi or prime.`)
    .action(async (opts, cmd: Command) => {
      const scheduleBody = createScheduleBody(opts);
      // The default 5-minute lifetime would delete a scheduled sandbox, and its schedule, before an
      // --every 10m run is due. It is paused then instead: the platform puts back to sleep only a
      // sandbox a run woke, so one with no lifetime (--timeout 0) would stay awake, and bill, for good.
      const pauseByDefault = !!scheduleBody && cmd.getOptionValueSource("timeout") === "default" && !opts.onTimeout;
      if (pauseByDefault) opts.onTimeout = "pause";
      let trialLifetime = false;
      // A prompt schedule with no --agent runs the agent the sandbox's template ships, not the
      // platform's default (codex), which a claude sandbox does not have.
      if (scheduleBody?.prompt && !scheduleBody.agent && !opts.snapshot && ["claude", "codex"].includes(opts.template)) {
        scheduleBody.agent = opts.template;
      }
      // Refused before anything is created: the server only finds out once the sandbox runs.
      if (scheduleBody?.prompt && !opts.snapshot && ["base", "interpreter"].includes(opts.template)) {
        throw new Error(`--prompt needs a sandbox with a coding agent, and the '${opts.template}' template has none. Add -t claude (or codex), or schedule a --command instead.`);
      }

      // Let the server check the same draft it will attach before starting a billable sandbox.
      if (scheduleBody) await api.post("/api/sandbox-schedules/validate", scheduleBody);

      // A sandbox must belong to a project — billing is metered per project.
      // resolveProjectScope throws a clear "No project linked…" error when
      // there's no --project and the cwd isn't linked, so the CLI can never
      // create a project-less sandbox.
      // Deliberately NOT resolveProjectScope: that fetches the project purely to learn
      // its workspaceId, which the create endpoint looks up itself anyway, overlapped
      // with auth so it costs the server nothing. Sending it bought nothing and cost the
      // client a round trip — 113ms of a 1083ms create measured from EU.
      //
      // Unlinked and no --project: send no project, and the platform puts the sandbox in
      // the account's default project. Asking for that project first would cost every
      // such create a round trip. A volume name is only unique within a project, so
      // --volume still resolves one here.
      const named = Boolean(opts.project || getProjectLink()?.projectId || opts.volume);
      const projectId = named ? await resolveProjectId(opts.project) : undefined;
      const scope = { workspaceId: null };

      // Hand the volume to the create call instead of resolving it first.
      //
      // resolveVolume costs a full round trip purely to turn a name into an id, and the
      // create endpoint already accepts `volumeName` alongside `projectId` (LIZARD-161)
      // and resolves it in a query it was running anyway. Measured against us-east-1:
      // `sandbox create --volume` issued two requests, the resolve costing 99ms of them,
      // and ~190ms from the EU where every round trip crosses the Atlantic.
      //
      // Same id-shape fast path as resolveProjectId. A volume deliberately NAMED like a
      // nanoid would be sent as an id and 404, so that case falls back to the old resolve
      // rather than failing — wrong guesses cost a round trip, never a wrong answer.
      let volumeId: string | undefined;
      let volumeName: string | undefined;
      if (opts.volume) {
        if (looksLikeId(opts.volume)) volumeId = opts.volume;
        else volumeName = opts.volume;
      }

      const spinner = isJSONMode() ? null : ora("Creating sandbox...").start();
      let sandbox: SandboxRecord;
      let lizardTokenSent = false;
      try {
        // --with-token: the platform writes a NEW key of the sandbox's own (scoped to its
        // project, deleted with it) to ~/.lizard/config.json inside the sandbox, so `lizard`
        // works there. Your own credential is never written. `withSessionKey` asks for it with
        // whatever sign-in this command uses, a browser `lizard login` included. `lizardToken`
        // is how older platforms are asked: they need one of your liz_ keys as proof, so it is
        // sent only when there is one (given here, or the key you are signed in with).
        let lizardToken: string | undefined;
        if (opts.withToken) {
          const given = typeof opts.withToken === "string" ? opts.withToken : undefined;
          if (given && !given.startsWith("liz_")) {
            throw new Error("--with-token takes no value, or a liz_ API key. Use bare --with-token to sign the sandbox in with your current login.");
          }
          const own = getToken() ?? undefined;
          lizardToken = given ?? (own?.startsWith("liz_") ? own : undefined);
          lizardTokenSent = !!lizardToken;
        }

        // No --region: us-east-1. A volume or a snapshot exists in one region only, so with
        // either the server places the sandbox there instead.
        const defaultRegion = !opts.region && !opts.volume && !opts.snapshot;
        const body = {
          template: opts.template,
          size: opts.size,
          snapshotId: opts.snapshot,
          timeoutMs: opts.timeout,
          ...(opts.onTimeout ? { onTimeout: opts.onTimeout } : {}),
          ...(opts.idleTimeout ? { idleTimeoutMs: opts.idleTimeout } : {}),
          region: opts.region || (defaultRegion ? DEFAULT_REGION : undefined),
          volumeId,
          volumeName,
          ...(opts.withToken ? { withSessionKey: true } : {}),
          lizardToken,
          projectId,
          // Sent only when asked: every other create stays byte-for-byte what it was.
          ...(opts.internet === false || opts.allowHost?.length ? { internetAccess: false } : {}),
          ...(opts.allowHost?.length ? { allowedHosts: opts.allowHost } : {}),
          ...(opts.proxy ? { proxy: opts.proxy } : {}),
          ...(opts.repo ? { repo: opts.repo, repoWorkflows: !!opts.repoWorkflows } : {}),
          // No -e: the project's default environment, as the server gives it. -e none: none of it.
          ...(opts.environment ? { environment: opts.environment } : {}),
          // No --agents: every agent connected in the project, as always.
          ...(opts.agents ? { agents: opts.agents } : {}),
        };
        try {
          sandbox = await createInDefaultRegion(body, defaultRegion).catch((e: any) => {
            if (!pauseByDefault || !(e instanceof APIError)) throw e;
            // The trial cannot pause at the end of a lifetime: its longest one, 1 hour, then deleted.
            if (e.code === "TRIAL_ON_TIMEOUT_PAUSE") {
              trialLifetime = true;
              return createInDefaultRegion({ ...body, onTimeout: undefined, timeoutMs: 3_600_000 }, defaultRegion);
            }
            if (e.code === "ON_TIMEOUT_PAUSE_UNSUPPORTED") {
              throw new Error("A scheduled sandbox sleeps between runs, and this one cannot be paused when its lifetime ends (its region or volume does not support it). Pass --timeout 0 to keep it running all the time, billed while it runs.");
            }
            throw e;
          });
        } catch (e: any) {
          // Only an id-shaped guess can be wrong this way, and only by 404. Anything
          // else (409 already-attached, 400 wrong scope) is a real answer — rethrow it.
          // An older platform, or a workspace without any project.
          if (e instanceof APIError && e.code === "PROJECT_REQUIRED") {
            throw new Error("No project linked. Run `lizard init` or pass --project <id>.");
          }
          if (!volumeId || e?.status !== 404) throw e;
          const resolved = await resolveVolume(projectId!, scope, opts.volume);
          sandbox = await api.post<SandboxRecord>("/api/sandboxes", {
            ...body, volumeId: resolved.id, volumeName: undefined,
          });
        }
      } catch (e) {
        spinner?.stop();
        throw e;
      }
      spinner?.stop();

      // A platform that predates the option ignores it and starts a sandbox WITH internet.
      // Asked for none: anything but an explicit false is deleted, never handed over.
      if ((opts.internet === false || opts.allowHost?.length) && sandbox.internetAccess !== false) {
        await api.delete(`/api/sandboxes/${sandbox.id}`).catch(() => {});
        throw new Error("This region's platform does not support --no-internet yet; the sandbox it started had internet and was deleted.");
      }
      // An older platform ignores the list: the sandbox would have no internet at all, not what was asked.
      if (opts.allowHost?.length && !Array.isArray(sandbox.allowedHosts)) {
        await api.delete(`/api/sandboxes/${sandbox.id}`).catch(() => {});
        throw new Error("This region's platform does not support --allow-host yet; the sandbox was deleted.");
      }

      // A platform that predates --proxy ignores it: the sandbox would go out directly, so it is deleted.
      if (opts.proxy && !sandbox.proxy) {
        await api.delete(`/api/sandboxes/${sandbox.id}`).catch(() => {});
        throw new Error("This region's platform does not support --proxy yet; the sandbox it started went out directly and was deleted.");
      }

      // A platform that predates environments ignores the option: the sandbox would start with
      // the project's default variables, not the ones asked for, so it is deleted.
      if (opts.environment && opts.environment.trim().toLowerCase() !== "default" && !(sandbox as any).environment) {
        await api.delete(`/api/sandboxes/${sandbox.id}`).catch(() => {});
        throw new Error("This region's platform does not support --environment yet; the sandbox it started had the project's default variables and was deleted.");
      }

      // The same for agents: an older platform would sign in every one of them.
      if (opts.agents && !Array.isArray((sandbox as any).agents)) {
        await api.delete(`/api/sandboxes/${sandbox.id}`).catch(() => {});
        throw new Error("This region's platform does not support --agents yet; the sandbox it started would have had every agent's login and was deleted.");
      }

      // --with-token: a sandbox that was asked to sign itself in but could not (lzs pauses its
      // sandbox from inside; without the key it would run, and bill, until deleted) is deleted.
      // An older platform says nothing: it signed the sandbox in only if it was handed a liz_ key.
      if (opts.withToken && (sandbox.sessionKey === false || (sandbox.sessionKey === undefined && !lizardTokenSent))) {
        await api.delete(`/api/sandboxes/${sandbox.id}`).catch(() => {});
        throw new Error(sandbox.sessionKey === false
          ? "The sandbox could not be signed in to `lizard` (--with-token), so it was deleted. Try again; if it keeps failing, report it with `lizard support open`."
          : "This region's platform needs a liz_ API key for --with-token: pass one (`--with-token liz_...`, from `lizard keys create`). The sandbox it started was not signed in and was deleted.");
      }

      // The schedule, right after the create. If it is refused the sandbox stays: it works, and
      // the schedule can be set again in its first 15 minutes.
      const scheduled = scheduleBody ? await scheduleNewSandbox(sandbox.id, scheduleBody) : null;

      if (isJSONMode()) {
        printJSON(scheduled ? { ...sandbox, schedule: scheduled.schedule ?? null, ...(scheduled.error ? { scheduleError: scheduled.error } : {}) } : sandbox);
        if (scheduled?.error) process.exitCode = 1;
        return;
      }
      success(`Sandbox ${chalk.bold(sandbox.id)} created`);
      if (opts.snapshot) snapshotSizeNote(sandbox, opts.size);
      if (sandbox.projectDefaulted && sandbox.projectName) {
        info(chalk.dim(`  Project: ${sandbox.projectName} (your default; pass --project for another)`));
      }
      info(chalk.dim(`  Template: ${sandbox.template}  Region: ${sandbox.region}`));
      const machine = `${sandbox.cpus} vCPU / ${sandbox.memoryMb} MB`;
      info(chalk.dim(sandbox.size
        ? `  Size: ${sandbox.size} (${machine})${sandbox.pricePerHour != null ? `, $${sandbox.pricePerHour}/h` : ""}`
        : `  Machine: ${machine}`));
      info(chalk.dim(`  ${lifetimeLine(sandbox.expiresAt ?? sandbox.endAt, Date.now(), sandbox.onTimeout)}`));
      if (trialLifetime) info(chalk.yellow("  On the trial a sandbox is deleted after 1 hour, and its schedule with it. After the first payment it sleeps between runs instead."));
      if (sandbox.idleTimeoutMs) info(chalk.dim(`  Idle: paused after ${idleTimeoutText(sandbox.idleTimeoutMs)} with no activity, files kept`));
      if (sandbox.internetAccess === false) {
        info(chalk.dim(sandbox.allowedHosts?.length ? `  Internet: only ${sandbox.allowedHosts.join(", ")}` : "  Internet: off"));
      }
      if (sandbox.proxy) info(chalk.dim(`  Proxy: ${sandbox.proxy}`));
      if (opts.repo && !sandbox.repo) {
        info(chalk.yellow(`  --repo is not supported by this region's platform yet: nothing was cloned`));
      } else if (sandbox.repo) {
        const r = sandbox.repo;
        if (r.status === "failed") info(chalk.yellow(`  Repo: ${r.fullName} was not cloned: ${r.error ?? "unknown error"}`));
        else info(chalk.dim(`  Repo: ${r.fullName} -> ${r.path}${r.status === "cloning" ? " (still cloning)" : ""}`));
        if (r.readOnly) info(chalk.yellow(`  Read only: GitHub has not given Lizard write access on this account yet. Accept it at ${r.manageUrl}`));
      }
      const usedEnvironment = (sandbox as any).environment as { name: string } | undefined;
      if (usedEnvironment && opts.environment) info(chalk.dim(`  Environment: ${usedEnvironment.name}`));
      if (opts.agents) info(chalk.dim(`  Agents: ${opts.agents.join(", ") || "none"}`));
      if (scheduled?.schedule) info(chalk.dim(`  Schedule: ${scheduleLine(scheduled.schedule)}`));
      if (scheduled?.error) {
        warn(`The sandbox was created, but its schedule was not: ${scheduled.error}`);
        info(chalk.dim(`  Set it within 15 minutes: lizard sandbox schedule ${sandbox.id} --every ... --command "..."`));
        process.exitCode = 1;
      }
      info("");
      info(sandboxNextSteps(sandbox.id));
    });

  sb.command("list")
    .alias("ls")
    .description("List sandboxes in the linked (or given) project")
    .option("-p, --project <id>", "List sandboxes for this project instead of the linked one")
    .option("--all", "List every sandbox across all your workspaces")
    .action(async (opts) => {
      // `--all` is the only way to get the workspace-wide view. Without it we
      // scope to a project — the linked one, or `--project` — and error like
      // `ps` when nothing is linked, so the default never leaks other members'
      // or other projects' sandboxes.
      if (opts.all) {
        const sandboxes = await api.get<SandboxRecord[]>("/api/sandboxes");
        printSandboxList(sandboxes);
        return;
      }
      const { projectId, scope } = await resolveProjectScope(opts.project);
      const sandboxes = await api.get<SandboxRecord[]>(
        withScope(`/api/projects/${projectId}/sandboxes`, scope),
      );
      printSandboxList(sandboxes);
    });

  // `kill` is what the SDK calls it (`sandbox.kill()`), so agents that know the SDK reach for
  // it first; an unknown-command error there once left 20 sandboxes running.
  sb.command("rm")
    .aliases(["delete", "kill"])
    .argument("<id>", "Sandbox ID")
    .description("Delete a sandbox")
    .option("-y, --yes", "Skip confirmation")
    .action(async (id: string, opts) => {
      if (!opts.yes && isTTY() && !isJSONMode()) {
        const ok = await p.confirm({ message: `Delete sandbox ${chalk.bold(id)}?` });
        if (p.isCancel(ok) || !ok) process.exit(5);
      }
      await api.delete(`/api/sandboxes/${id}`);
      if (isJSONMode()) printJSON({ id, status: "deleted" });
      else success(`Sandbox ${chalk.bold(id)} deleted`);
    });

  sb.command("timeout")
    .argument("<id>", "Sandbox ID")
    .argument("<ms>", "New lifetime in milliseconds (minimum 1000; on the Pro trial a sandbox cannot outlive 1 hour from its creation)", parseTimeoutOption)
    .addOption(new Option("--on-timeout <action>", "What the end of the lifetime does from now on: delete or pause (default: keep what the sandbox has)").choices(["delete", "pause"]))
    .description("Update a sandbox's lifetime")
    .action(async (id: string, ms: number, opts: { onTimeout?: "delete" | "pause" }) => {
      const updated = await api.post<SandboxRecord>(`/api/sandboxes/${id}/timeout`, { timeoutMs: ms, ...(opts.onTimeout ? { onTimeout: opts.onTimeout } : {}) });
      if (isJSONMode()) printJSON(updated);
      else success(`Sandbox ${chalk.bold(id)} timeout set to ${ms}ms${updated?.onTimeout === "pause" ? ", then it is paused" : ""}`);
    });

  sb.command("idle-timeout")
    .argument("<id>", "Sandbox ID")
    .argument("<duration>", "Pause it once it has been idle this long: 5m, 15m, 1h, ... (1 minute to 7 days); off = never", parseIdleTimeoutOption)
    .description("Pause a sandbox automatically after it sits idle (files kept, running programs stop)")
    .addHelpText("after", `
Idle means, the whole time: almost no CPU, almost nothing sent over the network, and no
commands, file calls or other requests on the sandbox through Lizard. A resume starts the
clock again. Firecracker sandboxes only; not every account has it yet (403 IDLE_PAUSE_UNAVAILABLE).

Examples:
  lizard sandbox create --idle-timeout 15m
  lizard sandbox idle-timeout <id> 1h
  lizard sandbox idle-timeout <id> off`)
    .action(async (id: string, ms: number) => {
      const updated = await api.post<SandboxRecord>(`/api/sandboxes/${id}/idle-timeout`, { idleTimeoutMs: ms || null });
      if (isJSONMode()) printJSON(updated);
      else success(ms ? `Sandbox ${chalk.bold(id)} is paused after ${idleTimeoutText(ms)} idle` : `Sandbox ${chalk.bold(id)} is no longer paused for being idle`);
    });

  sb.command("proxy")
    .argument("<id>", "Sandbox ID")
    .argument("[url]", "Proxy URL: http://user:pass@host:port, https://user:pass@host:port or socks5://user:pass@host:port")
    .option("--off", "Stop using a proxy: the sandbox goes out directly again")
    .description("Route a running sandbox's internet traffic through a proxy, or stop (no URL: show the current one)")
    .addHelpText(
      "after",
      `
Sends every internet connection the sandbox opens through your proxy, from any
supplier (residential, ISP, datacenter). It is applied outside the sandbox, so
every program goes through it with no setup inside (no HTTP_PROXY needed) and
nothing in the sandbox can go around it. Sites see the proxy's IP.

  lizard sandbox proxy <id> http://user:pass@host:port     turn on (or switch)
  lizard sandbox proxy <id> socks5://user:pass@host:port   SOCKS5 works the same
  lizard sandbox proxy <id> --off                          back to direct
  lizard sandbox proxy <id>                                show the current one

Check it from inside:
  lizard sandbox exec <id> -- curl -s https://ipv4.webshare.io/

- Takes effect at once for new connections; connections already open keep
  going the way they went (restart a long-running client to move it).
- If the proxy is down or the password is wrong, connections fail: traffic
  never falls back to a direct connection.
- Only TCP is proxied: DNS and other UDP (QUIC/HTTP3) go out directly.
- The sandbox must be running. The proxy stays through pause/resume and is
  copied to forks. Set it at create with \`sandbox create --proxy <url>\`.
- The password is stored encrypted and never shown again.
`,
    )
    .action(async (id: string, url: string | undefined, opts: { off?: boolean }) => {
      if (url && opts.off) throw new Error("Give a proxy URL or --off, not both.");
      if (!url && !opts.off) {
        const sandbox = await api.get<SandboxRecord>(`/api/sandboxes/${id}`);
        if (isJSONMode()) printJSON({ id, proxy: sandbox.proxy ?? null });
        else console.log(sandbox.proxy ? sandbox.proxy : "No proxy: the sandbox goes out directly");
        return;
      }
      const result = url
        ? await api.put<{ id: string; proxy: string | null }>(`/api/sandboxes/${id}/proxy`, { proxy: url })
        : await api.delete<{ id: string; proxy: string | null }>(`/api/sandboxes/${id}/proxy`);
      if (isJSONMode()) printJSON(result);
      else if (result?.proxy) success(`Sandbox ${chalk.bold(id)} now goes out through ${result.proxy}`);
      else success(`Sandbox ${chalk.bold(id)} goes out directly again`);
    });

  // The host's CPU by name: inside a Firecracker sandbox /proc/cpuinfo only says "AMD EPYC",
  // so the platform reads it from the node. source "guest" means it could not, and this is
  // what the sandbox itself reports.
  sb.command("cpu")
    .argument("<id>", "Sandbox ID")
    .description("Show the CPU model a running sandbox runs on")
    .action(async (id: string) => {
      const cpu = await api.get<{ id: string; model: string; source: "host" | "guest"; vcpus: number }>(`/api/sandboxes/${id}/cpu`);
      if (isJSONMode()) {
        printJSON(cpu);
        return;
      }
      // Printable text only: with no host name the platform passes on what the guest reports,
      // and code inside the sandbox can make that anything, terminal escapes included.
      console.log(String(cpu.model ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim());
      info(chalk.dim(`  ${cpu.vcpus} vCPU${cpu.source === "guest" ? " (the name the sandbox itself reports)" : ""}`));
    });

  sb.command("exec")
    .argument("<id>", "Sandbox ID")
    .argument("[cmd...]", "Command and args to run (pass after `--`, e.g. `-- ls -la /tmp`)")
    .description("Execute a command inside a sandbox, streaming output")
    .addHelpText(
      "after",
      `
Examples:
  lizard sandbox exec sb_abc123 -- ls -la /tmp
  lizard sandbox exec sb_abc123 -- python3 script.py`,
    )
    .action(async (id: string, cmdArgs: string[]) => {
      if (cmdArgs.length === 0) {
        throw new Error("No command given. Usage: lizard sandbox exec <id> -- <cmd> [args...]");
      }
      // The server runs `cmd` via `/bin/sh -c` only when it's a string — an
      // array execs the binary directly with no PATH lookup or shell
      // features (pipes, globs). Shell-quote and join so `sh -c` sees it.
      const cmd = cmdArgs.map(shellQuote).join(" ");
      if (!isJSONMode()) {
        process.stdout.write(chalk.dim(`$ ${cmd}\n`));
      }
      const exitCode = await execStream(id, cmd, (stream, line) => {
        if (stream === "stderr") process.stderr.write(line + "\n");
        else process.stdout.write(line + "\n");
      });
      await exitWhenWritten(exitCode);
    });

  registerSandboxAgentCommands(sb);
  registerSandboxScheduleCommands(sb);
  registerSandboxEnvironmentCommands(sb);

  sb.command("ssh")
    .alias("shell")
    .argument("<id>", "Sandbox ID")
    .description("Open an interactive shell in a running sandbox")
    .addHelpText(
      "after",
      `
Works for every running sandbox with no keys to set up: it uses your Lizard login,
and a scoped API key only reaches sandboxes in its scope. Ctrl-C, arrows and tab
completion go to the sandbox; type \`exit\` or press Ctrl-D to leave.

To run one command non-interactively, use \`lizard sandbox exec <id> -- <cmd>\`.

Example:
  lizard sandbox ssh sb_abc123`,
    )
    .action(async (id: string) => {
      process.exit(await sandboxShell(id));
    });

  sb.command("expose")
    .argument("<id>", "Sandbox ID")
    .argument("<port>", "Port to expose", parseIntOption)
    .description("Expose a sandbox port over HTTPS")
    .action(async (id: string, port: number) => {
      const result = await api.post<{ hostname: string; url: string; port: number }>(
        `/api/sandboxes/${id}/expose/${port}`,
      );
      if (isJSONMode()) {
        printJSON(result);
        return;
      }
      success(`Port ${port} exposed`);
      info(`  ${chalk.cyan(result.url)}`);
    });

  sb.command("unexpose")
    .argument("<id>", "Sandbox ID")
    .argument("<port>", "Port to unexpose", parseIntOption)
    .description("Remove an exposed sandbox port")
    .action(async (id: string, port: number) => {
      await api.delete(`/api/sandboxes/${id}/expose/${port}`);
      if (isJSONMode()) printJSON({ id, port, status: "unexposed" });
      else success(`Port ${port} unexposed`);
    });

  sb.command("desktop")
    .argument("<id>", "Sandbox ID (created with `-t desktop` or `-t t3os`)")
    .description("Start a sandbox's graphical desktop and print its browser URL")
    .option("--view-only", "Print/open only the view-only URL (watch, no control)")
    .option("--resolution <WxH>", "Screen size, e.g. 1920x1080 (640-3840 x 480-2160)", parseResolution)
    .option("--open", "Open the desktop in your default browser")
    .option("--status", "Show the desktop's state and URLs without starting it")
    .option("--stop", "Stop the desktop and unpublish its port")
    .addHelpText(
      "after",
      `
Examples:
  lizard sandbox create -t desktop
  lizard sandbox desktop sb_abc123 --open
  lizard sandbox desktop sb_abc123 --resolution 1920x1080
  lizard sandbox desktop sb_abc123 --stop`,
    )
    .action(async (id: string, opts: { viewOnly?: boolean; resolution?: { width: number; height: number }; open?: boolean; status?: boolean; stop?: boolean }) => {
      if (opts.stop && opts.status) throw new Error("--stop and --status can't be combined.");
      if (opts.resolution && (opts.stop || opts.status)) {
        throw new Error("--resolution only applies when starting the desktop; drop --stop/--status.");
      }
      if (opts.open && opts.stop) throw new Error("--open can't be combined with --stop.");

      const path = `/api/sandboxes/${id}/desktop`;
      const label = opts.stop ? "Stopping desktop..." : opts.status ? "Checking desktop..." : "Starting desktop...";
      const spinner = isJSONMode() ? null : ora(label).start();
      let result: DesktopRecord;
      try {
        if (opts.stop) result = await api.delete<DesktopRecord>(path);
        else if (opts.status) result = await api.get<DesktopRecord>(path);
        else result = await api.post<DesktopRecord>(path, opts.resolution ?? {});
      } catch (e) {
        spinner?.stop();
        if (e instanceof APIError && e.code === "DESKTOP_NOT_SUPPORTED") {
          throw new APIError(
            e.status,
            `${e.message}\nSandbox ${id} has no desktop. Create one with: lizard sandbox create -t desktop`,
            e.code,
            e.body,
          );
        }
        throw e;
      }
      spinner?.stop();

      if (isJSONMode()) {
        printJSON(result);
        return;
      }
      if (opts.stop) {
        success(`Desktop stopped on sandbox ${chalk.bold(id)}`);
        return;
      }
      if (!result.running) {
        info(`Desktop is not running on sandbox ${chalk.bold(id)}. Start it with: lizard sandbox desktop ${id}`);
        return;
      }
      const size = result.width && result.height ? ` (${result.width}x${result.height})` : "";
      success(`Desktop ${opts.status ? "running" : "ready"} on sandbox ${chalk.bold(id)}${size}`);
      const target = opts.viewOnly ? result.viewOnlyUrl : result.url;
      if (opts.viewOnly) {
        info(`  View only: ${chalk.cyan(result.viewOnlyUrl)}`);
      } else {
        info(`  ${chalk.cyan(result.url)}`);
        info(chalk.dim(`  View only: ${result.viewOnlyUrl}`));
      }
      info(chalk.yellow(opts.viewOnly
        ? "  This link shows the sandbox's screen; treat it like a password."
        : "  This link grants control of the sandbox; treat it like a password."));
      if (opts.open && target) {
        await open(target).catch(() => {});
        info(chalk.dim("  Opened in browser"));
      }
    });

  sb.command("vnc")
    .argument("<id>", "Sandbox ID (created with `-t desktop`)")
    .description("Connect a VNC app (Screen Sharing, TigerVNC, RealVNC) to a sandbox's desktop")
    .option("--port <port>", "Local port to listen on (the next free one is used if taken)", parseIntOption, 5900)
    .option("--view-only", "Use the view-only password: watch, no control")
    .option("--open", "Open the address in your VNC app (vnc:// — Screen Sharing on macOS)")
    .addHelpText(
      "after",
      `
The desktop has no public VNC port. This listens on localhost and tunnels each
connection over the desktop's secured WebSocket, so point any VNC app at the
address it prints and enter the password. Runs until Ctrl-C.

Examples:
  lizard sandbox vnc sb_abc123            # then connect your VNC app to localhost:5900
  lizard sandbox vnc sb_abc123 --open     # macOS: opens Screen Sharing
  lizard sandbox vnc sb_abc123 --view-only`,
    )
    .action(async (id: string, opts: { port: number; viewOnly?: boolean; open?: boolean }) => {
      const spinner = isJSONMode() ? null : ora("Starting desktop...").start();
      let result: DesktopRecord;
      try {
        result = await api.post<DesktopRecord>(`/api/sandboxes/${id}/desktop`, {});
      } catch (e) {
        spinner?.stop();
        if (e instanceof APIError && e.code === "DESKTOP_NOT_SUPPORTED") {
          throw new APIError(e.status, `${e.message}\nCreate a desktop sandbox with: lizard sandbox create -t desktop`, e.code, e.body);
        }
        throw e;
      }
      spinner?.stop();
      const desktopUrl = opts.viewOnly ? result.viewOnlyUrl : result.url;
      if (!result.running || !desktopUrl) throw new Error(`The desktop on sandbox ${id} did not start.`);
      const { wsUrl, password, headers } = vncTarget(desktopUrl);

      const tunnel = await startVncTunnel(wsUrl, opts.port, {
        onConnect: () => { if (!isJSONMode()) info(chalk.dim(`  VNC app connected`)); },
        onClose: (reason) => { if (!isJSONMode()) info(chalk.dim(`  VNC app session ended: ${reason}`)); },
      }, headers);
      const address = `localhost:${tunnel.port}`;
      if (isJSONMode()) {
        printJSON({ id, address, host: "127.0.0.1", port: tunnel.port, password, viewOnly: !!opts.viewOnly });
      } else {
        success(`VNC ready for sandbox ${chalk.bold(id)}${opts.viewOnly ? " (view only)" : ""}`);
        info(`  Address:  ${chalk.cyan(address)}`);
        info(`  Password: ${chalk.cyan(password)}`);
        info(chalk.dim(`  Connect any VNC app to the address above; on macOS: open vnc://${address}`));
        info(chalk.dim("  Ctrl-C to stop"));
      }
      if (opts.open) {
        // Screen Sharing takes the password from the URL, so it connects without a prompt.
        await open(`vnc://:${encodeURIComponent(password)}@${address}`).catch(() => {});
      }
      await new Promise<void>((resolve) => {
        const stop = () => { tunnel.close(); resolve(); };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    });

  sb.command("snapshot")
    .argument("<id>", "Running sandbox ID")
    .requiredOption("--name <name>", "Name for this private snapshot")
    // A snapshot now restores only in its own project. --scope stays, out of the help, so
    // older scripts still run; it is no longer sent.
    .addOption(new Option("--scope <scope>").choices(SNAPSHOT_SCOPES).hideHelp())
    .option("--no-wait", "Return once capture is queued")
    // Snapshots are files only: about a second whatever the RAM, sandboxes started from it boot
    // fresh. Memory snapshots are off for now; --full/--fast stay accepted (out of the help) so
    // older scripts still run, and are not sent: the platform's default applies.
    .addOption(new Option("--full").hideHelp())
    .addOption(new Option("--fast").hideHelp())
    .option("--account-wide", "Let it be restored in any project of any workspace you own (same region). Default: only in its own project")
    .description("Save a running sandbox's files")
    .action(async (id: string, opts) => {
      if (opts.scope && opts.scope !== "project") warn(`--scope ${opts.scope} has no effect: a snapshot now restores only in its own project.`);
      if (opts.full) warn("--full has no effect: snapshots keep files only.");
      // No pool size: Firecracker and gVisor snapshots keep no warm copies, and a runc pod
      // (the fallback when a Firecracker create fails) gets the server's default.
      const taken = await api.post<SnapshotRecord & { withMemory?: boolean; fastSnapshotUnavailable?: string }>(`/api/sandboxes/${id}/snapshot`, { name: opts.name, ...(opts.accountWide ? { accountWide: true } : {}) });
      let snapshot: SnapshotRecord = taken;
      if (opts.wait) snapshot = await waitForSnapshot(taken.id);
      if (isJSONMode()) printJSON({ ...snapshot, ...(taken.withMemory !== undefined ? { withMemory: taken.withMemory } : {}) });
      else {
        success(`Snapshot ${chalk.bold(snapshot.id)}: ${snapshot.status}`);
        if (snapshot.accountWide ?? taken.accountWide) info("Account-wide: restorable in any project of any workspace you own, in this region.");
        if (taken.withMemory === false) info("Sandboxes started from it boot fresh with these files.");
      }
    });

  for (const operation of ["pause", "resume"] as const) {
    const cmd = sb.command(operation)
      .argument("<id>", "Sandbox ID")
      .option("--no-wait", "Return once the operation is queued");
    // One kind of pause: the platform's default (files only, about a second whatever the RAM;
    // processes end and the resume boots fresh). Memory pauses are off for now; --full/--fast stay
    // accepted (out of the help) so older scripts still run, and send nothing.
    if (operation === "pause") {
      cmd.addOption(new Option("--full").hideHelp());
      cmd.addOption(new Option("--fast").hideHelp());
    }
    cmd
      .description(operation === "pause" ? "Pause the sandbox: keeps its files, ends running processes" : "Restore a paused sandbox with its saved files")
      .action(async (id: string, opts) => {
        if (operation === "pause" && opts.full) warn("--full has no effect: pause keeps files only.");
        const queued = await api.post<{ id: string; status: string; snapshotId?: string; memoryRestored?: boolean; pausedWithMemory?: boolean }>(`/api/sandboxes/${id}/${operation}`, {});
        // A pause makes no snapshot: its snapshotId (set when the sandbox was already pausing or
        // paused) is a local checkpoint marker that /api/sandbox-snapshots does not know, so only
        // the sandbox's own status is waited on.
        const result = opts.wait ? await waitForSandbox(id, operation === "pause" ? "paused" : "running") : queued;
        const filesOnly = operation === "pause" && queued.pausedWithMemory === false;
        if (isJSONMode()) printJSON({ ...result, ...(operation === "resume" && queued.memoryRestored !== undefined ? { memoryRestored: queued.memoryRestored } : {}), ...(operation === "pause" && queued.pausedWithMemory !== undefined ? { pausedWithMemory: queued.pausedWithMemory } : {}) });
        else {
          success(`Sandbox ${chalk.bold(id)}: ${result.status}`);
          if (filesOnly) info("Processes ended. Resume boots it fresh with your files intact.");
          if (operation === "resume" && queued.memoryRestored === false) info("Booted fresh with its files; start your processes again.");
        }
      });
  }

  sb.command("restore")
    .argument("<snapshot-id>", "Saved snapshot ID")
    .option("--timeout <ms>", "Lifetime in milliseconds, or a duration like 20m or 2h; 0 disables expiration (Pro trial: at most 3600000 = 1 hour, and 0 means 1 hour)", parseTimeoutOption, 300_000)
    .addOption(new Option("--on-timeout <action>", "What the end of the lifetime does: delete (default) or pause (files kept, resume later; not on the Pro trial)").choices(["delete", "pause"]))
    .option("--idle-timeout <duration>", "Pause the sandbox (files kept, running programs stop) once it has been idle this long: 5m, 15m, 1h, ... (1 minute to 7 days). Idle = almost no CPU, almost nothing sent, no commands or file calls. Firecracker sandboxes; not every account has it yet", parseIdleTimeoutOption)
    .option("-p, --project <id>", "Project to start it in (name, slug, or ID). Default: the snapshot's own project; for an account-wide snapshot, the linked project if there is one")
    .option("--volume <name-or-id>", "Mount this volume at /workspace (Firecracker snapshot of a sandbox that had no volume; same region)")
    .addOption(new Option("-s, --size <size>", `Machine size to start it at (${SIZE_HINT}). Default: the size it was taken at. A snapshot taken before 2026-11-11, or saved with memory, keeps its own size`).choices(SANDBOX_SIZES))
    .description("Start a new sandbox from a private snapshot")
    .action(async (snapshotId: string, opts) => {
      const [snapshot, projectId] = await Promise.all([
        api.get<SnapshotRecord>(`/api/sandbox-snapshots/${snapshotId}`),
        opts.project ? resolveProjectId(opts.project) : Promise.resolve(undefined),
      ]);
      const volume = opts.volume ? ((/^fcv-/.test(opts.volume) || looksLikeId(opts.volume)) ? { volumeId: opts.volume } : { volumeName: opts.volume }) : {};
      // An account-wide snapshot restores in any project of its owner's workspaces, so the
      // linked project is where it goes; any other snapshot restores only in its own project.
      // A volume picks its own project when none is named; a name needs one to be found in.
      const linked = snapshot.accountWide ? getProjectLink()?.projectId : undefined;
      const project = projectId ?? linked ?? (volume.volumeId ? undefined : snapshot.projectId);
      const sandbox = await api.post<SandboxRecord>("/api/sandboxes", { snapshotId, projectId: project, region: snapshot.region, timeoutMs: opts.timeout, ...(opts.onTimeout ? { onTimeout: opts.onTimeout } : {}), ...(opts.idleTimeout ? { idleTimeoutMs: opts.idleTimeout } : {}), ...(opts.size ? { size: opts.size } : {}), ...volume });
      if (isJSONMode()) printJSON(sandbox);
      else {
        success(`Sandbox ${chalk.bold(sandbox.id)} created from ${snapshot.name}${sandbox.size ? ` (${sandbox.size}, ${sandbox.cpus} vCPU / ${sandbox.memoryMb} MB)` : ""}`);
        snapshotSizeNote(sandbox, opts.size);
      }
    });

  sb.command("fork")
    .argument("<id>", "Running sandbox ID")
    .option("-n, --count <n>", `Copies to start (1-${MAX_FORK_COUNT})`, parseForkCount, 1)
    .option("--timeout <ms>", "Lifetime of each copy in milliseconds; default: the source's (Pro trial: at most 1 hour)", parseForkTimeout)
    .description("Copy a running sandbox's files into new sandboxes: each copy boots fresh (no memory or running processes); the source keeps running")
    .action(async (id: string, opts) => {
      // The platform freezes the source for a moment, captures its files and boots every copy fresh
      // from that one capture (no memory or running processes); the source keeps running. Each copy
      // is a sandbox start and counts toward the account's limits, so a partial result is normal
      // near a limit: one entry per copy, `sandbox` or `error`.
      const spinner = isJSONMode() ? null : ora(`Forking ${id}...`).start();
      let results: ForkResult[];
      try {
        results = await api.post<ForkResult[]>(`/api/sandboxes/${id}/fork`, { count: opts.count, timeoutMs: opts.timeout });
      } finally {
        spinner?.stop();
      }
      if (!Array.isArray(results)) results = [];
      const started = results.flatMap((r) => (r.sandbox ? [r.sandbox] : []));
      const failed = results.length - started.length;
      // Copies that did start are running and billed: print them, but don't exit 0 on a short count.
      if (failed > 0 || started.length === 0) process.exitCode = 1;
      if (isJSONMode()) {
        printJSON(results);
        return;
      }
      if (started.length) {
        const copies = (n: number) => `${n} ${n === 1 ? "copy" : "copies"}`;
        success(`Forked ${chalk.bold(id)}: ${failed ? `${started.length} of ${copies(results.length)}` : copies(started.length)} running`);
        printSandboxList(started);
        info(chalk.dim(lifetimeLine(started[0].expiresAt ?? started[0].endAt)));
      }
      results.forEach((r, i) => { if (!r.sandbox) error(`Copy ${i + 1}: ${r.error ?? "fork failed"}`); });
    });

  // Warm pools exist only for CRIU snapshots of runc pod sandboxes, which are no longer
  // created. These stay, out of the help, for the few such snapshots still around.
  for (const operation of ["pause", "resume"] as const) {
    sb.command(`snapshot-${operation}`, { hidden: true })
      .argument("<snapshot-id>", "Saved snapshot ID")
      .description(operation === "pause" ? "Release an older snapshot's warm copies and keep its saved state" : "Refill a paused older snapshot's warm pool")
      .action(async (id: string) => {
        const snapshot = await api.post<SnapshotRecord>(`/api/sandbox-snapshots/${id}/${operation}`, {});
        if (isJSONMode()) printJSON(snapshot);
        else success(`Snapshot ${chalk.bold(id)}: ${snapshot.status}`);
      });
  }

  sb.command("snapshot-warm", { hidden: true })
    .argument("<snapshot-id>", "Saved snapshot ID")
    .argument("<count>", "Copies to keep ready (1–10)", parseWarmCount)
    .description("Change an older snapshot's warm pool size (Firecracker snapshots have none)")
    .action(async (id: string, count: number) => {
      const snapshot = await api.patch<SnapshotRecord>(`/api/sandbox-snapshots/${id}`, { poolSize: count });
      if (isJSONMode()) printJSON(snapshot);
      else success(`Snapshot ${chalk.bold(id)} will keep ${count} copies warm`);
    });

  // Every snapshot now restores only in its own project, so there is no scope left to change.
  // The command stays, out of the help and without an API call, so older scripts still run.
  sb.command("snapshot-scope", { hidden: true })
    .argument("<snapshot-id>", "Saved snapshot ID")
    .argument("<scope>", SNAPSHOT_SCOPES.join(" | "), parseSnapshotScope)
    .description("No longer needed: every snapshot restores only in its own project")
    .action((id: string) => {
      const message = "Nothing to change: every snapshot now restores only in its own project.";
      if (isJSONMode()) printJSON({ id, scope: "project", message });
      else info(message);
    });

  sb.command("snapshot-update")
    .argument("<snapshot-id>", "Saved snapshot ID")
    .option("--account-wide", "Make it restorable in any project of any workspace you own (same region)")
    .option("--project-only", "Make it restorable only in its own project again")
    .description("Change where a snapshot can be restored")
    .action(async (id: string, opts) => {
      if (opts.accountWide && opts.projectOnly) throw new Error("Pass either --account-wide or --project-only, not both.");
      if (!opts.accountWide && !opts.projectOnly) throw new Error("Nothing to change: pass --account-wide or --project-only.");
      const snapshot = await api.patch<SnapshotRecord>(`/api/sandbox-snapshots/${id}`, { accountWide: !!opts.accountWide });
      if (isJSONMode()) printJSON(snapshot);
      else if (snapshot.accountWide ?? opts.accountWide) success(`Snapshot ${chalk.bold(id)} is account-wide: restorable in any project of any workspace you own, in its region`);
      else success(`Snapshot ${chalk.bold(id)} restores only in its own project`);
    });

  sb.command("snapshots")
    .description("List persistent sandbox snapshots in the linked (or given) project, or --mine for every snapshot you took")
    .option("-p, --project <id>", "List snapshots for this project instead of the linked one")
    .option("--mine", "Every snapshot you took, across all your workspaces and projects")
    .action(async (opts) => {
      let path = "/api/sandbox-snapshots";
      if (!opts.mine) {
        const { projectId, scope } = await resolveProjectScope(opts.project);
        path = withScope(`/api/projects/${projectId}/snapshots`, scope);
      }
      const snaps = await api.get<Array<{ id: string; template: string; name?: string; region: string; projectId: string; sourceSandboxId?: string; cpus: number; memoryMb: number; createdAt: number; accountWide?: boolean }>>(path);
      if (isJSONMode()) { printJSON(snaps); return; }
      if (!snaps.length) { console.log("No snapshots."); return; }
      table(
        ["Snapshot ID", "Name", "Project", "Restores in", "Region", "CPU/Mem", "Created"],
        snaps.map((s) => [s.id, s.name ?? "", s.projectId, s.accountWide ? "account-wide" : "project", s.region, `${s.cpus} vCPU / ${s.memoryMb} MB`, timeAgo(s.createdAt as any)]),
      );
    });

  sb.command("snapshot-rm")
    .alias("snapshot-delete")
    .argument("<snapshot-id>", "Snapshot ID")
    .description("Delete a persistent snapshot")
    .option("-y, --yes", "Skip confirmation")
    .action(async (snapshotId: string, opts) => {
      if (!opts.yes && isTTY() && !isJSONMode()) {
        const ok = await p.confirm({ message: `Delete snapshot ${chalk.bold(snapshotId)}?` });
        if (p.isCancel(ok) || !ok) process.exit(5);
      }
      await api.delete(`/api/sandbox-snapshots/${snapshotId}`);
      if (isJSONMode()) printJSON({ id: snapshotId, status: "deleted" });
      else success(`Snapshot ${chalk.bold(snapshotId)} deleted`);
    });

  registerSandboxFiles(sb);
}

function registerSandboxFiles(sb: Command) {
  const files = sb.command("files").description("Manage files inside a sandbox");

  files
    .command("ls")
    .argument("<id>", "Sandbox ID")
    .argument("[path]", "Directory to list", "/")
    .description("List a directory inside a sandbox")
    .action(async (id: string, path: string) => {
      const entries = await api.get<Array<{ type: string; name: string; path: string; size: number }>>(
        withQuery(`/api/sandboxes/${id}/files/list`, { path }),
      );
      if (isJSONMode()) {
        printJSON(entries);
        return;
      }
      if (entries.length === 0) {
        console.log("(empty)");
        return;
      }
      table(
        ["Type", "Name", "Size"],
        entries.map((e) => [e.type, e.name, e.type === "dir" ? "" : `${e.size}B`]),
      );
    });

  files
    .command("cat")
    .argument("<id>", "Sandbox ID")
    .argument("<path>", "File path inside the sandbox")
    .description("Print a file from inside a sandbox")
    .action(async (id: string, path: string) => {
      const content = await getRawBytes(withQuery(`/api/sandboxes/${id}/files`, { path }));
      process.stdout.write(content);
    });

  files
    .command("put")
    .argument("<id>", "Sandbox ID")
    .argument("<local>", "Local file path")
    .argument("<remote>", "Destination path inside the sandbox")
    .description("Upload a local file into a sandbox (any size: big files go in pieces)")
    .action(async (id: string, local: string, remote: string) => {
      const size = await putSandboxFile(id, local, remote);
      if (isJSONMode()) printJSON({ id, path: remote, size, status: "written" });
      else success(`Wrote ${chalk.bold(remote)} in sandbox ${id}`);
    });

  files
    .command("get")
    .argument("<id>", "Sandbox ID")
    .argument("<remote>", "File path inside the sandbox")
    .argument("<local>", "Local destination path")
    .description("Download a file from a sandbox")
    .action(async (id: string, remote: string, local: string) => {
      const content = await getRawBytes(withQuery(`/api/sandboxes/${id}/files`, { path: remote }));
      fs.writeFileSync(local, content);
      if (isJSONMode()) printJSON({ id, path: remote, local, status: "downloaded" });
      else success(`Downloaded ${chalk.bold(remote)} to ${local}`);
    });

  files
    .command("rm")
    .argument("<id>", "Sandbox ID")
    .argument("<path>", "Path inside the sandbox")
    .description("Delete a file or directory inside a sandbox")
    .action(async (id: string, path: string) => {
      await api.delete(`/api/sandboxes/${id}/files`, { path });
      if (isJSONMode()) printJSON({ id, path, status: "deleted" });
      else success(`Deleted ${chalk.bold(path)} in sandbox ${id}`);
    });
}

/** A file up to this size goes in one request. The server takes ~150 MB per request and the
 *  content travels as base64 (4/3 of the bytes), so a single request stops at ~110 MB. */
export const PUT_SINGLE_MAX = 64 * 1024 * 1024;
/** A bigger file goes in pieces of this size, joined inside the sandbox. */
export const PUT_CHUNK = 32 * 1024 * 1024;

/**
 * Write a local file into a sandbox; resolves with its size. Over PUT_SINGLE_MAX the file is
 * read and sent one piece at a time (memory stays at one piece): each piece is written next to
 * the destination, appended to a temporary file and removed, and the temporary file is renamed
 * onto the destination at the end, so a failed upload never leaves a half-written file there
 * and the sandbox's disk needs the file plus one piece.
 */
export async function putSandboxFile(id: string, local: string, remote: string, chunk = PUT_CHUNK,
    singleMax = PUT_SINGLE_MAX): Promise<number> {
  const size = fs.statSync(local).size;
  const write = (path: string, buf: Buffer) =>
    api.post(`/api/sandboxes/${id}/files`, { path, content: buf.toString("base64"), encoding: "base64" });
  if (size <= singleMax) {
    await write(remote, fs.readFileSync(local));
    return size;
  }
  const sh = async (script: string, ...args: string[]) => {
    const r = await api.post<{ exitCode?: number; stderr?: string }>(`/api/sandboxes/${id}/exec`,
      { cmd: ["/bin/sh", "-c", script, "sh", ...args] });
    if (r?.exitCode !== 0) throw new Error(`Upload failed inside the sandbox: ${r?.stderr?.trim() || `exit ${r?.exitCode}`}`);
  };
  const tag = `${process.pid}-${Date.now().toString(36)}`;
  const tmp = `${remote}.lizard-upload-${tag}`;
  const part = `${tmp}.part`;
  const pieces = Math.ceil(size / chunk);
  const spinner = !isJSONMode() && isTTY() ? ora(`Uploading ${local} (0/${pieces})`).start() : null;
  const fd = fs.openSync(local, "r");
  try {
    await sh('mkdir -p -- "$(dirname -- "$1")" && : > "$1"', tmp);
    const buf = Buffer.alloc(chunk);
    for (let i = 0, off = 0; off < size; i++) {
      const n = fs.readSync(fd, buf, 0, Math.min(chunk, size - off), off);
      if (n <= 0) throw new Error(`Could not read ${local} at byte ${off}`);
      await write(part, buf.subarray(0, n));
      await sh('cat -- "$1" >> "$2" && rm -f -- "$1"', part, tmp);
      off += n;
      if (spinner) spinner.text = `Uploading ${local} (${i + 1}/${pieces})`;
    }
    await sh('[ "$(wc -c < "$1")" -eq "$2" ] && mv -f -- "$1" "$3"', tmp, String(size), remote);
    spinner?.stop();
    return size;
  } catch (e) {
    spinner?.fail();
    await sh('rm -f -- "$1" "$2"', part, tmp).catch(() => {});
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}

/** Run a command inside a sandbox, streaming output. Resolves with the exit
 *  code: the remote command's code from the `exit` event, or 1 when the
 *  server reported an `error` event without one. Mirrors ssh.ts's parser. */
export function execStream(
  sandboxId: string,
  cmd: string,
  onLine: (stream: string, line: string) => void,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let exitCode: number | null = null;
    let sawError = false;
    const baseURL = getBaseURL();
    const url = new URL(`${baseURL}/api/sandboxes/${sandboxId}/exec`);
    const token = getRequestToken();
    const body = JSON.stringify({ cmd });

    const reqHeaders: Record<string, string> = {
      ...clientHeaders(),
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
      Accept: "text/event-stream",
    };
    if (token) reqHeaders["Authorization"] = `Bearer ${token}`;

    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: "POST",
        headers: reqHeaders,
      },
      (res) => {
        res.on("error", reject);
        if (res.statusCode && res.statusCode >= 400) {
          let errBody = "";
          res.on("data", (c: Buffer) => (errBody += c.toString()));
          res.on("end", () => {
            let body: unknown = null;
            try { body = JSON.parse(errBody); } catch {}
            reject(apiErrorFrom(res.statusCode!, res.statusMessage || "Exec failed", body));
          });
          return;
        }

        let buf = "";
        let currentEvent = "";
        let dataLines: string[] = [];
        const dispatch = () => {
          if (!dataLines.length) { currentEvent = ""; return; }
          const data = dataLines.join("\n");
          if (currentEvent === "exit") {
            try {
              const code: unknown = JSON.parse(data).exitCode;
              // -1: the platform stopped waiting (150 s). Say so; the bare "invalid event"
              // left agents guessing and retrying the same long command.
              if (code === -1) {
                reject(new APIError(408,
                  "The command was still running after 150 seconds, so exec stopped waiting (it may still be running in the sandbox). " +
                  `Start long jobs in the background and read a log: lizard sandbox exec ${sandboxId} -- sh -c 'nohup <cmd> > /tmp/job.log 2>&1 &', ` +
                  `then lizard sandbox exec ${sandboxId} -- tail -n 50 /tmp/job.log`,
                  "EXEC_TIMEOUT"));
                return;
              }
              if (!Number.isInteger(code) || (code as number) < 0 || (code as number) > 255) {
                throw new Error("Invalid exec exit code");
              }
              exitCode = code as number;
            } catch { reject(new Error("Invalid exec exit event")); }
          } else if (currentEvent === "error") {
            sawError = true;
            error(data);
          } else {
            try {
              const parsed = JSON.parse(data);
              onLine(parsed.stream ?? "stdout", parsed.line ?? data);
            } catch { onLine("stdout", data); }
          }
          currentEvent = "";
          dataLines = [];
        };
        const line = (value: string) => {
          const trimmed = value.replace(/\r$/, "");
          if (!trimmed) dispatch();
          else if (trimmed.startsWith("event:")) currentEvent = trimmed.slice(6).trim();
          else if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).replace(/^ /, ""));
        };
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const value of lines) line(value);
        });
        res.on("end", () => {
          if (buf) line(buf);
          dispatch();
          if (sawError && (exitCode === null || exitCode === 0)) { resolve(1); return; }
          if (exitCode === null) {
            reject(new APIError(502, "Exec stream ended without an exit event", "EXEC_STREAM_INCOMPLETE"));
            return;
          }
          resolve(exitCode);
        });
      },
    );

    req.on("error", (err: NodeJS.ErrnoException) => {
      reject(err.code === "ETIMEDOUT" ? new APIError(408, "Exec request timed out") : err);
    });
    req.write(body);
    req.end();
  });
}

/** POSIX single-quote escaping. Safe-token chars pass through verbatim;
 *  anything else gets wrapped in '…' with embedded `'` rewritten as `'\''`. */
function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_./:=@%+,-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

interface DesktopRecord {
  running: boolean;
  width?: number | null;
  height?: number | null;
  url?: string;
  viewOnlyUrl?: string;
}

/** Parse `WxH` (e.g. 1920x1080) and check the bounds the server enforces, so a typo
 *  fails before a round trip that would start the desktop at the wrong size. */
export function parseResolution(value: string): { width: number; height: number } {
  const m = /^(\d+)[xX](\d+)$/.exec(value.trim());
  if (!m) throw new Error(`Invalid resolution "${value}": use WxH, e.g. 1920x1080`);
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (width < 640 || width > 3840) throw new Error(`Resolution width must be 640-3840 (got ${width})`);
  if (height < 480 || height > 2160) throw new Error(`Resolution height must be 480-2160 (got ${height})`);
  return { width, height };
}

interface SnapshotRecord {
  id: string; name: string; projectId: string; region: string; status: string;
  poolSize: number; readyCount: number; error?: string; scope?: string;
  /** Restorable in any project of any workspace with the same owner (same region). */
  accountWide?: boolean;
}
// Old values, still accepted (and ignored) by `snapshot --scope` and `snapshot-scope`.
const SNAPSHOT_SCOPES = ["user", "workspace", "project"];
function parseSnapshotScope(value: string): string {
  if (!SNAPSHOT_SCOPES.includes(value)) throw new Error(`Scope must be one of: ${SNAPSHOT_SCOPES.join(", ")}`);
  return value;
}
function parseWarmCount(value: string): number {
  if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > 10) throw new Error("Warm copies must be an integer between 1 and 10");
  return Number(value);
}
async function waitForSnapshot(id: string): Promise<SnapshotRecord> {
  const deadline = Date.now() + 20 * 60_000;
  while (Date.now() < deadline) {
    const snapshot = await api.get<SnapshotRecord>(`/api/sandbox-snapshots/${id}`);
    if (snapshot.status === "failed") throw new Error(snapshot.error || "Snapshot capture failed");
    if (snapshot.status === "ready") return snapshot;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`Snapshot is still processing. Check it with lizard sandbox snapshots.`);
}
async function waitForSandbox(id: string, target: string): Promise<{ id: string; status: string }> {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    const sandbox = await api.get<{ id: string; status: string; pauseError?: string | null }>(`/api/sandboxes/${id}`);
    if (sandbox.status === target) return sandbox;
    if (!["running", "pausing", "paused", "resuming"].includes(sandbox.status)) throw new Error(`Sandbox ${id} is ${sandbox.status}`);
    // A failed pause puts the sandbox back to running with pauseError set (a new pause clears it).
    if (target === 'paused' && sandbox.status === 'running' && sandbox.pauseError) throw new Error(`Pause failed: ${sandbox.pauseError}`);
    if (target === 'running' && sandbox.status === 'paused') throw new Error(sandbox.pauseError || 'Resume failed; the saved checkpoint is retained. Retry resume.');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`Sandbox ${id} is still processing; check its status.`);
}
