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

describe("source : collecteur", () => {
  test("historique à l'ouverture, lots en direct, lots sautés signalés, reconnexion", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS);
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
    vi.advanceTimersByTime(2_100);
    expect(FakeWS.last).not.toBe(ws);
    s.disconnectLive();
    vi.useRealTimers();
  });
});
