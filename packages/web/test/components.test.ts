import { afterEach, describe, expect, test } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import MessageConsole from "../src/features/console/MessageConsole.vue";
import MessageInspector from "../src/features/inspector/MessageInspector.vue";
import { agent, mountInPage, page } from "./helpers.js";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  document.body.innerHTML = "";
});
function withPage(events: ObsEvent[]) {
  const p = page();
  stops.push(p.stop);
  p.s.source.value = "session";
  p.s.ingest({ v: 1, agent, seq: 0, t: 0, mode: "detail", dropped: 0, events });
  return p.s;
}

const hostile = '<img src=x onerror="alert(1)">';

describe("console", () => {
  test("names from clients shown as text, never as HTML", async () => {
    const s = withPage([
      { k: "in", t: 1, ns: "/", sid: "A", ev: hostile, bytes: 3, id: 1 },
      { k: "connect", t: 2, ns: "/", sid: "B", label: "<b>Bob</b>" },
    ]);
    const w = mountInPage(MessageConsole, s);
    await nextTick();
    await nextTick();
    expect(w.find(".row img").exists()).toBe(false);
    expect(w.find(".row b").exists()).toBe(false);
    expect(w.text()).toContain(hostile);
    expect(w.text()).toContain("<b>Bob</b>");
  });

  test("click selects; ↑ ↓ move the selection; newest first when live", async () => {
    const events: ObsEvent[] = [
      { k: "out", t: 1, ns: "/", sid: "A", ev: "one", bytes: 3 },
      { k: "out", t: 2, ns: "/", sid: "A", ev: "two", bytes: 3 },
      { k: "out", t: 3, ns: "/", sid: "A", ev: "three", bytes: 3 },
    ];
    const s = withPage(events);
    const w = mountInPage(MessageConsole, s);
    await nextTick();
    await nextTick();
    const rows = w.findAll('[role="option"]');
    expect(rows.map((r) => r.find(".ev").text())).toEqual(["one", "two", "three"]);
    await rows[0].trigger("click");
    expect(s.selected.value).toBe(events[0]);
    await w.find('[role="listbox"]').trigger("keydown", { key: "ArrowDown" });
    expect(s.selected.value).toBe(events[1]);
    expect(w.find('[role="listbox"]').attributes("aria-activedescendant")).toBe(w.findAll('[role="option"]')[1].attributes("id"));
    const live = mountInPage(MessageConsole, s, { props: { newestFirst: true } } as never);
    await nextTick();
    await nextTick();
    expect(live.findAll('[role="option"]').map((r) => r.find(".ev").text())).toEqual(["three", "two", "one"]);
  });

  test("the search field filters with prefixes", async () => {
    const s = withPage([
      { k: "in", t: 1, ns: "/", sid: "KNwWja", ev: "move", bytes: 3 },
      { k: "in", t: 2, ns: "/", sid: "zzz", ev: "chat", bytes: 3 },
    ]);
    const w = mountInPage(MessageConsole, s);
    await w.find('input[type="search"]').setValue("player:knw");
    await flushPromises();
    await nextTick();
    expect(w.findAll('[role="option"]')).toHaveLength(1);
    expect(w.text()).toContain("move");
  });
});

describe("inspector", () => {
  const inbound: ObsEvent = { k: "in", t: 1, ns: "/", sid: "KNwWjaXXX", ev: "move", bytes: 38, id: 4 };
  const effect: ObsEvent = { k: "bcast", t: 2, ns: "/", from: "KNwWjaXXX", groups: ["g-e4c7"], except: ["KNwWjaXXX"], ev: "state", bytes: 80, n: 2, cause: 4 };

  test("chain: caused by (clickable), this message, written to the network", async () => {
    const s = withPage([
      { k: "connect", t: 0, ns: "/", sid: "KNwWjaXXX" },
      { k: "connect", t: 0, ns: "/", sid: "DISQAzXXX" },
      { k: "join", t: 0, ns: "/", sid: "KNwWjaXXX", group: "g-e4c7" },
      { k: "join", t: 0, ns: "/", sid: "DISQAzXXX", group: "g-e4c7" },
      inbound,
      effect,
      { k: "wire", t: 240, ns: "/", sid: "DISQAzXXX", packets: 3, waitMs: 240 },
    ]);
    s.select(effect);
    const w = mountInPage(MessageInspector, s);
    await nextTick();
    expect(w.find("h2").text()).toBe("state → 2 players in g-e4c7");
    expect(w.text()).toContain("KNwWja… excluded, as the sender");
    expect(w.text()).toContain("1 player waited more than 200 ms");
    expect(w.text()).toContain("DISQAz… 240 ms · 3 packets");
    const causeBtn = w.findAll("button").find((b) => b.text().includes("Caused by"))!;
    await causeBtn.trigger("click");
    expect(s.selected.value).toBe(inbound);
    await nextTick();
    expect(w.text()).toContain("Effects");
    expect(w.text()).toContain("Broadcast · state");
  });

  test("without a cause: explains why; nothing selected: how to use it", async () => {
    const tick: ObsEvent = { k: "bcast", t: 2, ns: "/", from: "server", groups: [], except: [], ev: "tick", bytes: 9, n: 5 };
    const s = withPage([tick]);
    const w = mountInPage(MessageInspector, s);
    expect(w.text()).toContain("Nothing selected");
    s.select(tick);
    await nextTick();
    expect(w.text()).toContain("Nothing recorded");
    expect(w.text()).toContain("game loop");
    expect(w.text()).toContain("localhost:3000/mcp".replace("localhost:3000", location.host));
  });
});

