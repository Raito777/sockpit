import { describe, expect, test } from "vitest";
import type { ObsEvent } from "@sockpit/protocol";
import { Recording } from "../src/data/recording.js";
import { notableMoments, offsetText, relativeTicks, seriesBetween, timeTicks } from "../src/features/timeline/model.js";
import { agent } from "./helpers.js";

function rec(events: ObsEvent[]) {
  const r = new Recording();
  r.ingest({ v: 1, agent, seq: 0, t: 0, mode: "detail", dropped: 0, events });
  return r;
}

describe("timeline model", () => {
  test("messages per second, empty seconds at zero, the second in progress left out live", () => {
    const r = rec([
      { k: "in", t: 1_100, ns: "/", sid: "a", ev: "m", bytes: 1 },
      { k: "in", t: 1_200, ns: "/", sid: "a", ev: "m", bytes: 1 },
      { k: "out", t: 3_500, ns: "/", sid: "a", ev: "m", bytes: 1 },
    ]);
    const pts = seriesBetween(r, 1_000, 3_999);
    expect(pts.map((p) => [p.t, p.in, p.out])).toEqual([[1_000, 2, 0], [2_000, 0, 0], [3_000, 0, 1]]);
    expect(seriesBetween(r, 1_000, 3_999, { liveEdge: true })).toHaveLength(2);
    // Too many seconds: grouped, keeping the peaks.
    const many = seriesBetween(r, 0, 99_999, { maxPoints: 10 });
    expect(many.length).toBeLessThanOrEqual(10);
    expect(Math.max(...many.map((p) => p.in))).toBe(2);
  });

  test("time labels: full first, then what changes", () => {
    const t0 = new Date(2026, 11, 1, 23, 0, 8).getTime();
    expect(timeTicks(t0, t0 + 46_000, 5).map((t) => t.label)).toEqual(["23:00:10", ":20", ":30", ":40", ":50"]);
    expect(relativeTicks(30_000).map((t) => t.label)).toEqual(["−30 s", "−20 s", "−10 s"]);
    expect(relativeTicks(300_000).map((t) => t.label)).toEqual(["−5:00", "−4:00", "−3:00", "−2:00", "−1:00"]);
  });

  test("offsets relative to the error", () => {
    expect(offsetText(-11_000)).toBe("−11 s");
    expect(offsetText(-5)).toBe("−5 ms");
    expect(offsetText(0)).toBe("0 s");
    expect(offsetText(1_500)).toBe("+1.5 s");
  });

  test("notable moments: spike with its group, slowest write, the error", () => {
    const events: ObsEvent[] = [];
    for (let s = 0; s < 10; s++) events.push({ k: "in", t: s * 1000 + 10, ns: "/", sid: "a", ev: "m", bytes: 1 });
    for (let i = 0; i < 40; i++) events.push({ k: "bcast", t: 5_000 + i, ns: "/", from: "server", groups: ["g-e4c7aaaa"], except: [], ev: "state", bytes: 1, n: 14 });
    events.push({ k: "wire", t: 6_000, ns: "/", sid: "DISQAzzzz", packets: 3, waitMs: 240 });
    events.push({ k: "trigger", t: 8_000, source: "error", reason: "score inconsistent" });
    const m = notableMoments(rec(events));
    expect(m.map((x) => [x.offset, x.text])).toEqual([
      ["−3 s", "Spike: 41 messages/s in g-e4c7…"],
      ["−2 s", "DISQAz… waited 240 ms for a network write"],
      ["0 s", "The error"],
    ]);
    expect(m[2].event?.k).toBe("trigger");
  });
});
