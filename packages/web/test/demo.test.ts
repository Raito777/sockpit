import { afterEach, describe, expect, test, vi } from "vitest";
import { effectScope } from "vue";
import type { Batch } from "@sockpit/protocol";
import { useSockpit } from "../src/composables/useSockpit.js";
import { FakeGame, LOBBY, SMALL } from "../src/data/generator.js";
import type { SessionInfo } from "../src/data/live.js";
import { createDemoTransport, shiftText, shiftTimes, type DemoTransport } from "../src/demo/transport.js";

const GEN_NOW = 1_796_000_000_000;
const OPENED = GEN_NOW + 3_600_000;
const SHIFT = OPENED - GEN_NOW;

const stored: SessionInfo = {
  id: 3, name: "", kind: "trigger", origin: "trigger", reason: "error: TypeError: x", startedAt: GEN_NOW - 60_000, endedAt: GEN_NOW - 1_000,
  until: GEN_NOW - 1_000, batches: 1, events: 1, indexed: true, bytes: 230, occurrences: 2, firstTriggerAt: GEN_NOW - 30_000, lastTriggerAt: GEN_NOW - 1_000, kept: false,
};
const storedBatch: Batch = {
  v: 1, agent: { id: "g", host: "g", pid: 1, lib: "socket.io" }, seq: 0, t: GEN_NOW - 30_000, mode: "detail", dropped: 0,
  events: [{ k: "trigger", t: GEN_NOW - 30_000, source: "error", reason: "TypeError: x" }],
  counters: { from: GEN_NOW - 31_000, to: GEN_NOW - 30_000, players: 1, groups: 1, types: [] },
};
const FILES: Record<string, string> = {
  "demo.json": JSON.stringify({ now: GEN_NOW, crash: 3, burst: 2, freeze: 1 }),
  "sessions.json": JSON.stringify([stored]),
  "storage.json": JSON.stringify({ fileBytes: 1000, freeBytes: 0 }),
  "session-3.json": JSON.stringify({ session: stored, batches: [storedBatch] }),
  "summary-3.md": "# Session Sockpit 3\n- from 2026-11-30T13:58:29.417Z to 2026-11-30T13:59:29.500Z (UTC)\n| 2026-11-30 13:58:59 |",
};

function demo(now = () => OPENED): { t: DemoTransport; loads: string[] } {
  const loads: string[] = [];
  const t = createDemoTransport({
    dataUrl: "/sockpit/demo-data/",
    now,
    load: async (url) => {
      loads.push(url);
      const name = url.replace("/sockpit/demo-data/", "");
      return name in FILES ? new Response(FILES[name]) : new Response("", { status: 404 });
    },
  });
  return { t, loads };
}
const get = async <T>(t: DemoTransport, path: string, init?: RequestInit) => (await (await t.fetch(path, init)).json()) as T;

/** Batches of a fake game, `seconds` long, ending at `end`. */
function play(game: FakeGame, end: number, seconds: number, each?: (b: Batch) => void) {
  for (let t = end - seconds * 1000 + 100; t <= end; t += 100) {
    const b = game.next(t);
    each?.(b);
  }
}

describe("demo transport: recordings from static files", () => {
  test("paths → files, times moved to when the page opened", async () => {
    const { t, loads } = demo();
    const list = await get<SessionInfo[]>(t, "/api/sessions");
    expect(list).toHaveLength(1);
    expect(list[0].startedAt).toBe(stored.startedAt + SHIFT);
    expect(list[0].firstTriggerAt).toBe(stored.firstTriggerAt! + SHIFT);
    const one = await get<{ session: SessionInfo; batches: Batch[] }>(t, "/api/sessions/3");
    expect(one.batches[0].t).toBe(storedBatch.t + SHIFT);
    expect(one.batches[0].events[0].t).toBe(storedBatch.t + SHIFT);
    expect(one.batches[0].counters!.from).toBe(storedBatch.counters!.from + SHIFT);
    expect(await get(t, "/api/storage")).toEqual({ fileBytes: 1000, freeBytes: 0 });
    expect(loads.every((u) => u.startsWith("/sockpit/demo-data/"))).toBe(true);
    const md = await (await t.fetch("/api/sessions/3/summary?format=md")).text();
    expect(md).toContain(new Date(Date.parse("2026-11-30T13:58:29.417Z") + SHIFT).toISOString());
    expect(md).not.toContain("2026-11-30T13:58:29.417Z");
    expect((await t.fetch("/api/sessions/9")).status).toBe(404);
    expect(t.exportUrl(3)).toBeNull();
  });

  test("rename, keep, then read again; delete", async () => {
    const { t } = demo();
    await t.fetch("/api/sessions/3", { method: "PATCH", body: JSON.stringify({ name: "  Client 1.4 crash " }) });
    await t.fetch("/api/sessions/3", { method: "PATCH", body: JSON.stringify({ kept: true }) });
    expect((await get<SessionInfo[]>(t, "/api/sessions"))[0]).toMatchObject({ name: "Client 1.4 crash", kept: true });
    expect((await get<{ session: SessionInfo }>(t, "/api/sessions/3")).session.name).toBe("Client 1.4 crash");
    await t.fetch("/api/sessions/3", { method: "DELETE" });
    expect(await get(t, "/api/sessions")).toEqual([]);
    expect((await t.fetch("/api/sessions/3")).status).toBe(404);
    // a new transport (a reload) starts again from the files
    expect(await get(demo().t, "/api/sessions")).toHaveLength(1);
  });

  test("shiftTimes leaves names and other numbers alone; shiftText both date forms", () => {
    expect(shiftTimes({ t: 1, from: "server", n: 5, events: [{ t: 2, bytes: 3 }] }, 10)).toEqual({ t: 11, from: "server", n: 5, events: [{ t: 12, bytes: 3 }] });
    expect(shiftText("2026-11-30 13:58:59 and 2026-11-30T13:58:59Z", 60_000)).toBe("2026-11-30 13:59:59 and 2026-11-30T13:59:59.000Z");
  });
});

