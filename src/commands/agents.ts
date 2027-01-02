import chalk from "chalk";
import ora from "../lib/spinner.js";
import open from "open";
import { Command } from "commander";
import * as p from "@clack/prompts";
import { api, APIError } from "../lib/api.js";
import { resolveProjectId } from "../lib/config.js";
import { success, info, isJSONMode, printJSON, table, timeAgo } from "../lib/format.js";

// Built-in coding agents (platform: server/src/routes/agents.ts), Boat-style.
//
//   lizard agents login codex        connect your ChatGPT (device code) for this project
//   lizard agents status             what is connected
//   lizard agents logout codex
//   lizard agents login chatgpt --new           one more account; a run that is out of usage goes on with the next
//   lizard agents use codex --account work      which one runs first
//   lizard sandbox prompt <id> "…"   run Codex in a sandbox and stream what it does
//   lizard sandbox conversations <id>
//   lizard sandbox interrupt <id>
//
// Credentials belong to a project, per user: what you connect signs in your sandboxes in that
// project only (the linked one, or -p). The platform keeps the refresh token and hands a
// sandbox only a short-lived access token per run.

// Agents that can run today; the platform lists the rest as coming (GET /agents).
const PROVIDERS = ["codex", "claude", "grok", "pi", "opencode", "prime"] as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Short names for the credential pool. "codex" is the old name of the ChatGPT login.
const KIND_ALIASES: Record<string, string> = {
  chatgpt: "chatgpt", codex: "chatgpt", claude: "claude", grok: "grok", kimi: "kimi",
  openai: "openai_key", anthropic: "anthropic_key", openrouter: "openrouter_key",
  llmgateway: "llmgateway_key", deepseek: "deepseek_key", moonshot: "moonshot_key", xai: "xai_key",
};
// Subscriptions signed in to with a code (`lizard agents login`).
const DEVICE_LOGINS: Record<string, { name: string; code: string }> = {
  chatgpt: { name: "ChatGPT", code: "Enter the code" },
  grok: { name: "Grok", code: "Confirm the code" }, // xAI's link brings the code along
};
const kindOf = (name: string) => {
  const k = KIND_ALIASES[name] ?? (Object.values(KIND_ALIASES).includes(name) ? name : null);
  if (!k) throw new Error(`Unknown credential '${name}'. Use one of: ${Object.keys(KIND_ALIASES).filter((x) => x !== "codex").join(", ")}.`);
  return k;
};

interface AgentEvent {
  seq: number; ts: string; type: string; conversationId: string; promptId: string;
  text?: string; tool?: string; input?: string | null; output?: string | null; exitCode?: number | null;
  error?: string; detail?: string; model?: string | null; usage?: { input_tokens?: number; output_tokens?: number; cost_usd?: number } | null;
}
/** One of several accounts of a subscription. */
interface Account {
  id: string; account: string | null; name: string | null; plan: string | null; status: string;
  connectedAt: number | null; connectedBy: string | null; inUse: boolean; limitedUntil: number | null; // ms
}
interface Credential {
  kind: string; label: string; type: string; hint: string | null; connected: boolean; status: string | null; account: string | null; plan: string | null;
  accounts?: Account[];
}
interface Pool {
  credentials: Credential[];
  harnesses: { harness: string; label: string; mode: string; accepts: string[]; available: boolean; authKind: string | null; activeCredentials: string[]; ready: boolean; defaultModel: string | null; defaultEffort: string | null }[];
}

function checkProvider(p: string) {
  if (!(PROVIDERS as readonly string[]).includes(p)) throw new Error(`Unknown agent '${p}'. Available: ${PROVIDERS.join(", ")}.`);
}

function checkConversationId(c: string) {
  if (!/^conv_[a-f0-9]{16}$/.test(c)) throw new Error(`Invalid conversation id '${c}': expected conv_ and 16 hex characters (see \`lizard sandbox conversations <id>\`).`);
}

