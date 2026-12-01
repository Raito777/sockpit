import { afterEach, describe, expect, test, vi } from "vitest";
import { mount } from "@vue/test-utils";
import type { Batch } from "@sockpit/protocol";
import { useSockpit } from "../src/composables/useSockpit.js";
import { FakeGame, SMALL } from "../src/data/generator.js";
import SessionBar from "../src/components/SessionBar.vue";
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

describe("sessions enregistrées", () => {
  test("ouvrir une session : direct débranché, frise sur toute la session, curseur au début", async () => {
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

  test("lecture : le curseur avance à la vitesse choisie et s'arrête à la fin de la session", async () => {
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

  test("lecture en direct : rejoint le direct en arrivant au bout", () => {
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

  test("barre des sessions : libellés en texte, enregistrement en cours, suppression confirmée", async () => {
    const hostile = session({ id: 3, kind: "trigger", reason: 'game: <img src=x onerror="alert(1)">' });
    const rec = session({ id: 4, kind: "manual", endedAt: null, startedAt: Date.now() - 65_000 });
    const w = mount(SessionBar, { props: { sessions: [rec, hostile], current: hostile, recording: rec } });
    expect(w.find("img").exists()).toBe(false);
    expect(w.text()).toContain("<img src=x");
    expect(w.text()).toContain("déclenchement");
    expect(w.text()).toMatch(/Arrêter \(1:0[45]\)/);
    vi.stubGlobal("confirm", () => true);
    await w.find("button.danger").trigger("click");
    expect(w.emitted("remove")![0]).toEqual([3]);
    await w.find("select").setValue("4");
    expect(w.emitted("open")![0]).toEqual([4]);
  });

  test("export pour une IA et copie du résumé de la session ouverte", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const fetchMock = vi.fn(async () => new Response("# Session Sockpit 7", { headers: { "content-type": "text/markdown" } }));
    vi.stubGlobal("fetch", fetchMock);
    const w = mount(SessionBar, { props: { sessions: [session({ origin: "mcp" })], current: session(), recording: null } });
    expect(w.find("a[download]").attributes("href")).toBe("/api/sessions/7/export");
    expect(w.text()).toContain("(IA)");
    const copy = w.findAll("button").find((b) => b.text() === "Copier le résumé")!;
    await copy.trigger("click");
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("# Session Sockpit 7"));
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/7/summary?format=md", { method: "GET" });
    await vi.waitFor(() => expect(copy.text()).toBe("Résumé copié"));
    const empty = mount(SessionBar, { props: { sessions: [], current: null, recording: null } });
    expect(empty.find("a[download]").exists()).toBe(false);
  });
});

describe("poids des enregistrements", () => {
  test("tailles lisibles", async () => {
    const { formatBytes } = await import("../src/data/describe.js");
    expect(formatBytes(0)).toBe("0 Ko");
    expect(formatBytes(300)).toBe("1 Ko");
    expect(formatBytes(820 * 1024)).toBe("820 Ko");
    expect(formatBytes(4.2 * 1024 ** 2).replace(/\s/g, " ")).toBe("4,2 Mo");
    expect(formatBytes(48.4 * 1024 ** 2)).toBe("48 Mo");
    expect(formatBytes(1.3 * 1024 ** 3).replace(/\s/g, " ")).toBe("1,3 Go");
  });

  test("liste des sessions : poids de chacune et taille du fichier", async () => {
    const { mount } = await import("@vue/test-utils");
    const SessionBar = (await import("../src/components/SessionBar.vue")).default;
    const s = { id: 1, name: "", kind: "manual" as const, reason: null, startedAt: 0, endedAt: 60_000, until: null, batches: 1, events: 10, bytes: 24 * 1024 ** 2 };
    const w = mount(SessionBar, { props: { sessions: [s], current: s, recording: null, storage: { fileBytes: 300 * 1024 ** 2, freeBytes: 50 * 1024 ** 2 } } });
    expect(w.find("option[value='1']").text()).toContain("≈ 24 Mo");
    expect(w.text()).toContain("fichier 300 Mo (dont 50 Mo libres)");
  });
});