describe("demo transport: recordings of the fake game", () => {
  const END = OPENED + 400_000;

  test("Freeze saves the last 5 minutes, as one recording", async () => {
    const { t } = demo(() => END);
    play(new FakeGame(SMALL), END, 360, (b) => t.record(b));
    const s = await get<SessionInfo>(t, "/api/sessions/freeze?name=Mine", { method: "POST" });
    expect(s).toMatchObject({ kind: "freeze", name: "Mine", endedAt: END });
    expect(s.players).toBeGreaterThanOrEqual(20); // players seen, departures included
    expect(END - s.startedAt).toBeLessThanOrEqual(300_100);
    expect(END - s.startedAt).toBeGreaterThan(299_000);
    expect(s.profile).toHaveLength(40);
    const one = await get<{ batches: Batch[] }>(t, `/api/sessions/${s.id}`);
    expect(one.batches.length).toBeGreaterThan(2_900);
    expect((await get<SessionInfo[]>(t, "/api/sessions")).map((x) => x.id)).toEqual([3, s.id]); // newest start first
    const md = await (await t.fetch(`/api/sessions/${s.id}/summary?format=md`)).text();
    expect(md).toContain("freeze (user)");
  });

  test("an error records 30 s before and 30 s after; Record and Stop", async () => {
    const { t } = demo(() => END);
    const onChange = vi.fn();
    t.onChange = onChange;
    const game = new FakeGame(LOBBY);
    play(game, END - 40_000, 60, (b) => t.record(b));
    const rec = await get<SessionInfo>(t, "/api/sessions/record", { method: "POST" });
    game.trigger("fake error from the page");
    play(game, END, 40, (b) => t.record(b));
    const list = await get<SessionInfo[]>(t, "/api/sessions");
    const err = list.find((x) => x.kind === "trigger" && x.id !== 3)!;
    expect(err).toMatchObject({ reason: "collector: fake error from the page", occurrences: 1 });
    expect(err.endedAt! - err.firstTriggerAt!).toBe(30_000);
    expect(err.firstTriggerAt! - err.startedAt).toBeGreaterThanOrEqual(29_900);
    expect(onChange).toHaveBeenCalledTimes(2); // started, ended
    expect(list.find((x) => x.id === rec.id)).toMatchObject({ kind: "manual", endedAt: null });
    const stopped = await get<SessionInfo>(t, `/api/sessions/${rec.id}/stop`, { method: "POST" });
    expect(stopped.endedAt).toBe(END);
    expect(stopped.events).toBeGreaterThan(1_000);
    expect((await t.fetch(`/api/sessions/${rec.id}/stop`, { method: "POST" })).status).toBe(409);
  });

  test("the black box: the fake game's last minutes, restarted with a new game", async () => {
    const { t } = demo(() => END);
    play(new FakeGame(SMALL), END - 100_000, 20, (b) => t.record(b));
    play(new FakeGame(LOBBY), END, 10, (b) => t.record(b));
    const box = await get<{ batches: Batch[] }>(t, "/api/blackbox");
    expect(box.batches).toHaveLength(100);
    expect(box.batches[0].seq).toBe(0);
  });
});

describe("page with the demo transport", () => {
  afterEach(() => vi.useRealTimers());

  test("replaying keeps the fake game running; Live brings it back", async () => {
    vi.useFakeTimers({ now: OPENED });
    const { t } = demo(() => Date.now());
    const scope = effectScope();
    const s = scope.run(() => useSockpit({ transport: t, onFakeBatch: (b) => t.record(b) }))!;
    s.startFake(SMALL);
    vi.advanceTimersByTime(5_000);
    await s.refreshSessions();
    expect(s.sessions.value).toHaveLength(1);
    await s.openSession(3);
    expect(s.screen.value).toBe("replay");
    vi.advanceTimersByTime(5_000);
    const box = await get<{ batches: Batch[] }>(t, "/api/blackbox");
    expect(box.batches.at(-1)!.t).toBe(Date.now()); // still recorded while replaying
    s.goLive();
    expect(s.source.value).toBe("fake");
    expect(s.recording.value.events.at(-1)!.t).toBeGreaterThan(OPENED + 9_000);
    vi.advanceTimersByTime(1_000);
    expect(s.recording.value.events.at(-1)!.t).toBeGreaterThan(OPENED + 10_000 - 200);
    scope.stop();
  });
});