const nameOf = (a: Account) => a.name ?? a.account ?? a.id;
function accountStatus(a: Account): string {
  if (a.status !== "connected") return chalk.yellow("sign in again");
  if (a.limitedUntil && a.limitedUntil > Date.now()) return chalk.yellow(`no usage until ${new Date(a.limitedUntil).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" })}`);
  return a.inUse ? chalk.green("in use") : chalk.dim("next in turn");
}

/** The account someone names by its ID, its address or the name they gave it, among these credentials. */
async function findAccount(base: string, query: string, kinds: (pool: Pool) => string[]): Promise<{ kind: string; account: Account }> {
  const pool = await api.get<Pool>(base), q = query.trim().toLowerCase(), among = kinds(pool);
  const all = pool.credentials.filter((c) => among.includes(c.kind)).flatMap((c) => (c.accounts ?? []).map((account) => ({ kind: c.kind, account })));
  const byId = all.filter((x) => x.account.id === query);
  const found = byId.length ? byId : all.filter(({ account: a }) => [a.name, a.account].some((n) => n?.toLowerCase() === q));
  if (found.length === 1) return found[0];
  const list = (found.length ? found : all).map((x) => `${nameOf(x.account)} (${x.account.id})`).join(", ");
  throw new Error(found.length ? `More than one account is called '${query}'. Use its ID: ${list}.`
    : all.length ? `No account '${query}'. Connected: ${list}.` : `No account '${query}': none is connected here.`);
}

const agentsPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/agents`;
// `lizard agents` and its subcommands both take -p, and commander hands it to `agents` even when
// it comes after the subcommand's name: a subcommand's own opts never have it.
const projectOption = (cmd: Command): string | undefined => cmd.optsWithGlobals().project;

async function showPool(project?: string) {
  const r = await api.get<Pool>(agentsPath(await resolveProjectId(project)));
  if (isJSONMode()) return printJSON(r);
  const label = (k: string) => r.credentials.find((c) => c.kind === k)?.label ?? k;
  info(chalk.bold("Credentials") + chalk.dim("  — connect once, every agent that accepts it can use it"));
  table(["Credential", "Status", "Account"], r.credentials.flatMap((c) => (c.accounts?.length ?? 0) > 1 ? c.accounts!.map((a, i) => [
    i ? "" : c.label, accountStatus(a), [a.name, a.account, a.plan, chalk.dim(a.id)].filter(Boolean).join(" · "),
  ]) : [[
    c.label, c.connected ? chalk.green("connected") : c.status === "reauth_required" ? chalk.yellow("sign in again") : chalk.dim("—"),
    c.connected ? [c.account, c.plan].filter(Boolean).join(" · ") || "" : "",
  ]]));
  info("");
  info(chalk.bold("Agents"));
  table(["Agent", "Uses", "Accepts", "Default model"], r.harnesses.map((h) => [
    h.available ? h.label : chalk.dim(`${h.label} (coming soon)`),
    h.ready ? chalk.green(h.activeCredentials.map(label).join(" + ")) : h.available ? chalk.yellow("no credential") : chalk.dim("—"),
    chalk.dim(`${h.mode === "one" ? "one of" : "any of"}: ${h.accepts.map(label).join(", ")}`),
    [h.defaultModel, h.defaultEffort].filter(Boolean).join(" · ") || chalk.dim("agent default"),
  ]));
}

/** What a sign-in says about the account it is for: one more, one already connected, or (nothing) the one in use. */
async function accountBody(base: string, kind: string, opts: { new?: boolean; account?: string }): Promise<{ account?: string }> {
  if (opts.new && opts.account) throw new Error("Give one of --new and --account.");
  if (opts.new) return { account: "new" };
  return opts.account ? { account: (await findAccount(base, opts.account, () => [kind])).account.id } : {};
}

export function registerAgents(program: Command) {
  const ag = program.command("agents")
    .description("Coding agents in sandboxes: your credentials in this project (ChatGPT, Claude, Grok, API keys) and per-agent defaults")
    .option("-p, --project <id>", "Project (name, slug or ID). Defaults to the linked project")
    .action(async (opts) => showPool(opts.project));

  ag.command("status")
    .option("-p, --project <id>", "Project (name, slug or ID). Defaults to the linked project")
    .description("Show connected credentials and which agents can run")
    .action(async (_opts, cmd: Command) => showPool(projectOption(cmd)));

  ag.command("login")
    .argument("[credential]", "Subscription to sign in to (chatgpt or grok)", "chatgpt")
    .option("-p, --project <id>", "Project (name, slug or ID). Defaults to the linked project")
    .option("--new", "Add one more account next to those connected, instead of replacing the one in use")
    .option("--account <account>", "Sign this account in again (its address, name or ID)")
    .option("--open", "Open the sign-in page in your browser")
    .description("Sign in to your ChatGPT (used by Codex) or Grok subscription with a device code")
    .action(async (name: string, opts, cmd: Command) => {
      const kind = kindOf(name);
      if (kind === "claude") throw new Error("Claude subscriptions are added with a token: run `claude setup-token`, then `lizard agents add claude`.");
      const login = DEVICE_LOGINS[kind];
      if (!login) throw new Error(`'${name}' is added with \`lizard agents add ${name}\`.`);
      const base = agentsPath(await resolveProjectId(projectOption(cmd)));
      const start = await api.post<{ loginId: string; verificationUrl: string; userCode: string; interval: number; expiresAt: number }>(
        `${base}/credentials/${kind}/login`, await accountBody(base, kind, opts),
      );
      if (isJSONMode()) printJSON(start);
      else {
        info(`1. Open ${chalk.bold(start.verificationUrl)} and sign in to ${login.name}`);
        info(`2. ${login.code} ${chalk.bold.cyan(start.userCode)}  ${chalk.dim(`(expires in ${Math.max(1, Math.round((start.expiresAt - Date.now()) / 60_000))} minutes)`)}`);
        info(chalk.dim("   Only approve it if you started this login yourself."));
      }
      if (opts.open) await open(start.verificationUrl).catch(() => {});
      const spinner = isJSONMode() ? null : ora("Waiting for you to approve…").start();
      for (;;) {
        await sleep(Math.max(2, start.interval) * 1000);
        const r = await api.get<{ status: string; email?: string | null; plan?: string | null }>(
          `${base}/credentials/${kind}/login/${start.loginId}`,
        ).catch((e) => { spinner?.stop(); throw e; });
        if (r.status === "pending") continue;
        spinner?.stop();
        if (r.status === "connected") {
          if (isJSONMode()) printJSON(r);
          else success(`${login.name} connected${r.email ? ` as ${r.email}` : ""}${r.plan ? ` (${r.plan})` : ""}.`);
          return;
        }
        throw new Error(`The code expired before it was approved. Run \`lizard agents login ${kind}\` again.`);
      }
    });

  ag.command("add")
    .argument("<credential>", "claude | anthropic | openai | openrouter | llmgateway | deepseek | moonshot | xai")
    .option("-p, --project <id>", "Project (name, slug or ID). Defaults to the linked project")
    .option("--key <value>", "The key or token (otherwise read from stdin, or asked for)")
    .option("--new", "For claude: add one more account next to those connected, instead of replacing the one in use")
    .option("--account <account>", "For claude: a new token for this account (its address, name or ID)")
    .description("Add an API key, or a Claude subscription token from `claude setup-token`")
    .action(async (name: string, opts, cmd: Command) => {
      const kind = kindOf(name);
      if (DEVICE_LOGINS[kind]) throw new Error(`${DEVICE_LOGINS[kind].name} is added by signing in: \`lizard agents login ${kind}\`.${kind === "grok" ? " For an xAI API key: `lizard agents add xai`." : ""}`);
      const base = agentsPath(await resolveProjectId(projectOption(cmd)));
      if ((opts.new || opts.account) && kind !== "claude") throw new Error("--new and --account are for subscriptions: an API key is one of a kind.");
      const account = await accountBody(base, kind, opts);
      let key: string | undefined = opts.key;
      if (!key && !process.stdin.isTTY) key = (await new Promise<string>((res) => { let d = ""; process.stdin.on("data", (c) => (d += c)); process.stdin.on("end", () => res(d)); })).trim();
      if (!key) {
        if (kind === "claude") info(chalk.dim("Run `claude setup-token` on your machine and paste the token it prints (sk-ant-oat01-…)."));
        const v = await p.password({ message: `${name === "claude" ? "Claude subscription token" : `${name} API key`}:` });
        if (p.isCancel(v)) return;
        key = String(v).trim();
      }
      const r = await api.put<{ kind: string; account: string }>(`${base}/credentials/${kind}`, { apiKey: key, ...account });
      if (isJSONMode()) printJSON(r); else success(`Added ${name} (${r.account}).`);
    });

  ag.command("remove")
    .alias("logout")
    .argument("<credential>", "chatgpt | claude | grok | anthropic | openai | openrouter | llmgateway | deepseek | moonshot | xai")
    .option("-p, --project <id>", "Project (name, slug or ID). Defaults to the linked project")
    .option("--account <account>", "Only this account of the subscription (its address, name or ID)")
    .option("--all", "Every account of the subscription")
    .description("Remove a credential from this project")
    .action(async (name: string, opts, cmd: Command) => {
      const kind = kindOf(name), base = agentsPath(await resolveProjectId(projectOption(cmd)));
      if (opts.account) {
        const { account } = await findAccount(base, opts.account, () => [kind]);
        await api.delete(`${base}/credentials/${kind}/accounts/${account.id}`);
        if (isJSONMode()) return printJSON({ kind, account: account.id, disconnected: true });
        return success(`Removed ${nameOf(account)}.`);
      }
      if (!opts.all) {
        const accounts = (await api.get<Pool>(base)).credentials.find((c) => c.kind === kind)?.accounts ?? [];
        if (accounts.length > 1) throw new Error(`${name} has ${accounts.length} accounts: ${accounts.map(nameOf).join(", ")}. Name one with --account, or remove them with --all.`);
      }
      await api.delete(`${base}/credentials/${kind}`);
      if (isJSONMode()) printJSON({ kind, disconnected: true }); else success(`Removed ${name}.`);
    });

  ag.command("rename")
    .argument("<account>", "An account of a subscription: its address, name or ID")
    .argument("<name>", "What to call it, e.g. work (\"\" to clear)")
    .option("-p, --project <id>", "Project (name, slug or ID). Defaults to the linked project")
    .description("Name an account of a subscription")
    .action(async (query: string, name: string, opts, cmd: Command) => {
      const base = agentsPath(await resolveProjectId(projectOption(cmd)));
      const { kind, account } = await findAccount(base, query, (pool) => pool.credentials.map((c) => c.kind));
      const r = await api.patch(`${base}/credentials/${kind}/accounts/${account.id}`, { name: name.trim() || null });
      if (isJSONMode()) printJSON(r); else success(name.trim() ? `${account.account ?? account.id} is now called ${name.trim()}.` : `${account.account ?? account.id} has no name now.`);
    });

  ag.command("use")
    .argument("<agent>", "codex | claude | grok | pi | opencode | prime | kimi")
    .option("-p, --project <id>", "Project (name, slug or ID). Defaults to the linked project")
    .option("--credential <name>", "For Codex, Claude Code and Grok: which credential to use")
    .option("--account <account>", "Which account of its subscription runs first (address, name or ID); every agent that uses the subscription follows")
    .option("-m, --model <model>", "Default model (\"none\" to clear)")
    .option("--effort <level>", "Default reasoning effort (\"none\" to clear)")
    .description("Set an agent's credential, account and default model/effort")
    .addHelpText("after", `
With several accounts of a subscription (\`lizard agents login chatgpt --new\`), a run starts on the
first one that has usage left. When that runs out, the run goes on with the next one.

Examples:
  lizard agents use codex --credential chatgpt --model gpt-5.3-codex
  lizard agents use claude --account work@example.com`)
    .action(async (agent: string, opts, cmd: Command) => {
      const body: Record<string, string | null> = {};
      if (opts.credential) body.authKind = kindOf(opts.credential);
      if (opts.model) body.defaultModel = opts.model === "none" ? null : opts.model;
      if (opts.effort) body.defaultEffort = opts.effort === "none" ? null : opts.effort;
      if (!Object.keys(body).length && !opts.account) throw new Error("Nothing to set: pass --credential, --account, --model or --effort.");
      const base = agentsPath(await resolveProjectId(projectOption(cmd)));
      let r: unknown;
      if (opts.account) {
        const { kind, account } = await findAccount(base, opts.account, (pool) => {
          const harness = pool.harnesses.find((h) => h.harness === agent);
          if (!harness) throw new Error(`Unknown agent '${agent}'.`);
          return harness.accepts;
        });
        r = await api.post(`${base}/credentials/${kind}/accounts/${account.id}/use`, {});
      }
      if (Object.keys(body).length) r = await api.put(`${base}/harnesses/${agent}`, body);
      if (isJSONMode()) printJSON(r); else success(`Updated ${agent}.`);
    });
}

