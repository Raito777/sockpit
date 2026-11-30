import { describe, expect, test, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import EventConsole from "../src/components/EventConsole.vue";
import EventDetail from "../src/components/EventDetail.vue";
import { Recording } from "../src/data/recording.js";

vi.mock("uplot", () => ({ default: vi.fn() }));

// happy-dom ne fait pas de mise en page : la liste virtualisée mesure une zone de 800 × 600.
for (const [prop, value] of [["offsetHeight", 600], ["offsetWidth", 800], ["clientHeight", 600], ["clientWidth", 800]] as const) {
  Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => value });
}

const agent = { id: "a", host: "h", pid: 1, lib: "socket.io" };
const hostile = '<img src=x onerror="alert(1)">';

describe("console", () => {
  test("noms venus des clients affichés comme du texte, jamais comme du HTML", async () => {
    const events: ObsEvent[] = [
      { k: "in", t: 1, ns: "/", sid: "A", ev: hostile, bytes: 3, id: 1 },
      { k: "connect", t: 2, ns: "/", sid: "B", label: "<b>Bob</b>" },
    ];
    const w = mount(EventConsole, { props: { events, version: 1, activeIndex: 1, selected: null, live: true } });
    await nextTick();
    await nextTick();
    expect(w.find("img").exists()).toBe(false);
    expect(w.find(".row b").exists()).toBe(false);
    expect(w.text()).toContain(hostile);
    expect(w.text()).toContain("<b>Bob</b>");
  });

  test("un clic sur un message le sélectionne", async () => {
    const events: ObsEvent[] = [{ k: "out", t: 1, ns: "/", sid: "A", ev: "pong", bytes: 3 }];
    const w = mount(EventConsole, { props: { events, version: 1, activeIndex: 0, selected: null, live: false } });
    await nextTick();
    await nextTick();
    await w.find(".row").trigger("click");
    expect(w.emitted("select")![0]).toEqual([events[0]]);
  });
});

describe("détail", () => {
  test("remonte à la cause et liste les effets", async () => {
    const rec = new Recording();
    const inbound: ObsEvent = { k: "in", t: 1, ns: "/", sid: "A", ev: "move", bytes: 3, id: 4 };
    const effect: ObsEvent = { k: "bcast", t: 2, ns: "/", from: "A", groups: ["g"], except: ["A"], ev: "state", bytes: 9, n: 5, cause: 4 };
    rec.ingest({ v: 1, agent, seq: 0, t: 0, mode: "detail", dropped: 0, events: [inbound, effect] });

    const w = mount(EventDetail, { props: { event: effect, recording: rec, version: 1 } });
    expect(w.text()).toContain("destinataires");
    expect(w.text()).toContain("5");
    await w.find("button.link").trigger("click");
    expect(w.emitted("select")![0]).toEqual([inbound]);

    await w.setProps({ event: inbound });
    expect(w.text()).toContain("Effets (1)");
  });

  test("sans cause : l'explique", () => {
    const rec = new Recording();
    const tick: ObsEvent = { k: "bcast", t: 2, ns: "/", from: "server", groups: [], except: [], ev: "tick", bytes: 9, n: 5 };
    const w = mount(EventDetail, { props: { event: tick, recording: rec, version: 1 } });
    expect(w.text()).toContain("Aucune");
  });
});
