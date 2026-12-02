import { afterEach, describe, expect, test, vi } from "vitest";
import type { Batch } from "@sockpit/protocol";
import { useSockpit } from "../src/composables/useSockpit.js";
import { FakeGame, SMALL } from "../src/data/generator.js";
import type { SessionInfo } from "../src/data/live.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 7, name: "", kind: "trigger", reason: "error: TypeError: x", startedAt: 1_000, endedAt: 61_000, until: 61_000, batches: 10, events: 1234, ...over,
});

function batches(seconds: number): Batch[] {
  const game = new FakeGame(SMALL);
  const out: Batch[] = [];
  for (let t = 100; t <= seconds * 1000; t += 100) out.push(game.next(t));
  return out;
}

describe("recorded sessions", () => {
  test("opening a session: live feed detached, timeline over the whole session, cursor at the start", async () => {
    const data = batches(5);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ session: session(), batches: data }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const s = useSockpit();
    await s.openSession(7);
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/7", { method: "GET" });
    expect(s.source.value).toBe("session");
    expect(s.currentSession.value?.id).toBe(7);
    expect(s.live.value).toBe(false);
    expect(s.recording.value.events.length).toBe(data.flatMap((b) => b.events).length);
    expect(s.cursor.value).toBe(s.recording.value.events[0].t);
  });

  test("playback: the cursor moves at the chosen speed and stops at the end of the session", async () => {
    vi.useFakeTimers();
    const data = batches(5);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ session: session(), batches: data }))));
    const s = useSockpit();
    await s.openSession(7);
    const start = s.cursor.value!;
    s.speed.value = 0.5;
    s.play();
    vi.advanceTimersByTime(1_000);
    expect(s.cursor.value! - start).toBeCloseTo(500, -1);
    s.speed.value = 4;
    vi.advanceTimersByTime(1_000);
    expect(s.cursor.value! - start).toBeCloseTo(4_500, -1);
    vi.advanceTimersByTime(5_000);
    expect(s.playing.value).toBe(false);
    expect(s.cursor.value).toBe(s.recording.value.events.at(-1)!.t);
    expect(s.source.value).toBe("session");
  });

  test("live playback: rejoins the live feed when reaching the end", () => {
    vi.useFakeTimers();
    const s = useSockpit();
    for (const b of batches(3)) s.ingest(b);
    s.seek(2_500);
    s.speed.value = 4;
    s.play();
    vi.advanceTimersByTime(1_000);
    expect(s.live.value).toBe(true);
    expect(s.playing.value).toBe(false);
  });
});

describe("recording weight", () => {
  test("readable sizes", async () => {
    const { formatBytes } = await import("../src/data/describe.js");
    expect(formatBytes(0)).toBe("0 KB");
    expect(formatBytes(300)).toBe("1 KB");
    expect(formatBytes(820 * 1024)).toBe("820 KB");
    expect(formatBytes(4.2 * 1024 ** 2)).toBe("4.2 MB");
    expect(formatBytes(48.4 * 1024 ** 2)).toBe("48 MB");
    expect(formatBytes(1.3 * 1024 ** 3)).toBe("1.3 GB");
  });
});
