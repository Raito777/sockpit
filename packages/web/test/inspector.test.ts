import { describe, expect, test } from "vitest";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { Recording } from "../src/data/recording.js";
import { lastReceivedBefore, lastReceivedNote } from "../src/features/inspector/describe.js";

const T0 = 1_800_000_000_000;
const batch = (events: ObsEvent[]): Batch => ({ v: 1, agent: { id: "a", host: "h", pid: 1, lib: "socket.io" }, seq: 0, t: events.at(-1)!.t, mode: "detail", dropped: 0, events });

function recording(events: ObsEvent[]) {
  const rec = new Recording();
  rec.ingest(batch(events));
  return rec;
}

describe("inspector: last message received before a trigger", () => {
  const moves: ObsEvent[] = Array.from({ length: 10 }, (_, i) => ({ k: "in", t: T0 + i * 100, ns: "/", sid: `p${i}`, ev: "move", bytes: 27, id: i + 1 }));
  const trigger: ObsEvent = { k: "trigger", t: T0 + 3_000, source: "error", reason: "TypeError: x" };

  test("the last message, larger than usual, from a player who had just connected", () => {
    const rec = recording([
      ...moves,
      { k: "connect", t: T0 + 1_700, ns: "/", sid: "new", label: "player-61" },
      { k: "in", t: T0 + 3_000, ns: "/", sid: "new", ev: "move", bytes: 44, id: 99 },
      trigger,
      { k: "in", t: T0 + 3_000, ns: "/", sid: "p1", ev: "move", bytes: 27, id: 100 },
    ]);
    const x = lastReceivedBefore(rec, rec.events.find((e) => e.k === "trigger")!)!;
    expect(x.message).toMatchObject({ sid: "new", id: 99 });
    expect(x.usualBytes).toBe(27);
    expect(x.connectedMs).toBe(1_300);
    expect(lastReceivedNote(x)).toBe("44 B, larger than usual (27 B for a move) · its sender connected 1.3 s before");
  });

  test("nothing received in the 30 s before; not a trigger", () => {
    const rec = recording([moves[0], { ...trigger, t: T0 + 60_000 }]);
    expect(lastReceivedBefore(rec, rec.events[1])).toBeUndefined();
    expect(lastReceivedBefore(rec, rec.events[0])).toBeUndefined();
  });

  test("a usual size, few messages to compare with", () => {
    const rec = recording([...moves.slice(0, 7), trigger]);
    expect(lastReceivedNote(lastReceivedBefore(rec, rec.events.at(-1)!)!)).toBe("27 B, a usual size for a move");
    const few = recording([...moves.slice(0, 2), trigger]);
    expect(lastReceivedNote(lastReceivedBefore(few, few.events.at(-1)!)!)).toBe("27 B");
  });
});