function render(e: AgentEvent, verbose: boolean) {
  switch (e.type) {
    case "running":
      if (e.detail) info(chalk.dim(`… ${e.detail}`));
      break;
    case "queued":
      info(chalk.dim("… queued behind the turn already running in this conversation"));
      break;
    case "tool_call":
      if (e.tool === "command_execution") info(chalk.dim(`$ ${e.input ?? ""}`));
      else info(chalk.dim(`• ${e.tool}${e.input ? `: ${e.input}` : ""}`));
      break;
    case "tool_result":
      if (typeof e.exitCode === "number" && e.exitCode !== 0) info(chalk.yellow(`  exit ${e.exitCode}`));
      if (verbose && e.output) info(chalk.dim(e.output.trimEnd().split("\n").map((l) => `  ${l}`).join("\n")));
      break;
    case "response":
      process.stdout.write(`\n${e.text ?? ""}\n\n`);
      break;
  }
}

/**
 * One page of a conversation's events. The agent keeps working in the sandbox while we
 * watch, so a dropped connection or a 5xx must not end the watch: retry for about two
 * minutes before giving up.
 */
async function pollEvents(id: string, conversationId: string, after: number) {
  const path = `/api/sandboxes/${id}/events?after=${after}&conversationId=${conversationId}&limit=500`;
  for (let attempt = 1; ; attempt++) {
    try {
      return await api.get<{ events: AgentEvent[]; next: number }>(path);
    } catch (e) {
      const transient = !(e instanceof APIError) || e.status === 429 || e.status >= 500;
      if (!transient || attempt >= 24) throw e;
      await sleep(Math.min(1000 * attempt, 5000));
    }
  }
}

