#!/usr/bin/env node

import { Command } from "commander";
import chalk from "chalk";
import { setJSONMode, isJSONMode, error } from "./lib/format.js";
import { requireAuth, isLoggedIn } from "./lib/auth.js";
import { api, getRequestToken, setBaseURL, setAccessToken, APIError, isProjectDeletedError, isAccountScopeError } from "./lib/api.js";
import { checkForUpdateInBackground, runBackgroundUpdate, CURRENT_VERSION } from "./lib/updater.js";

const BANNER = chalk.rgb(16, 185, 129)(
  [
    "╔═══════════════════════════════════════════════════╗",
    "║                                                   ║",
    "║    ██╗     ██╗███████╗ █████╗ ██████╗ ██████╗     ║",
    "║    ██║     ██║╚══███╔╝██╔══██╗██╔══██╗██╔══██╗    ║",
    "║    ██║     ██║  ███╔╝ ███████║██████╔╝██║  ██║    ║",
    "║    ██║     ██║ ███╔╝  ██╔══██║██╔══██╗██║  ██║    ║",
    "║    ███████╗██║███████╗██║  ██║██║  ██║██████╔╝    ║",
    "║    ╚══════╝╚═╝╚══════╝╚═╝  ╚═╝╚═╝  ╚═╝╚═════╝     ║",
    "║                                                   ║",
    "╚═══════════════════════════════════════════════════╝",
  ].join("\n"),
);

// Pointer shown at the top of `lizard --help` (and mirrored in the --help --json
// schema dump). Steers AI agents to the version-matched embedded skill instead
// of guessing commands from flag docs alone.
const AGENTS_HELP = [
  chalk.bold("Start here (for AI agents):"),
  "  " + chalk.cyan("lizard skills get core"),
  "",
  chalk.dim(
    "  Skills ship with the CLI (always version-matched) and cover sandboxes and the full app",
  ),
  chalk.dim(
    "  lifecycle — deploy, link, addons, logs, scaling, secrets, domains — with",
  ),
  chalk.dim(
    "  copy-paste examples. Prefer this over guessing commands from flag docs alone.",
  ),
  chalk.dim(
    "  For more depth: lizard skills get core --ref sandboxes | deploys | sdk",
  ),
].join("\n");

// Compact form of the same pointer, shown on every subcommand's `--help` so the
// per-command flag docs never read as the whole story. Mirrors the `agents`
// block that `--help --json` already emits for every command; one tight line so
// it sits above a subcommand's Usage without crowding it.
const AGENTS_HELP_COMPACT =
  chalk.bold("For AI agents:") +
  " run " +
  chalk.cyan("lizard skills get core") +
  chalk.dim(" for version-matched usage and examples.");

/** Attach the compact agents pointer to every (nested) subcommand's help. */
function addAgentsPointerToSubcommands(cmd: Command) {
  for (const sub of cmd.commands) {
    sub.addHelpText("before", AGENTS_HELP_COMPACT + "\n");
    addAgentsPointerToSubcommands(sub);
  }
}

// Commands (alphabetical by command name)
import { registerAdd } from "./commands/add.js";
import { registerBilling } from "./commands/billing.js";
import { registerBrowser } from "./commands/browser.js";
import { registerConfig } from "./commands/config.js";
import { registerDocs } from "./commands/docs.js";
import { registerDomain } from "./commands/domain.js";
import { registerEvents } from "./commands/events.js";
import { registerGha } from "./commands/gha.js";
import { registerGit } from "./commands/git.js";
import { registerInit } from "./commands/init.js";
import { registerKeys } from "./commands/keys.js";
import { registerLink } from "./commands/link.js";
import { registerLogin } from "./commands/login.js";
import { registerLogout } from "./commands/logout.js";
import { registerLogs } from "./commands/logs.js";
import { registerMetrics } from "./commands/metrics.js";
import { registerOpen } from "./commands/open.js";
import { registerPort } from "./commands/port.js";
import { registerProjects } from "./commands/projects.js";
import { registerPs } from "./commands/ps.js";
import { registerRedeploy } from "./commands/redeploy.js";
import { registerRegions } from "./commands/regions.js";
import { registerPause } from "./commands/pause.js";
import { registerRestart } from "./commands/restart.js";
import { registerRun } from "./commands/run.js";
import { registerS3 } from "./commands/s3.js";
import { registerFn } from "./commands/fn.js";
import { registerSandbox } from "./commands/sandbox.js";
import { registerAgents } from "./commands/agents.js";
import { registerScale } from "./commands/scale.js";
import { registerSleep } from "./commands/sleep.js";
import { registerSecrets } from "./commands/secrets.js";
import { registerService } from "./commands/service.js";
import { registerSkill } from "./commands/skill.js";
import { registerSSH } from "./commands/ssh.js";
import { registerStatus } from "./commands/status.js";
import { registerUnlink } from "./commands/unlink.js";
import { registerUp } from "./commands/up.js";
import { registerUpgrade } from "./commands/upgrade.js";
import { registerVolume } from "./commands/volume.js";
import { registerSharedVolume } from "./commands/shared-volume.js";
import { registerWhoami } from "./commands/whoami.js";
import { registerSupport } from "./commands/support.js";
import { printSupportInbox, wantsSupportHint, regionAccessHint, SUPPORT_HINT } from "./lib/support.js";
import { registerWorkspace } from "./commands/workspace.js";

