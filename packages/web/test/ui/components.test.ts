import { afterEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import { SpButton, SpChip, SpCopyField, SpDialog, SpMenu, SpMenuItem, SpSearch, SpSegmented, SpTextField } from "../../src/ui/index.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("SpButton", () => {
  test("icon-only: the label is the accessible name; a disabled button emits nothing", async () => {
    const w = mount(SpButton, { props: { iconOnly: true, label: "Play" }, slots: { default: "▶" } });
    expect(w.attributes("aria-label")).toBe("Play");
    expect(w.attributes("type")).toBe("button");
    await w.trigger("click");
    expect(w.emitted("click")).toHaveLength(1);
    await w.setProps({ disabled: true });
    await w.trigger("click");
    expect(w.emitted("click")).toHaveLength(1);
  });

  test("with href: a link; aria-pressed only for toggles", () => {
    const a = mount(SpButton, { props: { href: "/x.db", download: true }, slots: { default: "Export" } });
    expect(a.element.tagName).toBe("A");
    expect(a.attributes("download")).toBe("");
    const plain = mount(SpButton, { slots: { default: "Freeze" } });
    expect(plain.attributes("aria-pressed")).toBeUndefined();
    const toggle = mount(SpButton, { props: { pressed: true }, slots: { default: "Hold" } });
    expect(toggle.attributes("aria-pressed")).toBe("true");
  });
});

describe("SpSegmented and SpChip", () => {
  test("segmented: one pressed option, v-model updated on click", async () => {
    const w = mount(SpSegmented, {
      props: { label: "Mode", modelValue: "live", "onUpdate:modelValue": (v: unknown) => w.setProps({ modelValue: v as string }), options: [{ value: "live", label: "Live" }, { value: "replay", label: "Replay" }] },
    });
    expect(w.attributes("role")).toBe("group");
    expect(w.attributes("aria-label")).toBe("Mode");
    const [live, replay] = w.findAll("button");
    expect(live.attributes("aria-pressed")).toBe("true");
    await replay.trigger("click");
    expect(w.emitted("update:modelValue")![0]).toEqual(["replay"]);
    expect(replay.attributes("aria-pressed")).toBe("true");
    expect(live.attributes("aria-pressed")).toBe("false");
  });

  test("chip: toggles its pressed state, label and count as text", async () => {
    const w = mount(SpChip, { props: { label: "Received", color: "red", count: "3,260", pressed: true } });
    expect(w.text()).toContain("Received");
    expect(w.text()).toContain("3,260");
    await w.trigger("click");
    expect(w.emitted("update:pressed")![0]).toEqual([false]);
  });
});

describe("SpMenu", () => {
  const Host = defineComponent({
    setup() {
      const picked = ref("");
      return () =>
        h("div", [
          h(SpMenu, { label: "Export" }, {
            trigger: () => "Export",
            default: () => [
              h(SpMenuItem, { description: "file", onSelect: () => (picked.value = "ai") }, () => "Export for AI"),
              h(SpMenuItem, { onSelect: () => (picked.value = "summary") }, () => "Copy a text summary"),
            ],
          }),
          h("output", picked.value),
        ]);
    },
  });

  test("opens on click, focuses the first item, arrows move, choosing closes", async () => {
    const w = mount(Host, { attachTo: document.body });
    const trigger = w.find("button");
    expect(trigger.attributes("aria-haspopup")).toBe("menu");
    expect(trigger.attributes("aria-expanded")).toBe("false");
    await trigger.trigger("click");
    await nextTick();
    expect(trigger.attributes("aria-expanded")).toBe("true");
    const items = w.findAll('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(document.activeElement).toBe(items[0].element);
    await w.find('[role="menu"]').trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1].element);
    await w.find('[role="menu"]').trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0].element);
    await items[1].trigger("keydown", { key: "Enter" });
    expect(w.find("output").text()).toBe("summary");
    expect(w.find('[role="menu"]').exists()).toBe(false);
    expect(document.activeElement).toBe(trigger.element);
    w.unmount();
  });

  test("Escape closes and gives the focus back; a click outside closes", async () => {
    const w = mount(Host, { attachTo: document.body });
    const trigger = w.find("button");
    await trigger.trigger("click");
    await nextTick();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(w.find('[role="menu"]').exists()).toBe(false);
    expect(document.activeElement).toBe(trigger.element);
    await trigger.trigger("click");
    await nextTick();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await nextTick();
    expect(w.find('[role="menu"]').exists()).toBe(false);
    w.unmount();
  });
});

describe("SpDialog", () => {
  test("title tied to the dialog; content only while open; closing reported", async () => {
    const w = mount(SpDialog, {
      props: { open: false, title: "Delete this recording?", "onUpdate:open": (v: boolean) => w.setProps({ open: v }) },
      slots: { default: "Gone for good.", actions: "<button>Cancel</button>" },
      attachTo: document.body,
    });
    const dialog = w.find("dialog");
    expect(w.text()).not.toContain("Gone for good.");
    await w.setProps({ open: true });
    await nextTick();
    expect((dialog.element as HTMLDialogElement).open).toBe(true);
    const titleId = dialog.attributes("aria-labelledby")!;
    expect(document.getElementById(titleId)?.textContent).toBe("Delete this recording?");
    expect(w.text()).toContain("Gone for good.");
    await dialog.trigger("close");
    expect(w.emitted("update:open")!.at(-1)).toEqual([false]);
    w.unmount();
  });
});

describe("fields", () => {
  test("copy field: copies the value and says so", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const w = mount(SpCopyField, { props: { value: "localhost:4700/mcp", label: "Copy the MCP address" } });
    expect(w.find("button").attributes("aria-label")).toBe("Copy the MCP address");
    await w.find("button").trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith("localhost:4700/mcp");
    expect(w.find("button").text()).toBe("Copied");
  });

  test("search: labelled, Escape clears it", async () => {
    const w = mount(SpSearch, { props: { label: "Filter messages", modelValue: "group:g", "onUpdate:modelValue": (v: string) => w.setProps({ modelValue: v }) } });
    const input = w.find("input");
    expect(w.find(`label[for="${input.attributes("id")}"]`).text()).toBe("Filter messages");
    await input.trigger("keydown", { key: "Escape" });
    expect(w.emitted("update:modelValue")![0]).toEqual([""]);
  });

  test("text field: error tied to the input; password can be shown", async () => {
    const w = mount(SpTextField, { props: { label: "Password", type: "password", modelValue: "x", error: "<b>Wrong password</b>" } });
    const input = w.find("input");
    expect(input.attributes("type")).toBe("password");
    expect(input.attributes("aria-invalid")).toBe("true");
    const err = w.find(`#${input.attributes("aria-describedby")}`);
    expect(err.text()).toBe("<b>Wrong password</b>");
    expect(err.find("b").exists()).toBe(false);
    await w.find("button").trigger("click");
    expect(input.attributes("type")).toBe("text");
  });
});
