import { describe, test, expect } from "vitest";
import { filterLogEvents } from "../../src/commands/fn.js";

const ev = (n: number) => ({ eventId: `e${n}`, timestamp: n, message: `line ${n}` });

describe("filterLogEvents", () => {
  test("follows nextToken through every page", async () => {
    const pages: Record<string, { events: any[]; nextToken?: string }> = {
      "": { events: [ev(1), ev(2)], nextToken: "t1" },
      t1: { events: [], nextToken: "t2" },
      t2: { events: [ev(3)] },
    };
    const bodies: any[] = [];
    const events = await filterLogEvents(async (b) => { bodies.push(b); return pages[(b.nextToken as string) ?? ""]; }, { logGroupName: "g", startTime: 0, limit: 1000 });
    expect(events.map((e) => e.eventId)).toEqual(["e1", "e2", "e3"]);
    expect(bodies.map((b) => b.nextToken)).toEqual([undefined, "t1", "t2"]);
    expect(bodies[2]).toMatchObject({ logGroupName: "g", startTime: 0 });
  });

  test("keeps the newest events when there are more than asked for", async () => {
    let i = 0;
    const events = await filterLogEvents(async () => {
      i++;
      return { events: [ev(i * 2 - 1), ev(i * 2)], nextToken: i < 3 ? `t${i}` : undefined };
    }, {}, 3);
    expect(events.map((e) => e.timestamp)).toEqual([4, 5, 6]);
  });

  test("stops on a repeated token", async () => {
    let calls = 0;
    await filterLogEvents(async () => { calls++; return { events: [], nextToken: "same" }; }, {});
    expect(calls).toBe(2);
  });
});
