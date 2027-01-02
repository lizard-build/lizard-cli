import chalk from "chalk";
import fs from "node:fs";
import { Command, InvalidArgumentError, Option } from "commander";
import { api } from "../lib/api.js";
import { resolveProjectId } from "../lib/config.js";
import { success, info, isJSONMode, printJSON, table, timeAgo, fail } from "../lib/format.js";

// Sandbox schedules: the platform wakes a paused sandbox on a timer, once at a time or on a webhook,
// runs a prompt (the coding agent) or a shell command in it, and puts it back to sleep. Server: /api/sandboxes/:id/schedules
// and /api/sandbox-schedules/:sid.

interface Schedule {
  id: string; sandboxId: string; name: string | null;
  every: string | null; cron: string | null; timezone: string;
  at?: string | null; webhook?: boolean; webhookUrl?: string | null;
  kind: "prompt" | "command"; prompt: string | null; command: string | null;
  agent: string | null; model: string | null; timeoutSeconds: number; keepMemory: boolean;
  enabled: boolean; disabledReason: string | null; nextRunAt: string | null; running: boolean;
  lastRunAt: string | null; lastStatus: string | null; consecutiveFailures: number; skippedCount: number;
}

interface Run {
  scheduleId: string; sandboxId: string;
  command?: string | null; prompt?: string | null; agent?: string | null;
  id: string; status: string; woke: boolean; slept: boolean; startedAt: string; endedAt: string | null;
  durationMs: number | null; exitCode: number | null; conversationId: string | null; output: string | null; error: string | null;
}

/** "10m", "90s", "2h", or plain seconds -> seconds. */
function parseDuration(v: string): number {
  const m = v.trim().toLowerCase().match(/^(\d+)\s*(s|m|h|d)?$/);
  if (!m) throw new InvalidArgumentError("Use e.g. 30s, 10m, 2h");
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s") as "s"];
}

/** --daily-at "09:00" [--weekdays] as the cron the server runs: what the dashboard's "Daily at" makes. */
export function dailyCron(at: string, weekdays: boolean): string {
  const m = String(at).trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!m) fail(`--daily-at takes a time as HH:MM (24 h), e.g. 09:00; got "${at}"`, 2, "USAGE");
  return `${Number(m![2])} ${Number(m![1])} * * ${weekdays ? "1-5" : "*"}`;
}

// sv-SE writes a date as 2027-01-31 14:30.
const clock = (iso: string, timeZone: string) => new Date(iso).toLocaleString("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" });
const when = (s: Schedule) => (s.webhook ? "on a webhook" : s.at ? `once at ${clock(s.at, s.timezone)} (${s.timezone})` : s.every ? `every ${s.every}` : `cron ${s.cron}${s.timezone !== "UTC" ? ` (${s.timezone})` : ""}`);
const what = (s: Schedule | Run) => {
  const text = s.command ?? s.prompt;
  if (text == null) return chalk.dim("Not recorded");
  const one = text.replace(/\s+/g, " ").trim();
  return `${s.command == null ? chalk.cyan(s.agent ?? "agent") : chalk.magenta("$")} ${one.length > 50 ? one.slice(0, 49) + "…" : one}`;
};
const inFuture = (iso: string) => {
  const s = Math.round((Date.parse(iso) - Date.now()) / 1000);
  if (s <= 0) return "now";
  if (s < 60) return `in ${s}s`;
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  if (s < 86400) return `in ${Math.round(s / 3600)}h`;
  return `in ${Math.round(s / 86400)}d`;
};
const runStatus = (st: string | null) =>
  !st ? chalk.dim("-") : st === "succeeded" ? chalk.green(st) : st === "running" ? chalk.yellow(st) : chalk.red(st);

function printSchedule(s: Schedule) {
  console.log(`${chalk.bold(s.id)}${s.name ? `  ${s.name}` : ""}  ${s.enabled ? chalk.green("on") : chalk.dim("off")}`);
  console.log(`  sandbox   ${s.sandboxId}`);
  console.log(`  when      ${when(s)}${s.enabled && s.nextRunAt ? chalk.dim(`  (next ${inFuture(s.nextRunAt)})`) : ""}`);
  if (s.webhookUrl) console.log(`  webhook   ${s.webhookUrl}`);
  console.log(`  runs      ${what(s)}`);
  console.log(`  timeout   ${s.timeoutSeconds}s${s.keepMemory ? "   sleeps with memory" : ""}`);
  if (s.lastRunAt) console.log(`  last run  ${runStatus(s.running ? "running" : s.lastStatus)} ${chalk.dim(timeAgo(s.lastRunAt))}`);
  if (s.disabledReason) console.log(chalk.yellow(`  off: ${s.disabledReason}`));
}

