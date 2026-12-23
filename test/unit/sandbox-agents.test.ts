import { beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerSandboxAgentCommands } from "../../src/commands/agents.js";
import { api } from "../../src/lib/api.js";

vi.mock("../../src/lib/api.js", () => {
  class APIError extends Error {
    constructor(public status: number, message: string) { super(message); }
  }
  return { api: { post: vi.fn(), get: vi.fn() }, APIError };
});
vi.mock("../../src/lib/format.js", () => ({
  isJSONMode: () => true, printJSON: vi.fn(), success: vi.fn(), info: vi.fn(), table: vi.fn(), timeAgo: vi.fn(),
}));

const CONV = "conv_0123456789abcdef";
function sandbox(...args: string[]) {
  const program = new Command().exitOverride();
  registerSandboxAgentCommands(program.command("sandbox"));
  return program.parseAsync(["sandbox", ...args], { from: "user" });
}

describe("sandbox prompt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.post).mockResolvedValue({ promptId: "prompt_1", conversationId: CONV, status: "queued" });
    vi.mocked(api.get).mockResolvedValue({ conversations: [{ id: CONV, provider: "claude" }] });
  });

  it("a new conversation defaults to codex", async () => {
    await sandbox("prompt", "sb_1", "--no-wait", "hello");
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledWith("/api/sandboxes/sb_1/prompt", expect.objectContaining({ provider: "codex" }));
  });

  it("-c continues with the conversation's own agent", async () => {
    await sandbox("prompt", "sb_1", "-c", CONV, "--no-wait", "more");
    expect(api.get).toHaveBeenCalledWith("/api/sandboxes/sb_1/conversations");
    expect(api.post).toHaveBeenCalledWith("/api/sandboxes/sb_1/prompt", expect.objectContaining({ provider: "claude", conversationId: CONV }));
  });

  it("-c with another --agent is refused before anything is sent", async () => {
    await expect(sandbox("prompt", "sb_1", "-c", CONV, "--agent", "codex", "--no-wait", "more")).rejects.toThrow(/runs claude, not codex/);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("-c with the same --agent is fine", async () => {
    await sandbox("prompt", "sb_1", "-c", CONV, "--agent", "claude", "--no-wait", "more");
    expect(api.post).toHaveBeenCalledWith("/api/sandboxes/sb_1/prompt", expect.objectContaining({ provider: "claude" }));
  });
});

describe("sandbox interrupt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.post).mockResolvedValue({ interrupted: [] });
  });

  it.each(["conv_123", "abc", "conv_0123456789ABCDEF", ""])("refuses a malformed -c %j instead of interrupting every conversation", async (c) => {
    await expect(sandbox("interrupt", "sb_1", "-c", c)).rejects.toThrow(/Invalid conversation id/);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("sends a well-formed -c", async () => {
    await sandbox("interrupt", "sb_1", "-c", CONV);
    expect(api.post).toHaveBeenCalledWith("/api/sandboxes/sb_1/interrupt", { conversationId: CONV });
  });

  it("without -c interrupts every running conversation", async () => {
    await sandbox("interrupt", "sb_1");
    expect(api.post).toHaveBeenCalledWith("/api/sandboxes/sb_1/interrupt", {});
  });
});
