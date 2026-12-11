import { describe, expect, test } from "vitest";
import { execa } from "execa";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";

// Coding agents read skills through a pipe: stdout is not a terminal there.
const run = (...args: string[]) =>
  execa("npx", ["tsx", "src/index.ts", ...args], {
    env: { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "lizard-skill-")), NO_UPDATE_NOTIFIER: "1", npm_config_update_notifier: "false" },
    stdin: "ignore",
  });

describe("lizard skills get through a pipe", () => {
  test("prints the reference as markdown", async () => {
    const { stdout } = await run("skills", "get", "core", "--ref", "sandboxes");
    expect(stdout.startsWith("# Sandboxes in depth")).toBe(true);
  }, 30_000);

  test("prints the skill as markdown", async () => {
    const { stdout } = await run("skills", "get", "core");
    expect(stdout.startsWith("---\nname: lizard-core")).toBe(true);
  }, 30_000);

  test("still prints JSON when --json is asked for", async () => {
    const { stdout } = await run("--json", "skills", "get", "core", "--ref", "sdk");
    expect(JSON.parse(stdout)).toMatchObject({ name: "core", ref: "sdk" });
  }, 30_000);
});
