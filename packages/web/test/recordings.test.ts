import { afterEach, describe, expect, test, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { defineComponent, h, nextTick } from "vue";
import RecordingList from "../src/features/recordings/RecordingList.vue";
import RecordingHeading from "../src/features/recordings/RecordingHeading.vue";
import RecordingDialogs from "../src/features/recordings/RecordingDialogs.vue";
import { capturedBy, clockDuration, recordingKind, recordingMeta, recordingTitle, repeats } from "../src/features/recordings/format.js";
import type { SessionInfo } from "../src/data/live.js";
import { fakeBatches, json, mountInPage, page } from "./helpers.js";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});
const withPage = () => {
  const p = page();
  stops.push(p.stop);
  return p.s;
};

const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 7, name: "", kind: "trigger", reason: "error: TypeError: x", startedAt: 1_000, endedAt: 47_000, until: 47_000, batches: 10, events: 6435, ...over,
});

describe("how a recording is described", () => {
  test("title, kind, size line, repeats", () => {
    expect(recordingTitle(session())).toBe("TypeError: x");
    expect(recordingTitle(session({ name: "Lag reported" }))).toBe("Lag reported");
    expect(recordingTitle(session({ kind: "freeze", reason: null }))).toBe("Last 5 minutes");
    expect(recordingKind(session())).toBe("Triggered");
    expect(recordingKind(session({ kind: "manual", origin: "mcp" }))).toBe("Recorded by AI");
    expect(recordingMeta(session({ bytes: 1.2 * 1024 ** 2 }))).toBe("0:46 · 6,435 messages · 1.2 MB");
    expect(clockDuration(552_000)).toBe("9:12");
    expect(repeats(session())).toBeNull();
    const r = repeats(session({ occurrences: 348, lastTriggerAt: new Date(2026, 11, 1, 23, 12).getTime() }))!;
    expect(r.count).toBe("×348");
    expect(r.until).toBe("until 23:12");
    expect(r.label).toMatch(/348 times .* Only the first one was recorded/);
    expect(capturedBy(session({ reason: "error: Unhandled rejection: score" }))).toBe("captured on an unhandled rejection");
  });
});

describe("recordings list", () => {
  test("reason from the game as text; repeats; opening one replays it", async () => {
    const s = withPage();
    const fetchMock = vi.fn(async () => json({ session: session(), batches: fakeBatches(2) }));
    vi.stubGlobal("fetch", fetchMock);
    s.library.setList([
      session({ id: 3, reason: 'game: <img src=x onerror="alert(1)">', startedAt: 5_000 }),
      session({ id: 7, occurrences: 347, firstTriggerAt: 30_000, lastTriggerAt: 630_000 }),
    ]);
    const w = mountInPage(RecordingList, s);
    expect(w.find("img").exists()).toBe(false);
    expect(w.text()).toContain('<img src=x onerror="alert(1)">');
    expect(w.text()).toContain("2 of 10");
    expect(w.text()).toContain("×347");
    const open = w.findAll("button.open");
    await open[1].trigger("click");
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/7", { method: "GET" });
    expect(s.source.value).toBe("session");
    expect(w.find('[aria-current="true"]').text()).toContain("TypeError: x");
  });

  test("delete goes through a confirmation; keep calls the collector", async () => {
    const s = withPage();
    const list = [session({ id: 9, bytes: 1024 * 1024 })];
    const fetchMock = vi.fn(async (url: string) => json(url === "/api/sessions" ? list : {}));
    vi.stubGlobal("fetch", fetchMock);
    s.library.setList(list);
    const w = mountInPage(
      defineComponent({ render: () => h("div", [h(RecordingList), h(RecordingDialogs)]) }),
      s,
    );
    const menu = () => w.find('button[aria-haspopup="menu"]');
    await menu().trigger("click");
    await nextTick();
    const items = () => w.findAll('[role="menuitem"]');
    expect(items().map((i) => i.text())).toEqual(["Export for AI", "Keep", "Delete…"]);
    expect(items()[0].attributes("href")).toBe("/api/sessions/9/export");
    await items()[1].trigger("click");
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/9", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ kept: true }) }));
    await menu().trigger("click");
    await nextTick();
    await items()[2].trigger("click");
    await nextTick();
    const dialog = w.find("dialog");
    expect(dialog.text()).toContain("Delete this recording?");
    expect(dialog.text()).toContain("1 MB");
    expect(fetchMock).not.toHaveBeenCalledWith("/api/sessions/9", { method: "DELETE" });
    await dialog.findAll("button").find((b) => b.text() === "Delete recording")!.trigger("click");
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/9", { method: "DELETE" });
  });

  test("recording in progress on top, with its timer", () => {
    const s = withPage();
    s.library.setList([session({ id: 4, kind: "manual", endedAt: null, startedAt: Date.now() - 42_000, reason: null })]);
    const w = mountInPage(RecordingList, s);
    expect(w.text()).toContain("Recording in progress");
    expect(w.text()).toMatch(/0:4[23] of 10:00/);
    expect(w.text()).toContain("None yet");
  });
});

describe("recording header", () => {
  test("title, what made it, repeats, export and text summary", async () => {
    const s = withPage();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText }, platform: "Linux" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).includes("summary") ? new Response("# Session 7") : json({ session: session({ occurrences: 348, lastTriggerAt: 60_000, players: 120, groups: 11 }), batches: fakeBatches(2) }))));
    await s.openSession(7);
    const w = mountInPage(RecordingHeading, s);
    expect(w.find("h1").text()).toBe("TypeError: x");
    expect(w.text()).toContain("captured on an uncaught error");
    expect(w.text()).toContain("120 players · 11 groups");
    expect(w.text()).toContain("only this first one was recorded, the 347 others were counted");
    await w.findAll("button").find((b) => b.text() === "Export")!.trigger("click");
    await nextTick();
    const items = w.findAll('[role="menuitem"]');
    expect(items[0].attributes("href")).toBe("/api/sessions/7/export");
    await items[1].trigger("click");
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("# Session 7"));
  });
});
