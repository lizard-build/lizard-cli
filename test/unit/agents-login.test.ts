import { beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerAgents } from "../../src/commands/agents.js";
import { api } from "../../src/lib/api.js";
import { info, success } from "../../src/lib/format.js";

vi.mock("../../src/lib/api.js", () => ({ api: { post: vi.fn(), get: vi.fn(), put: vi.fn(), delete: vi.fn() }, APIError: class extends Error {} }));
vi.mock("../../src/lib/config.js", () => ({ resolveProjectId: async () => "p1" }));
vi.mock("../../src/lib/spinner.js", () => ({ default: () => ({ start() { return this; }, stop() {} }) }));
vi.mock("../../src/lib/format.js", () => ({
  isJSONMode: () => false, printJSON: vi.fn(), success: vi.fn(), info: vi.fn(), table: vi.fn(), timeAgo: vi.fn(),
}));

function agents(...args: string[]) {
  const program = new Command().exitOverride();
  registerAgents(program);
  return program.parseAsync(["agents", ...args], { from: "user" });
}

describe("agents login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(api.post).mockResolvedValue({ loginId: "l1", verificationUrl: "https://example.com/device", userCode: "ABCD-EFGH", interval: 5, expiresAt: Date.now() + 30 * 60_000 });
  });

  it.each([["chatgpt", "ChatGPT", "Enter the code"], ["grok", "Grok", "Confirm the code"]])("%s: shows the code and waits for the approval", async (kind, name, code) => {
    vi.mocked(api.get).mockResolvedValueOnce({ status: "pending" }).mockResolvedValueOnce({ status: "connected", email: "ada@example.com", plan: "Pro" });
    const done = agents("login", kind);
    await vi.advanceTimersByTimeAsync(11_000);
    await done;
    expect(api.post).toHaveBeenCalledWith(`/api/projects/p1/agents/credentials/${kind}/login`, {});
    expect(api.get).toHaveBeenLastCalledWith(`/api/projects/p1/agents/credentials/${kind}/login/l1`);
    const shown = vi.mocked(info).mock.calls.flat().join("\n");
    expect(shown).toContain(`sign in to ${name}`);
    expect(shown).toContain(code);
    expect(shown).toContain("expires in 30 minutes");
    expect(success).toHaveBeenCalledWith(`${name} connected as ada@example.com (Pro).`);
  });

  it("a key is not a login, and a login is not a key", async () => {
    await expect(agents("login", "xai")).rejects.toThrow("lizard agents add xai");
    await expect(agents("add", "grok", "--key", "x")).rejects.toThrow(/lizard agents login grok.*lizard agents add xai/);
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it("adds an xAI API key", async () => {
    vi.mocked(api.put).mockResolvedValue({ kind: "xai_key", account: "xai-…1234" });
    await agents("add", "xai", "--key", "xai-secret");
    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/agents/credentials/xai_key", { apiKey: "xai-secret" });
  });
});