const program = new Command();

program
  .name("lizard")
  .description("Lizard CLI — deploy and manage apps on Lizard")
  .version(CURRENT_VERSION)
  .addHelpText("before", BANNER + "\n\n" + AGENTS_HELP + "\n")
  .configureHelp({
    subcommandTerm: (cmd) => {
      const alias = cmd.aliases()[0];
      return alias ? `${cmd.name()}|${alias}` : cmd.name();
    },
  })
  .option("--json", "Output in JSON format (combine with --help to dump machine-readable command schema for agents)")
  .hook("preAction", async (thisCommand, actionCommand) => {
    const opts = thisCommand.opts();

    // Check for updates silently in background (shows notice after command)
    if (actionCommand.name() !== "upgrade") {
      checkForUpdateInBackground();
    }

    // JSON mode: explicit flag or non-TTY stdout
    if (opts.json || !process.stdout.isTTY) {
      setJSONMode(true);
    }

    // API URL override
    if (process.env.LIZARD_API_URL) {
      setBaseURL(process.env.LIZARD_API_URL);
    }

    // Top-level commands that don't need auth. `status` prints the local link;
    // the optional workspace backfill silently no-ops when not authed.
    //
    // Walk up to the top-level ancestor so subcommands inherit (`skills list`
    // matches via `skills`). Leaf names like `git status` don't false-positive
    // because we check the ancestor's name, not the action's.
    const noAuth = new Set(["login", "logout", "upgrade", "help", "docs", "status", "skills"]);
    let topLevel: Command = actionCommand;
    while (topLevel.parent && topLevel.parent !== thisCommand) {
      topLevel = topLevel.parent;
    }
    if (noAuth.has(topLevel.name())) return;
    // Lizard Git with its own token (LIZARD_GIT_TOKEN: CI, agents): no Lizard sign-in needed.
    if (topLevel.name() === "git" && process.env.LIZARD_GIT_TOKEN) return;

    // Require auth — auto-triggers login flow if not logged in
    const creds = await requireAuth();
    setAccessToken(creds.accessToken);
  });

// Throw instead of process.exit so the catch in main() can emit JSON error
// envelopes. Must run BEFORE command registration: commander copies inherited
// settings (including the exit callback) at .command() creation time, so
// subcommands registered earlier would still process.exit() directly and
// bypass the JSON contract (empty stdout on `lizard up status --json` etc.).
program.exitOverride();

// Register all commands (alphabetical)
registerAdd(program);
registerBilling(program);
registerBrowser(program);
registerConfig(program);
registerDocs(program);
registerDomain(program);
registerEvents(program);
registerGha(program);
registerGit(program);
registerInit(program);
registerKeys(program);
registerLink(program);
registerLogin(program);
registerLogout(program);
registerLogs(program);
registerMetrics(program);
registerOpen(program);
registerPort(program);
registerProjects(program);
registerPs(program);
registerRedeploy(program);
registerRegions(program);
registerPause(program);
registerRestart(program);
registerRun(program);
registerS3(program);
registerFn(program);
registerSandbox(program);
registerAgents(program);
registerScale(program);
registerSleep(program);
registerSecrets(program);
registerService(program);
registerSkill(program);
registerSupport(program);
registerSSH(program);
registerStatus(program);
registerUnlink(program);
registerUp(program);
registerUpgrade(program);
registerVolume(program);
registerSharedVolume(program);
registerWhoami(program);
registerWorkspace(program);

// Root help already carries the full AGENTS_HELP block; mirror a compact pointer
// onto every subcommand so `lizard <cmd> --help` matches `--help --json` parity.
addAgentsPointerToSubcommands(program);

