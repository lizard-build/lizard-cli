import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import ora from "../lib/spinner.js";
import { Command } from "commander";
import { api, withScope } from "../lib/api.js";
import { resolveProjectScope } from "../lib/resolve.js";
import { success, isJSONMode, printJSON } from "../lib/format.js";

export function registerConfig(program: Command) {
  const config = program.command("config").description("Manage project configuration");

  config
    .command("apply")
    .description("Apply lizard-config.json to the project")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .option("-f, --file <path>", "Path to config file (default: lizard-config.json)")
    .option("--dry-run", "Show what would change without applying")
    .action(async (opts) => {
      const filePath = opts.file
        ? path.resolve(opts.file)
        : path.join(process.cwd(), "lizard-config.json");

      // Throw instead of error()+exit so the central handler in index.ts
      // emits a JSON error envelope in --json / non-TTY mode.
      if (!fs.existsSync(filePath)) {
        throw new Error(`Config file not found: ${filePath}`);
      }

      let config: any;
      try {
        config = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      } catch (e: any) {
        throw new Error(`Failed to parse config file: ${e.message}`);
      }

      const { projectId, scope } = await resolveProjectScope(opts.project);

      if (opts.dryRun) {
        printJSON({ dryRun: true, projectId, config });
        return;
      }

      const spinner = ora("Applying config...").start();
      try {
        const result = await api.post<{ services: any[]; addons: any[]; revision: number }>(
          withScope(`/api/projects/${projectId}/config:apply`, scope),
          config,
        );
        spinner.stop();

        if (isJSONMode()) {
          printJSON(result);
          return;
        }

        // The platform answers with the full rows of every service and addon the file names
        // (no per-field `changed` list), so show those, with their changed fields when given.
        const touched = [
          ...(result.services || []).map((s: any) => ({ name: s.name ?? s.id, changed: s.changed })),
          ...(result.addons || []).map((a: any) => ({ name: a.instanceName ?? a.name ?? a.id, changed: a.changed })),
        ];

        if (touched.length === 0) {
          success("Config applied — nothing changed");
        } else {
          success(`Config applied (revision ${result.revision})`);
          for (const t of touched) {
            console.log(`  ${chalk.cyan(t.name)}${Array.isArray(t.changed) && t.changed.length > 0 ? `: ${t.changed.join(", ")}` : ""}`);
          }
        }
      } catch (e: any) {
        spinner.stop();
        // Throw to the central handler so --json / non-TTY callers get the
        // error envelope instead of a bare human line (matches the guards above).
        throw new Error(`Failed to apply config: ${e.message}`);
      }
    });
}