export function registerSandboxAgentCommands(sb: Command) {
  sb.command("prompt")
    .argument("<id>", "Sandbox ID")
    .argument("<prompt...>", "What the agent should do")
    .option("--agent <provider>", `Agent (${PROVIDERS.join(", ")}). Default: codex, or with -c the conversation's own agent`)
    .option("-c, --conversation <id>", "Continue this conversation")
    .option("--new", "Start a new conversation")
    .option("-m, --model <model>", "Model to use")
    .option("--effort <level>", "Reasoning effort (minimal, low, medium, high, xhigh)")
    .option("--cwd <dir>", "Working directory in the sandbox", "/workspace")
    .option("-v, --verbose", "Also print command output")
    .option("--no-wait", "Return once the prompt is accepted")
    .description("Run a coding agent in the sandbox and stream what it does")
    .addHelpText("after", `
Runs on your own credentials for the sandbox's project (see \`lizard agents\`).
Use a sandbox created with \`-t codex\`. Ctrl-C stops watching; the agent keeps working —
stop it with \`lizard sandbox interrupt <id>\`.

Examples:
  lizard sandbox prompt sb_abc123 "add a health check endpoint and test it"
  lizard sandbox prompt sb_abc123 -c conv_0123456789abcdef "now add a README section"`)
    .action(async (id: string, words: string[], opts) => {
      if (opts.agent) checkProvider(opts.agent);
      if (opts.conversation) checkConversationId(opts.conversation);
      // A conversation continues with the agent that started it: another agent would be handed
      // that agent's session id to resume.
      if (opts.conversation && !opts.new) {
        const { conversations } = await api.get<{ conversations: { id: string; provider: string }[] }>(`/api/sandboxes/${id}/conversations`);
        const own = conversations.find((c) => c.id === opts.conversation)?.provider;
        if (own && opts.agent && opts.agent !== own) {
          throw new Error(`Conversation ${opts.conversation} runs ${own}, not ${opts.agent}. Drop --agent, or start a new conversation with --new.`);
        }
        opts.agent ??= own;
      }
      opts.agent ??= "codex";
      const body: Record<string, unknown> = { prompt: words.join(" "), provider: opts.agent, cwd: opts.cwd };
      if (opts.conversation) body.conversationId = opts.conversation;
      if (opts.new) body.new = true;
      if (opts.model) body.model = opts.model;
      if (opts.effort) body.reasoningEffort = opts.effort;
      const started = await api.post<{ promptId: string; conversationId: string; status: string }>(`/api/sandboxes/${id}/prompt`, body);
      if (!opts.wait) return isJSONMode() ? printJSON(started) : success(`Prompt ${started.promptId} ${started.status} in ${started.conversationId}`);
      if (!isJSONMode()) info(chalk.dim(`${opts.agent} · ${started.conversationId}`));

      process.once("SIGINT", () => {
        if (!isJSONMode()) info(chalk.dim(`\nStopped watching; the agent keeps working. Stop it: lizard sandbox interrupt ${id} -c ${started.conversationId}`));
        process.exit(130);
      });
      let after = 0;
      for (;;) {
        const r = await pollEvents(id, started.conversationId, after);
        after = r.next ?? after;
        for (const e of r.events) {
          if (e.promptId !== started.promptId) continue;
          if (isJSONMode()) { process.stdout.write(JSON.stringify(e) + "\n"); }
          else render(e, !!opts.verbose);
          if (e.type === "finished") {
            if (!isJSONMode()) {
              const u = e.usage ? chalk.dim(` · ${e.usage.input_tokens ?? 0} in / ${e.usage.output_tokens ?? 0} out tokens${typeof e.usage.cost_usd === "number" ? ` · $${e.usage.cost_usd.toFixed(4)}` : ""}`) : "";
              success(`Done${u}`);
              info(chalk.dim(`Continue: lizard sandbox prompt ${id} -c ${started.conversationId} "…"`));
            }
            return;
          }
          if (e.type === "failed") throw new Error(e.error ?? "The agent failed");
          if (e.type === "interrupted") { if (!isJSONMode()) info(chalk.yellow("Interrupted.")); process.exit(130); }
        }
        await sleep(r.events.length ? 300 : 1000);
      }
    });

  sb.command("conversations")
    .argument("<id>", "Sandbox ID")
    .description("List agent conversations in a sandbox, newest first")
    .action(async (id: string) => {
      const r = await api.get<{ conversations: { id: string; provider: string; updatedAt: string; preview: string; prompts: number; running: boolean; lastModel: string | null }[] }>(
        `/api/sandboxes/${id}/conversations`,
      );
      if (isJSONMode()) return printJSON(r);
      if (!r.conversations.length) return info(`No conversations yet. Start one: lizard sandbox prompt ${id} "…"`);
      table(["Conversation", "Agent", "Prompts", "State", "Updated", "Started with"], r.conversations.map((c) => [
        c.id, c.provider, String(c.prompts), c.running ? chalk.green("running") : "idle", timeAgo(c.updatedAt as any), c.preview.slice(0, 50),
      ]));
    });

  sb.command("interrupt")
    .argument("<id>", "Sandbox ID")
    .option("-c, --conversation <id>", "Only this conversation (default: every running one)")
    .description("Stop the agent's running turn (and anything queued behind it)")
    .action(async (id: string, opts) => {
      // The platform reads a malformed id as "every conversation": refuse it here.
      if (opts.conversation !== undefined) checkConversationId(opts.conversation);
      const r = await api.post<{ interrupted: string[] }>(`/api/sandboxes/${id}/interrupt`, opts.conversation ? { conversationId: opts.conversation } : {});
      if (isJSONMode()) return printJSON(r);
      success(r.interrupted.length ? `Interrupted ${r.interrupted.join(", ")}` : "Nothing was running.");
    });
}
