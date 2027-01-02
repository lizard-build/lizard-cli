import { beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerAgents } from "../../src/commands/agents.js";
import { api } from "../../src/lib/api.js";
import { info, success, table } from "../../src/lib/format.js";

vi.mock("../../src/lib/api.js", () => ({ api: { post: vi.fn(), get: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }, APIError: class extends Error {} }));
vi.mock("../../src/lib/config.js", () => ({ resolveProjectId: async (p?: string) => p ?? "p1" }));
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

describe("several accounts of a subscription", () => {
  const acc = (id: string, account: string, more = {}) => ({ id: `acc_${id}`, account, name: null, plan: "Pro", status: "connected", connectedAt: null, connectedBy: null, inUse: false, limitedUntil: null, ...more });
  const base = "/api/projects/p1/agents";
  const pool = (chatgpt: object[], claude: object[] = []) => vi.mocked(api.get).mockResolvedValue({
    credentials: [
      { kind: "chatgpt", label: "ChatGPT", connected: true, status: "connected", account: "ada@example.com", plan: "Pro", accounts: chatgpt },
      { kind: "claude", label: "Claude subscription", connected: claude.length > 0, accounts: claude },
      { kind: "openai_key", label: "OpenAI API key", connected: false },
    ],
    harnesses: [{ harness: "codex", label: "Codex", mode: "one", accepts: ["chatgpt", "openai_key"], available: true, activeCredentials: [], ready: true }],
  });
  const two = [acc("1", "ada@example.com", { inUse: true }), acc("2", "bob@example.com", { name: "Work" })];
  beforeEach(() => { vi.clearAllMocks(); });

  it("lists them, and one as before", async () => {
    pool([acc("1", "ada@example.com", { limitedUntil: Date.now() + 3_600_000 }), acc("2", "bob@example.com", { name: "Work", inUse: true }), acc("3", "eve@example.com", { status: "reauth_required" })], [acc("4", "sk-ant-…1234", { inUse: true })]);
    await agents("status");
    const rows = vi.mocked(table).mock.calls[0][1];
    expect(rows.slice(0, 3).map((r) => r[0])).toEqual(["ChatGPT", "", ""]);
    expect(rows[0][1]).toContain("no usage until"); expect(rows[1][1]).toContain("in use"); expect(rows[2][1]).toContain("sign in again");
    expect(rows[1][2]).toMatch(/^Work · bob@example.com · Pro · .*acc_2/);
    expect(rows).toHaveLength(5);
  });

  it("puts one first, by its address, its name or its ID", async () => {
    pool(two);
    for (const name of ["BOB@example.com", "work", "acc_2"]) await agents("use", "codex", "--account", name);
    expect(vi.mocked(api.post).mock.calls).toEqual(Array(3).fill([`${base}/credentials/chatgpt/accounts/acc_2/use`, {}]));
    expect(api.put).not.toHaveBeenCalled();
    await expect(agents("use", "codex", "--account", "zoe")).rejects.toThrow("No account 'zoe'. Connected: ada@example.com (acc_1), Work (acc_2).");
  });

  it("looks only among the accounts the agent can use", async () => {
    pool(two, [acc("4", "bob@example.com")]);
    await agents("use", "codex", "--account", "bob@example.com");
    expect(api.post).toHaveBeenCalledWith(`${base}/credentials/chatgpt/accounts/acc_2/use`, {});
    await expect(agents("rename", "bob@example.com", "x")).rejects.toThrow("More than one account is called 'bob@example.com'. Use its ID: Work (acc_2), bob@example.com (acc_4).");
  });

  it("adds one more, or a new token for one of them", async () => {
    pool([], two);
    vi.mocked(api.put).mockResolvedValue({ kind: "claude", account: "sk-ant-…1234" });
    await agents("add", "claude", "--key", "t", "--new");
    await agents("add", "claude", "--key", "t", "--account", "work");
    await agents("add", "claude", "--key", "t");
    expect(vi.mocked(api.put).mock.calls.map((c) => c[1])).toEqual([{ apiKey: "t", account: "new" }, { apiKey: "t", account: "acc_2" }, { apiKey: "t" }]);
    await expect(agents("add", "openai", "--key", "t", "--new")).rejects.toThrow("an API key is one of a kind");
  });

  it("removes one; all of them only when asked", async () => {
    pool(two);
    await agents("remove", "chatgpt", "--account", "work");
    expect(api.delete).toHaveBeenLastCalledWith(`${base}/credentials/chatgpt/accounts/acc_2`);
    await expect(agents("remove", "chatgpt")).rejects.toThrow("chatgpt has 2 accounts: ada@example.com, Work.");
    expect(api.delete).toHaveBeenCalledTimes(1);
    await agents("remove", "chatgpt", "--all");
    expect(api.delete).toHaveBeenLastCalledWith(`${base}/credentials/chatgpt`);
  });
});

describe("agents -p", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.mocked(api.get).mockResolvedValue({ credentials: [{ kind: "chatgpt", label: "ChatGPT", connected: true, accounts: [{ id: "acc_2", account: "bob@example.com", name: "Work", status: "connected" }] }], harnesses: [] });
    vi.mocked(api.put).mockResolvedValue({ kind: "xai_key", account: "x" });
  });

  it.each([
    [["status"], () => vi.mocked(api.get), "/api/projects/p2/agents"],
    [["add", "claude", "--key", "k", "--new"], () => vi.mocked(api.put), "/api/projects/p2/agents/credentials/claude"],
    [["remove", "chatgpt", "--all"], () => vi.mocked(api.delete), "/api/projects/p2/agents/credentials/chatgpt"],
    [["rename", "work", "Home"], () => vi.mocked(api.patch), "/api/projects/p2/agents/credentials/chatgpt/accounts/acc_2"],
    [["add", "xai", "--key", "k"], () => vi.mocked(api.put), "/api/projects/p2/agents/credentials/xai_key"],
    [["remove", "xai"], () => vi.mocked(api.delete), "/api/projects/p2/agents/credentials/xai_key"],
    [["use", "grok", "-m", "grok-4.7"], () => vi.mocked(api.put), "/api/projects/p2/agents/harnesses/grok"],
  ] as const)("%j acts on the project named after it or before it", async (args, call, path) => {
    await agents(...args, "-p", "p2");
    expect(call().mock.calls[0][0]).toBe(path);
    vi.clearAllMocks();
    await agents("-p", "p2", ...args);
    expect(call().mock.calls[0][0]).toBe(path);
  });

  it("login acts on the project named", async () => {
    vi.mocked(api.post).mockRejectedValue(new Error("stop here"));
    await expect(agents("login", "grok", "-p", "p2")).rejects.toThrow("stop here");
    expect(api.post).toHaveBeenCalledWith("/api/projects/p2/agents/credentials/grok/login", {});
  });
});