const EXIT_CODES: Record<string, string> = {
  "0": "success",
  "1": "generic error",
  "2": "auth (401/403)",
  "3": "not found (404)",
  "4": "timeout (408/504)",
  "5": "cancelled by user",
};

function isHelpJsonRequest(argv: string[]): boolean {
  const hasJson = argv.some((a) => a === "--json");
  if (!hasJson) return false;
  if (argv.some((a) => a === "--help" || a === "-h")) return true;
  // `lizard help [cmd] --json` — the built-in help command otherwise ignores
  // --json and prints the banner. Treat it as a schema-dump request too.
  const firstPositional = argv.slice(2).find((a) => !a.startsWith("-"));
  return firstPositional === "help";
}

/**
 * Drop the leading `help` command token (commander's built-in) so target
 * resolution sees the command the user actually asked about
 * (`lizard help service set --json` → resolve `service set`).
 */
function stripHelpToken(argv: string[]): string[] {
  const out = argv.slice();
  for (let i = 2; i < out.length; i++) {
    if (out[i].startsWith("-")) continue;
    if (out[i] === "help") out.splice(i, 1);
    break;
  }
  return out;
}

function collectValueFlags(cmd: Command, acc: Set<string>) {
  for (const opt of cmd.options as any[]) {
    if (opt.required || opt.optional) {
      if (opt.short) acc.add(opt.short);
      if (opt.long) acc.add(opt.long);
    }
  }
  for (const sub of cmd.commands) collectValueFlags(sub, acc);
}

function findTargetCommand(
  argv: string[],
  root: Command,
): { target: Command; unknown: string | null } {
  const valueFlags = new Set<string>();
  collectValueFlags(root, valueFlags);

  let cur: Command = root;
  for (let i = 2; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--help" || tok === "-h" || tok === "--json") continue;
    if (tok.startsWith("-")) {
      if (tok.includes("=")) continue;
      if (valueFlags.has(tok) && i + 1 < argv.length) i++;
      continue;
    }
    const sub = cur.commands.find(
      (c) => c.name() === tok || c.aliases().includes(tok),
    );
    if (!sub) {
      // Token isn't a subcommand. If `cur` takes positional arguments it's one
      // of those (`domain <hostname>`, `scale <service>`) — return cur's
      // schema. Otherwise it's an unknown command (the root has no positionals,
      // so `lizard deploy` lands here) — flag it so the caller errors instead
      // of silently dumping the root schema with exit 0.
      const acceptsArgs = ((cur as any).registeredArguments ?? []).length > 0;
      return { target: cur, unknown: acceptsArgs ? null : tok };
    }
    cur = sub;
  }
  return { target: cur, unknown: null };
}

function dumpOption(o: any) {
  return {
    flags: o.flags,
    long: o.long ?? null,
    short: o.short ?? null,
    description: o.description ?? "",
    takesValue: Boolean(o.required || o.optional),
    valueRequired: Boolean(o.required),
    defaultValue: o.defaultValue ?? null,
    choices: o.argChoices ?? null,
    negate: Boolean(o.negate),
  };
}

function dumpCommand(cmd: Command): any {
  const args = ((cmd as any).registeredArguments ?? []).map((a: any) => ({
    name: a.name(),
    description: a.description ?? "",
    required: Boolean(a.required),
    variadic: Boolean(a.variadic),
    defaultValue: a.defaultValue ?? null,
    choices: a.argChoices ?? null,
  }));
  return {
    name: cmd.name(),
    aliases: cmd.aliases(),
    description: cmd.description(),
    usage: cmd.usage(),
    arguments: args,
    options: (cmd.options as any[])
      .filter((o) => !o.hidden)
      .map(dumpOption),
    subcommands: cmd.commands
      .filter((c: any) => !c._hidden)
      .map(dumpCommand),
  };
}

/**
 * Write to stdout, then exit once the write has actually flushed.
 *
 * process.exit() discards writes that are still pending. When stdout is a pipe
 * — every agent, every script, every `| jq` — anything past the 64 KB pipe
 * buffer is written asynchronously, so exiting on the next line truncated the
 * payload mid-object. `lizard --help --json` is ~95 KB and was arriving as
 * exactly 65536 bytes of unparseable JSON, while the same command redirected
 * to a file came out whole.
 *
 * Callers must return straight after calling this: the exit happens in the
 * write callback, not synchronously.
 */
function writeAndExit(payload: string, code: number): void {
  process.stdout.write(payload, () => process.exit(code));
}

/** Support replies not seen yet, on stderr after the command (lib/support.ts). Skipped when not
 *  signed in and for `lizard support show`, which prints the thread itself. */