function addTaskOptions(c: Command, forCreate: boolean) {
  return c
    .option("--every <interval>", "How often: 1m minimum, e.g. 5m, 1h, 1d")
    .option("--cron <expr>", 'Cron instead: "m h dom mon dow", e.g. "*/5 * * * *", "0 9 * * mon-fri", @daily')
    .option("--daily-at <HH:MM>", "Once a day at this time instead (24 h, in --tz; UTC by default)")
    .option("--weekdays", "With --daily-at: Monday to Friday only")
    .option("--at <time>", 'Once, at this time: "14:30" (the next one) or "2027-01-31 14:30", in --tz (UTC by default)')
    .option("--in <duration>", "Once, this long from now, e.g. 30m, 2h", parseDuration)
    .option("--webhook", "On each POST to the address this prints")
    .option("--tz <zone>", "Time zone for --daily-at, --at and --cron (IANA name, e.g. Europe/Berlin)")
    .option("--prompt <text>", "Run the coding agent with this prompt (a new conversation each run)")
    .option("--prompt-file <path>", "Read the prompt from a file")
    .option("--command <cmd>", "Run this shell command instead (in /workspace, as root)")
    .option("--agent <agent>", "Agent for --prompt (codex, claude, ...)")
    .option("-m, --model <model>", "Model for --prompt")
    .option("--effort <level>", "Reasoning effort for --prompt (minimal, low, medium, high, xhigh)")
    .option("--timeout <duration>", forCreate ? "Stop a run after this long (default 10m)" : "Stop a run after this long", parseDuration)
    // Memory pauses are off for now: a schedule always sleeps files-only. Both flags stay
    // accepted (out of the help) so older scripts still run; --keep-memory is not sent.
    .addOption(new Option("--keep-memory").hideHelp())
    .addOption(new Option("--files-only").hideHelp())
    .option("--name <name>", "A label for the schedule");
}

/**
 * The schedule options of `lizard sandbox create`: a schedule is set when a sandbox is created.
 * The same options as `sandbox schedule`, except the two whose names `create` already uses for
 * the sandbox itself: --run-timeout (create's --timeout is the sandbox's lifetime) and
 * --schedule-name.
 */
export function addCreateScheduleOptions(c: Command): Command {
  return c
    .option("--every <interval>", "Schedule: wake the sandbox this often and run --command or --prompt (1m minimum, e.g. 5m, 1h, 1d)")
    .option("--cron <expr>", 'Schedule by cron instead: "m h dom mon dow", e.g. "0 9 * * mon-fri", @daily')
    .option("--daily-at <HH:MM>", "Once a day at this time instead (24 h, in --tz; UTC by default)")
    .option("--weekdays", "With --daily-at: Monday to Friday only")
    .option("--at <time>", 'Once, at this time: "14:30" (the next one) or "2027-01-31 14:30", in --tz (UTC by default)')
    .option("--in <duration>", "Once, this long from now, e.g. 30m, 2h", parseDuration)
    .option("--webhook", "On each POST to the address this prints")
    .option("--tz <zone>", "Time zone for --daily-at, --at and --cron (IANA name, e.g. Europe/Berlin)")
    .option("--command <cmd>", "Schedule: run this shell command (in /workspace, as root)")
    .option("--prompt <text>", "Schedule: run the coding agent with this prompt, a new conversation each run (needs an agent template: -t claude, codex, ...)")
    .option("--prompt-file <path>", "Schedule: read the prompt from a file")
    .option("--agent <agent>", "Agent for --prompt (codex, claude, ...)")
    .option("-m, --model <model>", "Model for --prompt")
    .option("--effort <level>", "Reasoning effort for --prompt (minimal, low, medium, high, xhigh)")
    .option("--run-timeout <duration>", "Schedule: stop a run after this long (default 10m)", parseDuration)
    .option("--schedule-name <name>", "A label for the schedule");
}

