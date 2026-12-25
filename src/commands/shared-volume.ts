import chalk from "chalk";
import * as p from "@clack/prompts";
import { Command } from "commander";
import { api } from "../lib/api.js";
import { DEFAULT_REGION } from "../lib/config.js";
import { resolveProjectScope } from "../lib/resolve.js";
import { success, isJSONMode, printJSON, table, isTTY } from "../lib/format.js";

interface SharedVolumeAttachment {
  id: string;
  volumeId: string;
  sandboxId: string;
  path: string;
  readOnly: boolean;
  mounted: boolean;
  createdAt: string;
  lastError?: string;
}

interface SharedVolume {
  id: string;
  name: string;
  projectId: string;
  region: string;
  sizeGb: number;
  createdAt: string;
  allocatedBytes?: number | null;
  state?: string | null;
  attachments?: SharedVolumeAttachment[];
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function sizeGb(v: string): number {
  if (!/^\s*\d+\s*$/.test(v) || Number(v) < 1) throw new Error(`--size must be a whole number of GB (got ${v}).`);
  return Number(v);
}

/** A shared volume of the project by name or id. */
async function resolveSharedVolume(projectId: string, nameOrId: string): Promise<SharedVolume> {
  const { volumes } = await api.get<{ volumes: SharedVolume[] }>(`/api/shared-volumes?projectId=${encodeURIComponent(projectId)}`);
  const v = volumes.find((x) => x.id === nameOrId) ?? volumes.find((x) => x.name === nameOrId);
  if (!v) {
    const names = volumes.map((x) => x.name).join(", ");
    throw new Error(`No shared volume ${nameOrId} in this project.${names ? ` It has: ${names}.` : " Create one: lizard shared-volume create <name> --size <GB>"}`);
  }
  return v;
}

function attachedTo(v: SharedVolume): string {
  const a = v.attachments ?? [];
  if (!a.length) return chalk.dim("—");
  return a.map((x) => `${x.sandboxId}:${x.path}${x.readOnly ? " (ro)" : ""}`).join(", ");
}

export function registerSharedVolume(program: Command) {
  const sv = program
    .command("shared-volume")
    .alias("svol")
    .description("Shared volumes: one disk that several running sandboxes mount at the same time");

  sv.command("create <name>")
    .description("Create a shared volume (its full size is billed as storage from now until it is deleted)")
    .requiredOption("--size <gb>", "Size in GB", sizeGb)
    .option("-p, --project <id>", "Project name, slug, or ID")
    .option("--region <region>", "Region; must match the sandboxes that mount it", DEFAULT_REGION)
    .action(async (name: string, opts) => {
      if (!NAME_RE.test(name)) throw new Error("Name: lowercase letters, digits and dashes, starting with a letter or digit (at most 63).");
      const { projectId } = await resolveProjectScope(opts.project);
      const v = await api.post<SharedVolume>("/api/shared-volumes", {
        projectId, name, sizeGb: opts.size, region: opts.region,
      });
      if (isJSONMode()) return printJSON(v);
      success(`Shared volume ${v.name} created (${v.sizeGb} GB, ${v.region}, ${v.id})`);
      console.log(`  Attach it: lizard shared-volume attach ${v.name} <sandbox-id> --path /mnt/${v.name}`);
    });

  sv.command("list")
    .alias("ls")
    .description("List the project's shared volumes and where they are mounted")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      const { volumes } = await api.get<{ volumes: SharedVolume[] }>(`/api/shared-volumes?projectId=${encodeURIComponent(projectId)}`);
      if (isJSONMode()) return printJSON(volumes);
      if (!volumes.length) return console.log("No shared volumes. Create one: lizard shared-volume create <name> --size <GB>");
      table(["Name", "Size", "Region", "Mounted in"], volumes.map((v) => [v.name, `${v.sizeGb} GB`, v.region, attachedTo(v)]));
    });

  sv.command("show <volume>")
    .description("Show a shared volume: space used and the sandboxes that mount it")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (nameOrId: string, opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      const v0 = await resolveSharedVolume(projectId, nameOrId);
      const v = await api.get<SharedVolume>(`/api/shared-volumes/${v0.id}`);
      if (isJSONMode()) return printJSON(v);
      console.log(`${chalk.bold(v.name)} ${chalk.dim(v.id)}`);
      console.log(`  Size:    ${v.sizeGb} GB${v.allocatedBytes != null ? chalk.dim(` (${(v.allocatedBytes / 2 ** 30).toFixed(1)} GB taken on disk)`) : ""}`);
      console.log(`  Region:  ${v.region}`);
      if (v.state) console.log(`  State:   ${v.state}`);
      const a = v.attachments ?? [];
      if (!a.length) return console.log("  Not mounted in any sandbox.");
      table(["Sandbox", "Path", "Mode", "Mounted"], a.map((x) => [
        x.sandboxId, x.path, x.readOnly ? "read-only" : "read/write",
        x.mounted ? "yes" : chalk.yellow(x.lastError ? `no: ${x.lastError}` : "no"),
      ]));
    });

  sv.command("rm <volume>")
    .alias("delete")
    .description("Delete a shared volume and all its data (detach it from every sandbox first)")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .option("-y, --yes", "Skip confirmation")
    .action(async (nameOrId: string, opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      const v = await resolveSharedVolume(projectId, nameOrId);
      const a = v.attachments ?? [];
      if (a.length) {
        throw new Error(`Shared volume "${v.name}" is mounted in ${a.map((x) => x.sandboxId).join(", ")}. Detach it first: lizard shared-volume detach ${v.name} <sandbox-id>`);
      }
      if (!opts.yes && isTTY() && !isJSONMode()) {
        const ok = await p.confirm({ message: `Delete shared volume ${chalk.bold(v.name)} and all its files? This cannot be undone.`, initialValue: false });
        if (p.isCancel(ok) || !ok) process.exit(5);
      }
      const r = await api.delete<{ deleted: string }>(`/api/shared-volumes/${v.id}`);
      if (isJSONMode()) return printJSON(r);
      success(`Shared volume ${v.name} deleted`);
    });

  sv.command("attach <volume> <sandbox-id>")
    .description("Mount a shared volume in a running sandbox of the same project")
    .requiredOption("--path <path>", "Where to mount it in the sandbox, e.g. /mnt/team")
    .option("--read-only", "Mount it read-only (enforced on the volume's side)")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (nameOrId: string, sandboxId: string, opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      const v = await resolveSharedVolume(projectId, nameOrId);
      const a = await api.post<SharedVolumeAttachment>(`/api/sandboxes/${encodeURIComponent(sandboxId)}/shared-volumes`, {
        volumeId: v.id, path: opts.path, ...(opts.readOnly ? { readOnly: true } : {}),
      });
      if (isJSONMode()) return printJSON(a);
      success(`${v.name} mounted in ${sandboxId} at ${a.path}${a.readOnly ? " (read-only)" : ""}`);
    });

  sv.command("detach <volume> <sandbox-id>")
    .description("Unmount a shared volume from a sandbox (pending writes are saved first)")
    .option("-p, --project <id>", "Project name, slug, or ID")
    .action(async (nameOrId: string, sandboxId: string, opts) => {
      const { projectId } = await resolveProjectScope(opts.project);
      const v = await resolveSharedVolume(projectId, nameOrId);
      const r = await api.delete<Record<string, unknown>>(`/api/sandboxes/${encodeURIComponent(sandboxId)}/shared-volumes/${v.id}`);
      if (isJSONMode()) return printJSON(r);
      success(`${v.name} detached from ${sandboxId}`);
    });
}