async function supportInbox(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  if (args[0] === "support" && args[1] === "show") return;
  if (["login", "logout", "upgrade", "help", "docs", "skills"].includes(args[0] ?? "")) return;
  if (!getRequestToken()) return;
  await printSupportInbox(() => api.get("/api/support/unread"));
}

async function main() {
  // Hidden entry point: detached child spawned by checkForUpdateInBackground.
  // Handled before commander so it never shows up in help or telemetry.
  if (process.argv.includes("__lizard-update")) {
    await runBackgroundUpdate();
    process.exit(0);
  }

  // Set JSON mode from argv *before* parseAsync so the catch block below
  // honors --json even when commander rejects before our preAction hook
  // fires (e.g. unknown command, malformed global flag). Non-TTY auto-mode
  // stays in preAction — `lizard --help | less` shouldn't suddenly emit JSON.
  if (process.argv.includes("--json")) {
    setJSONMode(true);
  }

  // `lizard --version --json` — commander handles -V/--version itself with a
  // raw string; agents asking for JSON should get JSON.
  if (
    process.argv.includes("--json") &&
    (process.argv.includes("--version") || process.argv.includes("-V"))
  ) {
    writeAndExit(
      JSON.stringify({ cli: "lizard", version: CURRENT_VERSION }, null, 2) + "\n",
      0,
    );
    return;
  }

  if (isHelpJsonRequest(process.argv)) {
    const { target, unknown } = findTargetCommand(
      stripHelpToken(process.argv),
      program,
    );
    if (unknown) {
      writeAndExit(
        JSON.stringify(
          {
            error: {
              code: "UNKNOWN_COMMAND",
              status: null,
              message: `Unknown command '${unknown}'. Run \`lizard --help --json\` to list available commands.`,
              body: null,
            },
          },
          null,
          2,
        ) + "\n",
        3,
      );
      return;
    }
    const isRoot = target === program;
    const out = {
      cli: "lizard",
      version: CURRENT_VERSION,
      agents: {
        start: "lizard skills get core",
        note: "Skills ship with this CLI version and cover sandboxes and the full app lifecycle (deploy, link, addons, logs, scaling, secrets, domains) with copy-paste examples. Prefer this over guessing commands from flag docs alone. For more depth: `lizard skills get core --ref sandboxes|deploys|sdk`.",
      },
      command: dumpCommand(target),
      globalOptions: isRoot
        ? []
        : (program.options as any[]).filter((o) => !o.hidden).map(dumpOption),
      exitCodes: EXIT_CODES,
    };
    writeAndExit(JSON.stringify(out, null, 2) + "\n", 0);
    return;
  }

  try {
    await program.parseAsync(process.argv);
    await supportInbox();
  } catch (err: any) {
    // Commander throws for --help, --version, etc. — ignore those
    if (err.code === "commander.helpDisplayed" || err.code === "commander.version") {
      process.exit(0);
    }

    // Commander usage errors (missing argument, unknown option, bare group
    // command). Commander has already written its message / help text to
    // stderr; in JSON mode also emit a parseable envelope on stdout.
    if (typeof err.code === "string" && err.code.startsWith("commander.")) {
      const exitCode = err.exitCode ?? 1;
      const bareGroup = err.code === "commander.help"; // help({error:true}) — no subcommand given
      if (isJSONMode() && exitCode !== 0) {
        writeAndExit(
          JSON.stringify(
            {
              error: {
                code: bareGroup ? "MISSING_SUBCOMMAND" : err.code,
                status: null,
                message: bareGroup
                  ? "Missing subcommand. Run the command with --help --json to list available subcommands."
                  : err.message || String(err),
                body: null,
              },
            },
            null,
            2,
          ) + "\n",
          exitCode,
        );
        return;
      }
      process.exit(exitCode);
    }

    // Project moved to trash: the backend rejects every write to it. Surface a
    // clear next step instead of the raw "Project is being deleted" 409.
    const projectDeleted = isProjectDeletedError(err);
    // A scoped key on an account-level surface. Not a permissions mistake to retry:
    // billing is one balance and one set of cards shared by every workspace, so no
    // scope can cover it. Say which key would work instead of just refusing.
    const accountScope = isAccountScopeError(err);
    // Node's fetch (undici) throws a bare "fetch failed" and hides the real
    // reason (ECONNREFUSED, ENOTFOUND, connect timeout…) on err.cause. Unwrap
    // it so the user sees something actionable instead of just "fetch failed".
    const causeDetail = err?.cause?.code || err?.cause?.message;
    const baseMsg = err.message || String(err);
    // A workspace's own limits (set by its owner with `lizard workspace limits`): say where to
    // see them and what frees room, since retrying as is fails the same way.
    const limitCode = err instanceof APIError ? err.code : undefined;
    const msg = projectDeleted
      ? "This project is being deleted — create a new one with `lizard init`."
      : accountScope && process.argv.includes("keys") && process.argv.includes("create")
        // Seen with a coding agent on 11 Dec 2026: its CLI was signed in with a project key, so
        // creating a key for the SDK failed and it stopped. Give it the routes that work.
        ? `${baseMsg}\n  This CLI is signed in with a key limited to specific workspaces or projects, and such a key cannot make keys. Create one at https://lizard.build/settings/account-api-keys, or run \`lizard login\` with your own account and try again.`
      : accountScope
        ? `${baseMsg}\n  Your key is limited to specific workspaces or projects. Run this with an unscoped key, or see per-workspace spend with \`lizard metrics\`.`
      : limitCode === "WORKSPACE_SANDBOX_LIMIT"
        ? `${baseMsg}\n  \`lizard sandbox list\` shows them; \`lizard sandbox pause <id>\` or \`lizard sandbox rm <id>\` frees one. Limits: \`lizard workspace limits <workspace>\`.`
      : limitCode === "TRIAL_SIZE_RUNNING" || limitCode === "TRIAL_MEDIUM_RUNNING"
        ? `${baseMsg}\n  \`lizard sandbox list --all\` shows them; \`lizard sandbox pause <id>\` or \`lizard sandbox rm <id>\` frees one.`
      : limitCode === "TRIAL_SANDBOX_LIFETIME"
        ? `${baseMsg}\n  Use \`--timeout 3600000\` (1 hour) or less; trial sandboxes are deleted 1 hour after they are created at the latest.${typeof (err as any).body?.latestExpiresAt === "string" ? ` This one can live until ${(err as any).body.latestExpiresAt}.` : ""}`
      : limitCode === "region_unavailable"
        ? `${baseMsg}\n  ${regionAccessHint((err as APIError).body)}`
      : limitCode === "WORKSPACE_USAGE_LIMIT"
        ? `${baseMsg}\n  \`lizard workspace limits <workspace>\` shows use against the limits; \`lizard metrics\` shows each service. Free CPU/memory by stopping or scaling down a service, SSD by deleting data or a volume; the workspace owner can raise them.`
      : causeDetail && !baseMsg.includes(causeDetail)
        ? `${baseMsg} (${causeDetail})`
        : baseMsg;
    const apiErr = err instanceof APIError ? err : undefined;
    const status = apiErr?.status;
    const code =
      projectDeleted ? "PROJECT_DELETED" : apiErr?.code || err.code || err?.cause?.code || "ERROR";

    // Exit codes derived from APIError.status (or tagged error codes), not message text
    const isAuth = status === 401 || status === 403 || code === "NOT_AUTHENTICATED";

    const isNotFound = status === 404;
    // undici wraps the socket error, so the real code lives on err.cause.
    const netCode = err.code || err?.cause?.code;
    const isTimeout =
      status === 408 ||
      status === 504 ||
      err.name === "AbortError" ||
      netCode === "ETIMEDOUT" ||
      netCode === "UND_ERR_CONNECT_TIMEOUT";

    const exitCode = isAuth ? 2 : isNotFound ? 3 : isTimeout ? 4 : 1;
    // One optional line pointing at `lizard support open` (lib/support.ts says when not).
    // A closed region already says how to open a ticket, so the generic line would only repeat it.
    const showSupportHint = code !== "region_unavailable" && wantsSupportHint({ status, code, exitCode });

    if (isJSONMode()) {
      // Through writeAndExit, not console.log + exit: `body` carries the raw
      // API response and can exceed the pipe buffer on its own.
      writeAndExit(
        JSON.stringify(
          {
            error: {
              code,
              status: status ?? null,
              message: msg,
              body: apiErr?.body ?? null,
              ...(showSupportHint ? { support: SUPPORT_HINT } : {}),
            },
          },
          null,
          2,
        ) + "\n",
        exitCode,
      );
      return;
    }

    error(msg);
    if (showSupportHint) process.stderr.write(chalk.dim(SUPPORT_HINT) + "\n");
    await supportInbox();
    if (status === 401) {
      process.stderr.write("Run `lizard login` to re-authenticate.\n");
    }
    process.exit(exitCode);
  }
}

main();
