import chalk from "chalk";
import * as p from "@clack/prompts";
import { Command, Option } from "commander";
import { api, withScope, type ResourceScope } from "../lib/api.js";
import { getProjectLink } from "../lib/config.js";
import { getActiveService, resolveProjectScope, resolveService } from "../lib/resolve.js";
import { success, isJSONMode, printJSON, table, isTTY } from "../lib/format.js";

interface Secret {
  key: string;
  value: string;
}

/**
 * `lizard secrets` — secret management. Defaults to the linked service
 * scope, with --global for project-wide.
 *
 * Bare command without subcommand prints the secret list.
 * `--refs` lists `${{...}}` templates available in this scope.
 */
interface Scope {
  path: string;
  label: "project" | "service";
  projectId: string;
  serviceId?: string;
  serviceName?: string;
  /** serviceName came from the cwd link and may be stale (renamed elsewhere). */
  linkedService?: boolean;
  scope: ResourceScope;
}

async function resolveScope(
  projectFlag: string | undefined,
  serviceFlag: string | undefined,
  global: boolean,
): Promise<Scope> {
  const { projectId, scope: rs } = await resolveProjectScope(projectFlag);

  if (global) {
    return {
      path: withScope(`/api/projects/${projectId}/secrets`, rs),
      label: "project",
      projectId,
      scope: rs,
    };
  }

  if (serviceFlag) {
    const svc = await getActiveService(serviceFlag, projectId);
    return {
      path: withScope(`/api/apps/${svc.id}/secrets`, rs),
      label: "service",
      projectId,
      serviceId: svc.id,
      serviceName: svc.name,
      scope: rs,
    };
  }

  const link = getProjectLink();
  if (!link?.serviceId) {
    throw new Error(
      "No service linked. Pass --service <name>, run `lizard service link <name>`, or use --global.",
    );
  }
  // The linked service belongs to the linked project; for another project (-p) it is not a default.
  if (link.projectId !== projectId) {
    throw new Error(
      "The linked service belongs to another project. Pass --service <name> or use --global with --project.",
    );
  }
  return {
    path: withScope(`/api/apps/${link.serviceId}/secrets`, rs),
    label: "service",
    projectId,
    serviceId: link.serviceId,
    serviceName: link.serviceName || link.serviceId,
    linkedService: true,
    scope: rs,
  };
}

async function configApplySecrets(
  scope: Scope,
  secrets: Record<string, string | null>,
): Promise<void> {
  // config:apply keys services by their current name; a linked name may be stale, so
  // look the linked id up first.
  const serviceName =
    scope.label === "service" && scope.linkedService && scope.serviceId
      ? (await resolveService(scope.projectId, scope.serviceId)).name
      : scope.serviceName;
  const payload =
    scope.label === "project"
      ? { secrets: { shared: secrets } }
      : { secrets: { services: { [serviceName!]: secrets } } };
  await api.post(
    withScope(`/api/projects/${scope.projectId}/config:apply`, scope.scope),
    payload,
  );
}

function parsePairs(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq < 1) {
      throw new Error(
        `Invalid format: "${pair}". Use KEY=value (e.g. \`lizard secrets set DATABASE_URL=postgres://...\`).`,
      );
    }
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

/**
 * KEY=value lines of a .env file as { KEY: value }: skips blanks and comments, strips
 * `export `, trims the key and value, and takes a value in matching quotes without them.
 * Throws listing every line that is not KEY=value.
 */
export function parseEnvFile(input: string): Record<string, string> {
  const out: Record<string, string> = {};
  const bad: string[] = [];
  input.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const stripped = line.replace(/^export\s+/, "");
    const eq = stripped.indexOf("=");
    const key = eq > 0 ? stripped.slice(0, eq).trim() : "";
    if (!key || /\s/.test(key)) {
      bad.push(`line ${i + 1}: "${line.slice(0, 40)}"`);
      return;
    }
    out[key] = stripped.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
  });
  if (bad.length) {
    throw new Error(`Expected KEY=value, got ${bad.join(", ")}`);
  }
  return out;
}

