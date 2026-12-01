import { describe, expect, test } from "vitest";
import { nextTick } from "vue";
import { useSockpit } from "../src/composables/useSockpit.js";
import { FakeGame, SMALL } from "../src/data/generator.js";
import { matches } from "../src/data/filter.js";

function feed(seconds: number) {
  const s = useSockpit();
  const game = new FakeGame(SMALL);
  for (let t = 100; t <= seconds * 1000; t += 100) s.ingest(game.next(t));
  return s;
}

describe("page state", () => {
  test("live: the cursor follows the end; a click on the timeline pauses at the right place", () => {
    const s = feed(10);
    expect(s.live.value).toBe(true);
    expect(s.cursorIndex.value).toBe(s.filtered.value.length - 1);
    s.seek(5_000);
    expect(s.live.value).toBe(false);
    const i = s.cursorIndex.value;
    expect(s.filtered.value[i].t).toBeGreaterThanOrEqual(5_000);
    expect(s.filtered.value[i - 1].t).toBeLessThan(5_000);
    s.goLive();
    expect(s.cursorIndex.value).toBe(s.filtered.value.length - 1);
  });

  test("selecting a message puts the cursor on it", () => {
    const s = feed(3);
    const e = s.filtered.value[10];
    s.select(e);
    expect(s.cursor.value).toBe(e.t);
    expect(s.selected.value).toBe(e);
    // Several messages in the same millisecond: the console points to the selected one.
    const list = s.filtered.value;
    const k = list.findIndex((x, i) => i > 0 && x.t === list[i - 1].t);
    s.select(list[k]);
    expect(s.cursorIndex.value).toBe(k);
  });

  test("filter kept up to date batch by batch, identical to a full filtering", async () => {
    const s = useSockpit();
    s.filter.kinds.delete("bcast");
    s.filter.name = "m";
    await nextTick();
    const game = new FakeGame(SMALL);
    for (let t = 100; t <= 5_000; t += 100) s.ingest(game.next(t));
    const full = s.recording.value.events.filter((e) => matches(e, s.filter));
    expect(s.filtered.value).toEqual(full);
    expect(s.filtered.value.every((e) => e.k !== "bcast")).toBe(true);
  });
});
