import { describe, test, expect, vi } from "vitest";
import { limitsBody, parseDiskLimit, parseMemoryLimit, printLimits } from "../../src/commands/workspace.js";
import type { Workspace } from "../../src/lib/api.js";

describe("limitsBody", () => {
  test("no flag: show only", () => {
    expect(limitsBody({})).toBeNull();
  });
  test("sends only the flags given; none removes a limit", () => {
    expect(limitsBody({ sandboxes: "5", cpu: "none" })).toEqual({ maxRunningSandboxes: 5, maxCpuVcpus: null });
    expect(limitsBody({ cpu: "1.5", memory: "4GB" })).toEqual({ maxCpuVcpus: 1.5, maxMemoryMb: 4096 });
  });
  test("rejects a fractional sandbox count and non-numbers", () => {
    expect(() => limitsBody({ sandboxes: "2.5" })).toThrow(/--sandboxes/);
    expect(() => limitsBody({ cpu: "lots" })).toThrow(/--cpu/);
  });
});

describe("parseMemoryLimit", () => {
  test("GB, MB, a bare number in MB, none", () => {
    expect(parseMemoryLimit("4GB")).toBe(4096);
    expect(parseMemoryLimit("1.5g")).toBe(1536);
    expect(parseMemoryLimit("512MB")).toBe(512);
    expect(parseMemoryLimit("2048")).toBe(2048);
    expect(parseMemoryLimit("none")).toBeNull();
    expect(() => parseMemoryLimit("4TB")).toThrow(/--memory/);
  });
});

describe("parseDiskLimit", () => {
  test("GB, TB, MB, a bare number in GB, none", () => {
    expect(parseDiskLimit("20GB")).toBe(20);
    expect(parseDiskLimit("1TB")).toBe(1024);
    expect(parseDiskLimit("512MB")).toBe(0.5);
    expect(parseDiskLimit("50")).toBe(50);
    expect(parseDiskLimit("none")).toBeNull();
    expect(() => parseDiskLimit("lots")).toThrow(/--disk/);
    expect(limitsBody({ disk: "20GB" })).toEqual({ maxDiskGb: 20 });
  });
});

describe("printLimits", () => {
  const workspace = { id: "ws1", name: "acme" } as Workspace;
  const limits = { maxRunningSandboxes: 5, maxCpuVcpus: null, maxMemoryMb: 4096, maxDiskGb: 20 };

  test("usage null (project-scoped key): prints the limits without crashing", () => {
    const out: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    const err = vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => { out.push(String(s)); return true; });
    try {
      expect(() => printLimits(workspace, limits, null)).not.toThrow();
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
    const text = out.join("\n");
    expect(text).not.toMatch(/IN USE NOW/);
    expect(text).toMatch(/4096 MB/);
    expect(text).toMatch(/not visible to this key/);
  });

  test("with usage: shows the in-use column", () => {
    const out: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      printLimits(workspace, limits, { runningSandboxes: 2, cpuVcpus: 1, memoryMb: 512, diskGb: 1, measuredAt: null });
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
    expect(out.join("\n")).toMatch(/IN USE NOW/);
  });
});