/** The schedule a `sandbox create` asked for, checked before anything is created; null: none. */
export function createScheduleBody(opts: Record<string, any>): Record<string, unknown> | null {
  const timing = timings(opts).length > 0;
  if (opts.weekdays && !opts.dailyAt) fail("--weekdays goes with --daily-at HH:MM, e.g. --daily-at 09:00 --weekdays", 2, "USAGE");
  const task = [opts.prompt, opts.promptFile, opts.command].some((value) => value !== undefined);
  const extras = ["tz", "weekdays", "agent", "model", "effort", "runTimeout", "scheduleName"].filter((k) => opts[k] !== undefined);
  if (!timing && !task) {
    if (extras.length) fail("These options belong to a schedule: add --every 10m (or another of its times, see --help) and --command \"...\" (or --prompt)", 2, "USAGE");
    return null;
  }
  if (!timing) fail(`Say when the schedule runs: ${WHEN}`, 2, "USAGE");
  if (!task) fail("Say what the schedule runs: --command \"...\" or --prompt \"...\"", 2, "USAGE");
  return taskBody({ ...opts, timeout: opts.runTimeout, name: opts.scheduleName });
}

/** Sets the schedule on a sandbox that was just created. The created schedule, or the error text. */
export async function scheduleNewSandbox(sandboxId: string, body: Record<string, unknown>): Promise<{ schedule?: Schedule; error?: string }> {
  // The sandbox's row lands a moment after its create answers: one retry.
  for (let attempt = 0; ; attempt++) {
    try {
      return { schedule: await api.post<Schedule>(`/api/sandboxes/${sandboxId}/schedules`, body) };
    } catch (e: any) {
      if (attempt === 0 && e?.status === 404) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      return { error: String(e?.message ?? e) };
    }
  }
}

/** One line for `sandbox create`'s output. */
export const scheduleLine = (s: Schedule) => `${s.id}: ${when(s)}${s.webhookUrl ? `, POST ${s.webhookUrl}` : s.nextRunAt ? `, ${s.at ? "" : "first run "}${inFuture(s.nextRunAt)}` : ""}`;

const WHEN = '--every 5m, --daily-at 09:00, --cron "*/5 * * * *", --at 14:30, --in 30m or --webhook';
const timings = (opts: Record<string, unknown>) => ["every", "cron", "dailyAt", "at", "in", "webhook"].filter((k) => opts[k] !== undefined);

function taskBody(opts: Record<string, any>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (timings(opts).length > 1) fail("Give one of --every, --daily-at, --cron, --at, --in and --webhook", 2, "USAGE");
  if ([opts.command, opts.prompt, opts.promptFile].filter((value) => value !== undefined).length > 1) {
    fail("Give one of --command, --prompt and --prompt-file", 2, "USAGE");
  }
  if (opts.every) body.every = opts.every;
  if (opts.cron) body.cron = opts.cron;
  if (opts.dailyAt) {
    body.cron = dailyCron(opts.dailyAt, !!opts.weekdays);
  } else if (opts.weekdays) fail("--weekdays goes with --daily-at HH:MM", 2, "USAGE");
  if (opts.at) body.at = opts.at;
  if (opts.in !== undefined) body.at = new Date(Date.now() + opts.in * 1000).toISOString();
  if (opts.webhook) body.webhook = true;
  if (opts.tz) body.timezone = opts.tz;
  if (opts.promptFile) body.prompt = fs.readFileSync(opts.promptFile, "utf8");
  if (opts.prompt) body.prompt = opts.prompt;
  if (opts.command) body.command = opts.command;
  if (opts.agent) body.agent = opts.agent;
  if (opts.model) body.model = opts.model;
  if (opts.effort) body.reasoningEffort = opts.effort;
  if (opts.timeout !== undefined) body.timeoutSeconds = opts.timeout;
  if (opts.filesOnly) body.keepMemory = false;
  if (opts.name) body.name = opts.name;
  return body;
}

