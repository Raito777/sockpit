import { afterEach, describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { effectScope } from "vue";
import { isTyping, useHotkeys, useNow } from "../../src/ui/index.js";
import { TOKEN_FALLBACKS } from "../../src/ui/theme.js";

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("useHotkeys", () => {
  test("runs the shortcut, not while typing nor with a modifier; stops with its scope", () => {
    const j = vi.fn();
    const scope = effectScope();
    scope.run(() => useHotkeys({ j, " ": vi.fn() }));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "J", bubbles: true }));
    expect(j).toHaveBeenCalledTimes(1);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true }));
    const input = document.createElement("input");
    document.body.append(input);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(j).toHaveBeenCalledTimes(1);
    scope.stop();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(j).toHaveBeenCalledTimes(1);
  });

  test("isTyping: text fields yes, buttons and checkboxes no", () => {
    const make = (tag: string, type?: string) => {
      const el = document.createElement(tag);
      if (type) el.setAttribute("type", type);
      return el;
    };
    expect(isTyping(make("input"))).toBe(true);
    expect(isTyping(make("input", "search"))).toBe(true);
    expect(isTyping(make("textarea"))).toBe(true);
    expect(isTyping(make("input", "checkbox"))).toBe(false);
    expect(isTyping(make("button"))).toBe(false);
  });
});

describe("useNow", () => {
  test("one shared timer, stopped when nobody uses it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const a = effectScope();
    const b = effectScope();
    const nowA = a.run(() => useNow())!;
    const nowB = b.run(() => useNow())!;
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(3_000);
    expect(nowA.value).toBe(4_000);
    expect(nowB.value).toBe(4_000);
    a.stop();
    expect(vi.getTimerCount()).toBe(1);
    b.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("tokens", () => {
  test("the fallbacks used by Canvas and uPlot match tokens.css", () => {
    const css = readFileSync(resolvePath(__dirname, "../../src/ui/tokens.css"), "utf8");
    const vars = new Map([...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
    const resolve = (v: string): string => {
      const ref = /^var\((--[\w-]+)\)$/.exec(v);
      return ref ? resolve(vars.get(ref[1])!) : v;
    };
    for (const [name, value] of Object.entries(TOKEN_FALLBACKS)) {
      expect(vars.has(name), name).toBe(true);
      expect(resolve(vars.get(name)!).toLowerCase(), name).toBe(value.toLowerCase());
    }
  });
});