export function registerSecrets(program: Command) {
  const cmd = program
    .command("secrets")
    .alias("secret")
    .description("Manage secrets (default scope: service; --global for project)")
    .option("--global", "Target the whole project")
    .option("--show", "Reveal values")
    .option("--ref", "List reference templates available in this scope")
    .addOption(new Option("--refs").hideHelp().implies({ ref: true }))
    .option("-s, --service <name>", "Service to scope to (overrides linked)")
    .option("-p, --project <id>", "Project to scope to")
    .addHelpText(
      "after",
      `
Notes:
  Secrets apply to running services without a rebuild — the service restarts to
  pick them up. Keys prefixed with NEXT_PUBLIC_* or VITE_* trigger a redeploy
  because they're baked into the client bundle at build time.`,
    )
    .action(async (opts) => {
      const scope = await resolveScope(opts.project, opts.service, opts.global);

      // --ref → list reference templates exposed by the platform
      if (opts.ref) {
        await printRefs(scope);
        return;
      }

      const secrets = await api.get<Secret[]>(scope.path);

      if (isJSONMode()) {
        printJSON(
          opts.show
            ? secrets
            : secrets.map((s) => ({ key: s.key, value: "***" })),
        );
        return;
      }

      if (secrets.length === 0) {
        console.log(
          `No ${scope.label} secrets. Use \`lizard secrets set KEY=value${opts.global ? " --global" : ""}\`.`,
        );
        return;
      }

      table(
        ["Key", "Value"],
        secrets.map((s) => [
          s.key,
          opts.show
            ? s.value
            : chalk.dim("•".repeat(Math.min(s.value.length, 20))),
        ]),
      );
    });

  cmd
    .command("list")
    .description("List secrets")
    .option("--global", "Target the whole project")
    .option("--show", "Reveal values")
    .option("--ref", "List reference templates available in this scope")
    .addOption(new Option("--refs").hideHelp().implies({ ref: true }))
    .option("-s, --service <name>", "Service to scope to (overrides linked)")
    .option("-p, --project <id>", "Project to scope to")
    .action(async (opts, sub) => {
      const inherited = sub.parent?.opts() || {};
      const scope = await resolveScope(
        opts.project ?? inherited.project,
        opts.service ?? inherited.service,
        opts.global || inherited.global,
      );
      // Without positional options the parent `secrets` command consumes --show/--ref
      // even after `list`, so read them from both.
      const show = opts.show || inherited.show;

      if (opts.ref || inherited.ref) {
        await printRefs(scope);
        return;
      }

      const secrets = await api.get<Secret[]>(scope.path);

      if (isJSONMode()) {
        printJSON(
          show
            ? secrets
            : secrets.map((s) => ({ key: s.key, value: "***" })),
        );
        return;
      }

      if (secrets.length === 0) {
        console.log(`No ${scope.label} secrets.`);
        return;
      }

      table(
        ["Key", "Value"],
        secrets.map((s) => [
          s.key,
          show
            ? s.value
            : chalk.dim("•".repeat(Math.min(s.value.length, 20))),
        ]),
      );
    });

  cmd
    .command("set")
    .argument("<pairs...>", "KEY=value pairs")
    .description("Set one or more secrets")
    .option("--global", "Target the whole project")
    .option("-s, --service <name>", "Service to scope to (overrides linked)")
    .option("-p, --project <id>", "Project to scope to")
    .action(async (pairs: string[], opts, sub) => {
      const inherited = sub.parent?.opts() || {};
      const scope = await resolveScope(
        opts.project ?? inherited.project,
        opts.service ?? inherited.service,
        opts.global || inherited.global,
      );
      const newSecrets = parsePairs(pairs);
      await configApplySecrets(scope, newSecrets);

      if (isJSONMode()) {
        printJSON({ updated: Object.keys(newSecrets), scope: scope.label });
      } else {
        success(`${Object.keys(newSecrets).length} ${scope.label} secret(s) updated`);
      }
    });

  cmd
    .command("delete")
    .alias("rm")
    .argument("<keys...>", "Secret keys to delete")
    .description("Delete one or more secrets")
    .option("--global", "Target the whole project")
    .option("-y, --yes", "Skip confirmation")
    .option("-s, --service <name>", "Service to scope to (overrides linked)")
    .option("-p, --project <id>", "Project to scope to")
    .action(async (keys: string[], opts, sub) => {
      const inherited = sub.parent?.opts() || {};
      const scope = await resolveScope(
        opts.project ?? inherited.project,
        opts.service ?? inherited.service,
        opts.global || inherited.global,
      );
      const existing = await api.get<Secret[]>(scope.path);
      const existingKeys = new Set(existing.map((s) => s.key));
      const notFound = keys.filter((k) => !existingKeys.has(k));
      if (notFound.length > 0) {
        throw new Error(`Secret(s) not found: ${notFound.join(", ")}`);
      }

      if (!opts.yes) {
        if (!isTTY()) throw new Error("Use -y to confirm in non-interactive mode");
        const summary = keys.length === 1 ? chalk.bold(keys[0]) : `${keys.length} keys`;
        const confirm = await p.confirm({
          message: `Delete ${summary} from ${chalk.bold(scope.label)} scope?`,
        });
        if (p.isCancel(confirm) || !confirm) process.exit(5);
      }

      const deletePayload: Record<string, null> = {};
      keys.forEach((k) => { deletePayload[k] = null; });
      await configApplySecrets(scope, deletePayload);

      if (isJSONMode()) {
        printJSON({ deleted: keys, scope: scope.label });
      } else {
        success(`${keys.length} ${scope.label} secret(s) deleted`);
      }
    });

  cmd
    .command("import")
    .description("Import secrets from stdin (KEY=value, one per line)")
    .option("--global", "Target the whole project")
    .option("-s, --service <name>", "Service to scope to (overrides linked)")
    .option("-p, --project <id>", "Project to scope to")
    .action(async (opts, sub) => {
      // Reading a TTY stdin waits for Ctrl+D forever — fail fast instead.
      if (process.stdin.isTTY) {
        throw new Error(
          "secrets import reads KEY=value lines from stdin. Pipe a file:\n" +
            "  lizard secrets import < .env",
        );
      }

      const inherited = sub.parent?.opts() || {};
      const scope = await resolveScope(
        opts.project ?? inherited.project,
        opts.service ?? inherited.service,
        opts.global || inherited.global,
      );

      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      const input = Buffer.concat(chunks).toString("utf-8");

      const newSecrets = parseEnvFile(input);

      if (!Object.keys(newSecrets).length) {
        throw new Error("No valid KEY=value pairs in input");
      }

      await configApplySecrets(scope, newSecrets);

      if (isJSONMode()) {
        printJSON({ imported: Object.keys(newSecrets), scope: scope.label });
      } else {
        success(`${Object.keys(newSecrets).length} ${scope.label} secret(s) imported`);
      }
    });
}

interface VarRef {
  template: string;
  description?: string;
  source?: string;
}

/**
 * Fetch the reference manifest from the backend so users know which
 * `${{...}}` templates are valid (e.g. `${{Postgres.DATABASE_URL}}`,
 * `${{api.LIZARD_PUBLIC_DOMAIN}}`). Backend endpoint:
 *   GET /api/projects/<id>/variables:refs
 *   GET /api/apps/<id>/variables:refs       (for service-scope)
 *
 * Returns a flat list of templates ready to copy-paste into secret values.
 */
async function printRefs(scope: Scope): Promise<void> {
  const endpoint =
    scope.label === "service" && scope.serviceId
      ? withScope(`/api/apps/${scope.serviceId}/variables:refs`, scope.scope)
      : withScope(`/api/projects/${scope.projectId}/variables:refs`, scope.scope);

  const refs = await api.get<VarRef[]>(endpoint);

  if (isJSONMode()) {
    printJSON(refs);
    return;
  }

  if (!refs.length) {
    console.log("No reference variables exposed in this scope.");
    return;
  }

  table(
    ["Template", "Source", "Description"],
    refs.map((r) => [chalk.cyan(r.template), r.source || "—", r.description || ""]),
  );
}