export function registerSandboxScheduleCommands(sb: Command) {
  addTaskOptions(
    sb.command("schedule")
      .argument("<id>", "Sandbox ID")
      .description("Wake a sandbox on a timer, once at a time or on a webhook, run a prompt or command in it, and put it back to sleep"),
    true,
  )
    .option("--disabled", "Create it switched off")
    .addHelpText("after", `
Each run: a paused sandbox is woken (about a second), the prompt or command runs, and the
sandbox goes back to sleep (files only: processes end). A sandbox that was already running is
left running. You pay only while it is awake. Files in /workspace carry over between runs.

A timed run that is still going when the next one is due makes that one skip. Five failed runs
in a row switch the schedule off.

--at and --in run once; the schedule is then off. Give it a new --at with schedule-set to use
it again.

--webhook prints an address. Each POST to it starts a run; whoever has the address can do that,
so keep it secret (schedule-set --new-webhook-url replaces it). What was sent is in the file
$LIZARD_EVENTS, a JSON array with one item per event, and at the end of a prompt. Events that arrive during a
run wait, and the next run gets all of them.

This does not change the sandbox's lifetime: one that is deleted at the end of it takes its
schedules along. Create it with --on-timeout pause, or make both at once with
\`lizard sandbox create --every 10m --command "..."\`.

Examples:
  lizard sandbox schedule sb_abc123 --every 5m --prompt "Continue the research in /workspace/research; append findings to notes.md"
  lizard sandbox schedule sb_abc123 --cron "0 9 * * mon-fri" --tz Europe/Berlin --command "./report.sh"
  lizard sandbox schedule sb_abc123 --at 14:30 --tz Europe/Berlin --agent claude --prompt "Go on with the task in TODO.md"
  lizard sandbox schedule sb_abc123 --webhook --command 'python3 /workspace/on_event.py "$LIZARD_EVENTS"'`)
    .action(async (id: string, opts) => {
      if (!timings(opts).length) fail(`Say when: ${WHEN}`, 2, "USAGE");
      if (!opts.prompt && !opts.promptFile && !opts.command) fail("Say what to run: --prompt \"...\" or --command \"...\"", 2, "USAGE");
      const body = taskBody(opts);
      if (opts.disabled) body.enabled = false;
      const s = await api.post<Schedule>(`/api/sandboxes/${id}/schedules`, body);
      if (isJSONMode()) return printJSON(s);
      success(`Scheduled ${chalk.bold(s.id)}: ${when(s)}${s.nextRunAt ? `, ${s.at ? "" : "first run "}${inFuture(s.nextRunAt)}` : ""}`);
      if (s.webhookUrl) console.log(s.webhookUrl);
      info(chalk.dim(`  lizard sandbox schedule-run ${s.id}    run it now`));
      info(chalk.dim(`  lizard sandbox schedule-runs ${s.id}   see how runs went`));
    });

  sb.command("schedules")
    .argument("[id]", "Only this sandbox's schedules")
    .description("List sandbox schedules")
    .action(async (id?: string) => {
      const { schedules } = id
        ? await api.get<{ schedules: Schedule[] }>(`/api/sandboxes/${id}/schedules`)
        : await api.get<{ schedules: Schedule[] }>(`/api/sandbox-schedules`);
      if (isJSONMode()) return printJSON(schedules);
      if (!schedules.length) return info("No schedules. Set one: lizard sandbox schedule <id> --every 10m --command \"...\"");
      table(["id", "sandbox", "when", "runs", "next", "last"], schedules.map((s) => [
        s.id, s.sandboxId, when(s), what(s),
        s.running ? chalk.yellow("running") : !s.enabled ? chalk.dim("off") : s.nextRunAt ? inFuture(s.nextRunAt) : "-",
        s.lastRunAt ? `${runStatus(s.lastStatus)} ${chalk.dim(timeAgo(s.lastRunAt))}` : chalk.dim("-"),
      ]));
    });

  sb.command("schedule-show")
    .argument("<scheduleId>", "Schedule ID (sch_...)")
    .description("Show a schedule")
    .action(async (sid: string) => {
      const s = await api.get<Schedule>(`/api/sandbox-schedules/${sid}`);
      if (isJSONMode()) return printJSON(s);
      printSchedule(s);
      const text = s.kind === "prompt" ? s.prompt : s.command;
      if (text) console.log(chalk.dim(`\n${text}`));
    });

  addTaskOptions(
    sb.command("schedule-set")
      .argument("<scheduleId>", "Schedule ID (sch_...)")
      .description("Change a schedule: timing, what it runs, or switch it on/off"),
    false,
  )
    .option("--on", "Switch it on")
    .option("--off", "Switch it off")
    .option("--new-webhook-url", "Replace the address of a --webhook schedule; the old one stops")
    .action(async (sid: string, opts) => {
      const body = taskBody(opts);
      if (opts.on) body.enabled = true;
      if (opts.off) body.enabled = false;
      if (opts.newWebhookUrl) body.newWebhookUrl = true;
      if (!Object.keys(body).length) fail("Nothing to change: give an option, e.g. --every 10m or --off", 2, "USAGE");
      const s = await api.patch<Schedule>(`/api/sandbox-schedules/${sid}`, body);
      if (isJSONMode()) return printJSON(s);
      success(`Updated ${chalk.bold(s.id)}`);
      printSchedule(s);
    });

  sb.command("schedule-run")
    .argument("<scheduleId>", "Schedule ID (sch_...)")
    .description("Run a schedule now (also switches it back on)")
    .option("--wait", "Wait for the run to finish and print it")
    .action(async (sid: string, opts) => {
      const before = await api.get<{ runs: Run[] }>(`/api/sandbox-schedules/${sid}/runs?limit=1`);
      const s = await api.post<Schedule>(`/api/sandbox-schedules/${sid}/run`, {});
      if (!opts.wait) {
        if (isJSONMode()) return printJSON(s);
        return success(`Run of ${chalk.bold(sid)} queued: it starts within a few seconds. See it: lizard sandbox schedule-runs ${sid}`);
      }
      const prev = before.runs[0]?.id;
      let run: Run | undefined;
      for (let i = 0; i < 24 * 60 * 6; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        const { runs } = await api.get<{ runs: Run[] }>(`/api/sandbox-schedules/${sid}/runs?limit=1`);
        if (runs[0] && runs[0].id !== prev) { run = runs[0]; if (run.endedAt) break; }
      }
      if (isJSONMode()) return printJSON(run ?? null);
      if (run) printRun(run, true);
    });

  sb.command("schedule-runs")
    .argument("[scheduleId]", "Schedule ID (sch_...). Without one: the project's latest runs, across its schedules")
    .description("Show a schedule's recent runs, or the project's latest runs across all its schedules; --output prints the latest run's output")
    .option("-n, --limit <n>", "How many runs to show (up to 200)", "20")
    .option("-o, --output", "Print the latest run's output in full")
    .option("-p, --project <id>", "Without a schedule ID: this project (name, slug, or ID) instead of the linked one")
    .action(async (sid: string | undefined, opts) => {
      const limit = Math.min(Math.max(Math.trunc(Number(opts.limit) || 20), 1), 200);
      if (!sid) {
        // The server sorts the whole project before limiting. Surface any read failure.
        const projectId = await resolveProjectId(opts.project);
        const { runs: rows } = await api.get<{ runs: Run[] }>(`/api/sandbox-schedules/runs?projectId=${encodeURIComponent(projectId)}&limit=${limit}`);
        if (isJSONMode()) return printJSON(rows);
        if (!rows.length) return info("No runs yet. Set a schedule: lizard sandbox schedule <id> --every 10m --command \"...\"");
        if (opts.output) return printRun(rows[0], true);
        const worked = rows.reduce((n, r) => n + (r.durationMs ?? 0), 0);
        table(["started", "sandbox", "ran", "status", "worked", "schedule"], rows.map((run) => [
          timeAgo(run.startedAt), run.sandboxId, what(run), runStatus(run.status),
          run.durationMs != null ? `${Math.round(run.durationMs / 1000)}s` : "-", run.scheduleId,
        ]));
        return info(chalk.dim(`${rows.length} run${rows.length === 1 ? "" : "s"}, ${Math.round(worked / 1000)}s worked in total`));
      }
      const { runs } = await api.get<{ runs: Run[] }>(`/api/sandbox-schedules/${sid}/runs?limit=${limit}`);
      if (isJSONMode()) return printJSON(runs);
      if (!runs.length) return info("No runs yet.");
      if (opts.output) return printRun(runs[0], true);
      table(["run", "status", "started", "took", "exit", "note"], runs.map((r) => [
        r.id, runStatus(r.status), timeAgo(r.startedAt), r.durationMs != null ? `${Math.round(r.durationMs / 1000)}s` : "-",
        r.exitCode != null ? String(r.exitCode) : "-",
        (r.error ?? (r.output ?? "").trim().split("\n").pop() ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 60),
      ]));
    });

  sb.command("unschedule")
    .alias("schedule-rm")
    .argument("<scheduleId>", "Schedule ID (sch_...)")
    .description("Delete a schedule")
    .action(async (sid: string) => {
      await api.delete(`/api/sandbox-schedules/${sid}`);
      if (isJSONMode()) return printJSON({ id: sid, deleted: true });
      success(`Schedule ${chalk.bold(sid)} deleted`);
    });
}

function printRun(r: Run, full: boolean) {
  const took = r.durationMs != null ? `${Math.round(r.durationMs / 1000)}s` : "still running";
  console.log(`${chalk.bold(r.id)}  ${runStatus(r.status)}  ${chalk.dim(`${timeAgo(r.startedAt)}, ${took}${r.exitCode != null ? `, exit ${r.exitCode}` : ""}${r.woke ? ", woke the sandbox" : ""}${r.slept ? ", back asleep" : ""}`)}`);
  if (r.conversationId) console.log(chalk.dim(`  conversation ${r.conversationId}`));
  if (r.error) console.log(chalk.red(`  ${r.error}`));
  if (full && r.output) console.log(`\n${r.output.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")}`);
}
