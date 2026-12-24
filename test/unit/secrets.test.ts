import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseEnvFile } from "../../src/commands/secrets.js";

describe("parseEnvFile", () => {
  test("strips export, trims keys and values, unquotes matching quotes", () => {
    const input = [
      "# comment",
      "",
      'DATABASE_URL="postgres://u:p@h/db"',
      "export FOO=1",
      "BAR = 'two words'",
      "MIXED=\"a'",
      "EMPTY=",
      "EQ=a=b\r",
    ].join("\n");
    expect(parseEnvFile(input)).toEqual({
      DATABASE_URL: "postgres://u:p@h/db",
      FOO: "1",
      BAR: "two words",
      MIXED: "\"a'",
      EMPTY: "",
      EQ: "a=b",
    });
  });

  test("fails on lines that are not KEY=value, naming them", () => {
    expect(() => parseEnvFile("GOOD=1\nnot a pair\n=nokey\nTWO WORDS=x")).toThrow(/line 2.*line 3.*line 4/);
  });
});

let tmpDir: string;
let originalCwd: string;
let originalLizardHome: string | undefined;

beforeEach(() => {
  originalCwd = process.cwd();
  originalLizardHome = process.env.LIZARD_HOME;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lizard-secrets-test-"));
  process.env.LIZARD_HOME = tmpDir;
  process.chdir(tmpDir);
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalLizardHome === undefined) delete process.env.LIZARD_HOME;
  else process.env.LIZARD_HOME = originalLizardHome;
  vi.restoreAllMocks();
  vi.doUnmock("../../src/lib/api.js");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.resetModules();
});

function writeLink(link: Record<string, unknown>) {
  fs.mkdirSync(path.join(tmpDir, ".lizard"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, ".lizard", "config.json"),
    JSON.stringify({ projects: { [process.cwd()]: link } }),
  );
}

const SECRETS = [{ key: "API_KEY", value: "sk-live-123" }];

async function run(args: string[], get: (p: string) => unknown) {
  vi.resetModules();
  const gets: string[] = [];
  const posts: Array<{ path: string; body: unknown }> = [];
  vi.doMock("../../src/lib/api.js", async () => {
    const actual = await vi.importActual<typeof import("../../src/lib/api.js")>("../../src/lib/api.js");
    return {
      ...actual,
      api: {
        get: (p: string) => { gets.push(p); return Promise.resolve(get(p)); },
        post: (p: string, body: unknown) => { posts.push({ path: p, body }); return Promise.resolve({}); },
        put: () => Promise.reject(new Error("unexpected PUT")),
        patch: () => Promise.reject(new Error("unexpected PATCH")),
        delete: () => Promise.reject(new Error("unexpected DELETE")),
      },
    };
  });
  const { Command } = await import("commander");
  const { registerSecrets } = await import("../../src/commands/secrets.js");
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const program = new Command().exitOverride();
  registerSecrets(program);
  await program.parseAsync(["node", "lizard", ...args]);
  return { out: out.join("\n"), gets, posts };
}

describe("secrets list", () => {
  const link = { projectId: "proj_1", workspaceId: "ws_1", serviceId: "app_1", serviceName: "api" };

  test("--show after `list` reveals values (the parent command consumes the flag)", async () => {
    writeLink(link);
    const { out } = await run(["secrets", "list", "--show"], () => SECRETS);
    expect(out).toContain("sk-live-123");
  });

  test("--ref after `list` lists reference templates", async () => {
    writeLink(link);
    const { out, gets } = await run(["secrets", "list", "--ref"], (p) =>
      p.startsWith("/api/apps/app_1/variables:refs") ? [{ template: "${{Postgres.DATABASE_URL}}" }] : SECRETS,
    );
    expect(gets.some((g) => g.startsWith("/api/apps/app_1/variables:refs"))).toBe(true);
    expect(out).toContain("Postgres.DATABASE_URL");
  });
});

describe("secrets scope", () => {
  test("--project of another project does not fall back to the linked service", async () => {
    writeLink({ projectId: "proj_1", workspaceId: "ws_1", serviceId: "app_1", serviceName: "api" });
    await expect(run(["secrets", "set", "A=1", "-p", "Proj2aaaaaaaaaaaaaaaa"], () => [])).rejects.toThrow(/--service/);
  });

  test("set sends the linked service's current name, not the cached one", async () => {
    writeLink({ projectId: "proj_1", workspaceId: "ws_1", serviceId: "app_1", serviceName: "old-name" });
    const { posts } = await run(["secrets", "set", "A=1"], (p) =>
      p.startsWith("/api/projects/proj_1/services") ? { apps: [{ id: "app_1", name: "new-name" }] } : null,
    );
    expect(posts).toHaveLength(1);
    expect(posts[0].path).toMatch(/^\/api\/projects\/proj_1\/config:apply/);
    expect(posts[0].body).toEqual({ secrets: { services: { "new-name": { A: "1" } } } });
  });
});
