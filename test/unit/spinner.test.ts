import { afterEach, expect, test, vi } from "vitest";
import createSpinner from "ora";
import ora from "../../src/lib/spinner.js";

vi.mock("ora", () => ({ default: vi.fn(() => ({})) }));

const { isTTY, columns } = process.stderr;
afterEach(() => { process.stderr.isTTY = isTTY; process.stderr.columns = columns; });

test("a terminal that reports 0 columns gets a width (ora would never stop clearing lines)", () => {
  process.stderr.isTTY = true;
  process.stderr.columns = 0;
  ora("x");
  expect(process.stderr.columns).toBe(80);
  process.stderr.columns = 120;
  ora("x");
  expect(process.stderr.columns).toBe(120);
});

test("stdin is left alone, so Ctrl-C stays a signal", () => {
  ora("Waiting...");
  expect(createSpinner).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Waiting...", discardStdin: false }));
});
