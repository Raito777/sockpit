import { afterEach, describe, expect, test, vi } from "vitest";
import { effectScope, nextTick } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import { AGENT_GONE_MS, CONNECT_PATIENCE_MS, OUTAGE_GRACE_MS, useSockpit } from "../src/composables/useSockpit.js";
import { FakeGame, SMALL } from "../src/data/generator.js";
import { emptyFilter, matches, parseQuery } from "../src/data/filter.js";
import { KINDS } from "../src/data/describe.js";
import { kindsFor } from "../src/data/kinds.js";
import type { SessionInfo } from "../src/data/live.js";

class FakeWS {
  static last: FakeWS;
  onopen?: () => void;
  onmessage?: (m: { data: string }) => void;
  onclose?: () => void;
  constructor(public url: string) { FakeWS.last = this; }
  close() { this.onclose?.(); }
  push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

// Each page state lives in a scope stopped after the test: its timers (shared clock) stop with it.
const scopes: (() => void)[] = [];
function page() {
  const scope = effectScope();
  scopes.push(() => scope.stop());
  return scope.run(() => useSockpit())!;
}

afterEach(() => {
  for (const stop of scopes.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const session = (id: number): SessionInfo => ({ id, name: "", kind: "trigger", reason: "Error: x", startedAt: 0, endedAt: 1, until: 1, batches: 1, events: 1 });
const agent = { id: "a1", host: "h", pid: 1, lib: "socket.io" };

describe("search", () => {
  test("prefixes fill their field, other words search everywhere", () => {
    expect(parseQuery("group:g-e4c7 move")).toEqual({ group: "g-e4c7", client: "", name: "", text: "move" });
    expect(parseQuery("player:KNw ev:state")).toEqual({ group: "", client: "KNw", name: "state", text: "" });
    expect(parseQuery("  ")).toEqual({ group: "", client: "", name: "", text: "" });
  });

  test("free words match a player, a group, an event name or an error", () => {
    const f = { ...emptyFilter(KINDS), text: "e4c7" };
    const bcast: ObsEvent = { k: "bcast", t: 1, ns: "/", from: "server", groups: ["g-e4c7"], except: [], ev: "state", bytes: 1, n: 3 };
    const move: ObsEvent = { k: "in", t: 1, ns: "/", sid: "KNwWja", ev: "move", bytes: 1 };
    const error: ObsEvent = { k: "trigger", t: 1, source: "error", reason: "score inconsistent" };
    expect(matches(bcast, f)).toBe(true);
    expect(matches(move, f)).toBe(false);
    expect(matches(move, { ...f, text: "move knw" })).toBe(true);
    expect(matches(error, { ...f, text: "score" })).toBe(true);
  });
});

describe("kind chips", () => {
  test("a chip shows a family of kinds; errors are always shown", () => {
    const k = kindsFor(["group"]);
    expect([...k].sort()).toEqual(["connect", "disconnect", "join", "leave", "trigger"]);
    expect(kindsFor([]).has("trigger")).toBe(true);
  });

  test("chips filter the console and count every event of their kinds", async () => {
    const s = page();
    const game = new FakeGame(SMALL);
    for (let t = 100; t <= 3_000; t += 100) s.ingest(game.next(t));
    const events = s.recording.value.events;
    expect(s.filters.groupCount("in")).toBe(events.filter((e) => e.k === "in").length);
    expect(s.filters.groups.value.bcast).toBe(true);
    s.filters.setGroup("bcast", false);
    await nextTick();
    expect(s.filters.groups.value.bcast).toBe(false);
    expect(s.filtered.value.some((e) => e.k === "bcast")).toBe(false);
    expect(s.filtered.value.some((e) => e.k === "in")).toBe(true);
    // Counts don't depend on the filter.
    expect(s.filters.groupCount("bcast")).toBe(events.filter((e) => e.k === "bcast").length);
    s.filters.query.value = "event:zzz";
    await nextTick();
    expect(s.filtered.value.every((e) => e.k === "trigger")).toBe(true);
  });
});

describe("playback and selection", () => {
  test("stepping stays within the recording; ← → select the neighbouring messages", () => {
    const s = page();
    const game = new FakeGame(SMALL);
    for (let t = 100; t <= 5_000; t += 100) s.ingest(game.next(t));
    const events = s.recording.value.events;
    s.playback.step(-1_000);
    expect(s.live.value).toBe(false);
    expect(s.cursor.value).toBe(events.at(-1)!.t - 1_000);
    s.playback.step(-60_000);
    expect(s.cursor.value).toBe(events[0].t);
    const list = s.filtered.value;
    s.select(list[5]);
    s.selection.selectNext(1);
    expect(s.selected.value).toBe(list[6]);
    s.selection.selectNext(-10);
    expect(s.selected.value).toBe(list[0]);
  });
});

describe("screen", () => {
  test("connecting, then unreachable after a while without the collector", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("down"); }));
    const s = page();
    s.connectLive("ws://localhost:4700/live");
    expect(s.screen.value).toBe("connecting");
    vi.advanceTimersByTime(CONNECT_PATIENCE_MS + 1_000);
    expect(s.screen.value).toBe("unreachable");
    s.disconnectLive();
  });

  test("waiting without a game, live with one, disconnected when it goes quiet", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    const s = page();
    s.connectLive("ws://localhost:4700/live");
    const ws = FakeWS.last;
    ws.onopen!();
    ws.push({ type: "hello", t: Date.now(), agents: [], history: [], blackBoxMs: 300_000, sessions: [] });
    expect(s.screen.value).toBe("waiting");
    const game = new FakeGame(SMALL);
    ws.push({ type: "batches", t: 0, batches: [game.next(Date.now())] });
    expect(s.screen.value).toBe("live");
    ws.push({ type: "sessions", t: 0, sessions: [session(1)] });
    vi.advanceTimersByTime(AGENT_GONE_MS + 1_000);
    expect(s.screen.value).toBe("disconnected");
    s.disconnectLive();
  });

  test("an agent in the hello is alive only if its last batch is recent (collector clock)", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
    const s = page();
    s.connectLive("ws://localhost:4700/live");
    FakeWS.last.onopen!();
    const old = { agent, lastSeen: 1_000, mode: "detail", batches: 1, events: 0, dropped: 0, gaps: 0 };
    FakeWS.last.push({ type: "hello", t: 60_000, agents: [old], history: [], blackBoxMs: 1, sessions: [session(1)] });
    expect(s.screen.value).toBe("disconnected");
    FakeWS.last.push({ type: "hello", t: 60_000, agents: [{ ...old, lastSeen: 59_500 }], history: [], blackBoxMs: 1, sessions: [session(1)] });
    expect(s.screen.value).toBe("live");
    s.disconnectLive();
  });

  test("a short outage keeps the screen, a longer one shows it; a replay and the sign-in have their own", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("down"); }));
    const s = page();
    s.connectLive("ws://localhost:4700/live");
    FakeWS.last.onopen!();
    const game = new FakeGame(SMALL);
    FakeWS.last.push({ type: "batches", t: 0, batches: [game.next(Date.now())] });
    FakeWS.last.close();
    expect(s.screen.value).toBe("live");
    vi.advanceTimersByTime(OUTAGE_GRACE_MS + 500);
    expect(s.screen.value).toBe("unreachable");
    expect(s.connection.retryAt.value).not.toBeNull();
    s.disconnectLive();
    s.connection.lock();
    expect(s.screen.value).toBe("locked");
  });
});
