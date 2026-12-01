import { afterEach, describe, expect, test, vi } from "vitest";
import { useSockpit } from "../src/composables/useSockpit.js";
import { FakeGame, SMALL } from "../src/data/generator.js";

class FakeWS {
  static last: FakeWS;
  onopen?: () => void;
  onmessage?: (m: { data: string }) => void;
  onclose?: () => void;
  constructor(public url: string) { FakeWS.last = this; }
  close() { this.onclose?.(); }
  push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

afterEach(() => vi.unstubAllGlobals());

/** Collecteur sans mot de passe : la reconnexion se fait sans détour. */
const noAuth = vi.fn(async () => new Response(JSON.stringify({ required: false, authenticated: true }), { headers: { "content-type": "application/json" } }));

describe("source : collecteur", () => {
  test("historique à l'ouverture, lots en direct, lots sautés signalés, reconnexion", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
    vi.stubGlobal("fetch", noAuth);
    const s = useSockpit();
    s.connectLive("ws://localhost/live");
    expect(s.source.value).toBe("offline");
    const ws = FakeWS.last;
    ws.onopen!();
    expect(s.source.value).toBe("live");
    const game = new FakeGame(SMALL);
    const history = [game.next(100), game.next(200)];
    ws.push({ type: "hello", t: 0, agents: [], history, blackBoxMs: 300_000 });
    const n = s.recording.value.events.length;
    expect(n).toBe(history.flatMap((b) => b.events).length);
    ws.push({ type: "batches", t: 0, batches: [300, 400, 500, 600, 700, 800].map((t) => game.next(t)) });
    expect(s.recording.value.events.length).toBeGreaterThan(n);
    ws.push({ type: "lag", t: 0, skipped: 3 });
    expect(s.skipped.value).toBe(3);
    ws.push("pas du JSON valide{");
    ws.onclose!();
    expect(s.source.value).toBe("offline");
    await vi.advanceTimersByTimeAsync(2_100);
    expect(FakeWS.last).not.toBe(ws);
    s.disconnectLive();
    vi.useRealTimers();
  });

  test("reconnexion : ce qui est affiché est gardé, l'historique déjà vu n'est pas compté deux fois", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
    vi.stubGlobal("fetch", noAuth);
    const s = useSockpit();
    s.connectLive("ws://localhost/live");
    const game = new FakeGame(SMALL);
    const b1 = [100, 200, 300].map((t) => game.next(t));
    FakeWS.last.onopen!();
    FakeWS.last.push({ type: "hello", t: 0, agents: [], history: b1, blackBoxMs: 300_000 });
    const n = s.recording.value.events.length;
    const before = FakeWS.last;
    FakeWS.last.onclose!();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(FakeWS.last).not.toBe(before);
    const b2 = [400, 500].map((t) => game.next(t));
    FakeWS.last.onopen!();
    FakeWS.last.push({ type: "hello", t: 0, agents: [], history: [...b1, ...b2], blackBoxMs: 300_000 });
    expect(s.recording.value.events.length).toBe(n + b2.flatMap((b) => b.events).length);
    s.disconnectLive();
    vi.useRealTimers();
  });

  test("connexion expirée : écran de connexion au lieu de reconnexions sans fin", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ required: true, authenticated: false }), { headers: { "content-type": "application/json" } })));
    const s = useSockpit();
    s.connectLive("ws://localhost/live");
    FakeWS.last.onopen!();
    const ws = FakeWS.last;
    ws.onclose!();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(s.source.value).toBe("locked");
    expect(FakeWS.last).toBe(ws);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeWS.last).toBe(ws);
    vi.useRealTimers();
  });

  test("onglet caché 2 minutes : direct débranché ; au retour, rebranché", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
    const s = useSockpit();
    s.connectLive("ws://localhost/live");
    FakeWS.last.onopen!();
    const first = FakeWS.last;
    s.setHidden(true);
    vi.advanceTimersByTime(60_000);
    expect(s.source.value).toBe("live");
    s.setHidden(false);
    s.setHidden(true);
    vi.advanceTimersByTime(119_000);
    expect(s.source.value).toBe("live");
    vi.advanceTimersByTime(2_000);
    expect(s.source.value).toBe("idle");
    vi.advanceTimersByTime(10_000);
    expect(FakeWS.last).toBe(first);
    s.setHidden(false);
    expect(FakeWS.last).not.toBe(first);
    s.disconnectLive();
    vi.useRealTimers();
  });
});
