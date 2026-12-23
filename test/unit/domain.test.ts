import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let tmpDir: string;
let originalCwd: string;
let originalLizardHome: string | undefined;

beforeEach(() => {
  originalCwd = process.cwd();
  originalLizardHome = process.env.LIZARD_HOME;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lizard-domain-test-"));
  process.env.LIZARD_HOME = tmpDir;
  process.chdir(tmpDir);
  fs.mkdirSync(path.join(tmpDir, ".lizard"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, ".lizard", "config.json"),
    JSON.stringify({ projects: { [process.cwd()]: { projectId: "proj_1", serviceId: "app_1", serviceName: "api" } } }),
  );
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

async function run(args: string[], del: (p: string) => Promise<unknown>) {
  vi.resetModules();
  const deletes: string[] = [];
  vi.doMock("../../src/lib/api.js", async () => {
    const actual = await vi.importActual<typeof import("../../src/lib/api.js")>("../../src/lib/api.js");
    return {
      ...actual,
      api: {
        get: () => Promise.reject(new Error("unexpected GET")),
        post: () => Promise.reject(new Error("unexpected POST")),
        put: () => Promise.reject(new Error("unexpected PUT")),
        patch: () => Promise.reject(new Error("unexpected PATCH")),
        delete: (p: string) => { deletes.push(p); return del(p); },
      },
    };
  });
  const { Command } = await import("commander");
  const { registerDomain } = await import("../../src/commands/domain.js");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const program = new Command().exitOverride();
  registerDomain(program);
  await program.parseAsync(["node", "lizard", ...args]);
  return { deletes };
}

describe("domain delete", () => {
  test("sends the hostname lowercased, as the server stores it", async () => {
    const { deletes } = await run(["domain", "rm", " App.Example.com", "-y"], () => Promise.resolve({}));
    expect(deletes).toEqual(["/api/apps/app_1/domains/app.example.com"]);
  });

  test("a 404 shows the server's message, not 'not yet implemented'", async () => {
    const { APIError } = await import("../../src/lib/api.js");
    await expect(
      run(["domain", "rm", "typo.example.com", "-y"], () => Promise.reject(new APIError(404, "Hostname not attached to app"))),
    ).rejects.toThrow("Hostname not attached to app");
  });
});
