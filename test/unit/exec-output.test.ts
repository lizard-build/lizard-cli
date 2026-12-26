import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// More than a pipe holds (64 KB), as one line (base64 of a picture) and as many.
const LINE = "a".repeat(300_000);
const MANY = Array.from({ length: 20_000 }, (_, i) => `line ${i}`);

let server: Server, base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!req.url?.endsWith("/exec")) { res.writeHead(404).end("{}"); return; }
      const { cmd } = JSON.parse(body);
      const stream = cmd.includes("errors") ? "stderr" : "stdout";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const line of cmd.includes("many") ? MANY : [LINE]) res.write(`data: ${JSON.stringify({ stream, line })}\n\n`);
      res.end(`event: exit\ndata: {"exitCode":3}\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

// A reader that starts late, as a busy `| base64 -d` does: the pipe is full by then.
function run(args: string[], read: "stdout" | "stderr" = "stdout", closeEarly = false): Promise<{ code: number | null; text: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", ...args], {
    env: { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), "lizard-exec-")), LIZARD_API_URL: base, LIZARD_TOKEN: "test", NO_UPDATE_NOTIFIER: "1", DO_NOT_TRACK: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const other = read === "stdout" ? child.stderr : child.stdout;
  other.resume();
  const parts: Buffer[] = [];
  setTimeout(() => {
    if (closeEarly) child[read].destroy();
    else child[read].on("data", (c) => parts.push(c));
  }, 3000);
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, text: Buffer.concat(parts).toString() })));
}

describe("exec through a pipe", () => {
  test("a long line comes whole, with the command's exit code", async () => {
    const { code, text } = await run(["sandbox", "exec", "sb_1", "--", "one"]);
    expect(text.length).toBe(LINE.length + 1);
    expect(code).toBe(3);
  }, 30_000);

  test("many lines come whole", async () => {
    const { text } = await run(["sandbox", "exec", "sb_1", "--", "many"]);
    expect(text).toBe(MANY.join("\n") + "\n");
  }, 30_000);

  test("stderr comes whole too", async () => {
    const { text } = await run(["sandbox", "exec", "sb_1", "--", "errors"], "stderr");
    expect(text.length).toBeGreaterThanOrEqual(LINE.length + 1);
  }, 30_000);

  test("a reader that closes early does not keep the command running", async () => {
    // Which code depends on when the pipe closes; that it ends does not.
    const { code } = await run(["sandbox", "exec", "sb_1", "--", "one"], "stdout", true);
    expect(code).not.toBeNull();
  }, 30_000);
});
