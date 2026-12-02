import { afterEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { useSockpit } from "../src/composables/useSockpit.js";
import SignInScreen from "../src/features/auth/SignInScreen.vue";
import RefusedScreen from "../src/features/auth/RefusedScreen.vue";
import { json } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("collector login", () => {
  test("login state read from /api/auth; collector missing = undefined", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ required: true, authenticated: false })));
    const s = useSockpit();
    expect(await s.authState()).toEqual({ required: true, authenticated: false });
    expect(s.connection.authRequired.value).toBe(true);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("unreachable"); }));
    expect(await s.authState()).toBeUndefined();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { headers: { "content-type": "text/html" } })));
    expect(await s.authState()).toBeUndefined();
  });

  test("collector answering only locally: the page explains it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "page only reachable locally", localOnly: true }, 403)));
    const s = useSockpit();
    const a = await s.authState();
    expect(a?.refused).toBe(true);
    s.connection.refuse();
    expect(s.screen.value).toBe("refused");
    const w = mount(RefusedScreen);
    expect(w.text()).toContain("Sockpit only answers on this machine");
    expect(w.text()).toContain("SOCKPIT_PASSWORD=choose-a-long-passphrase");
    // Another 403 (origin refused): not this screen.
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "origin refused" }, 403)));
    expect(await s.authState()).toBeUndefined();
  });

  test("a 401 response from the API goes back to the sign-in screen", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "login required" }, 401)));
    const s = useSockpit();
    await s.openSession(3);
    expect(s.source.value).toBe("locked");
    expect(s.screen.value).toBe("locked");
  });

  test("login: password sent as JSON; tries left and pause read from the answer", async () => {
    const fetchMock = vi.fn(async () => json({ error: "wrong password", triesLeft: 3 }, 401));
    vi.stubGlobal("fetch", fetchMock);
    const s = useSockpit();
    expect(await s.login("wrong")).toBe("wrong password");
    expect(fetchMock).toHaveBeenCalledWith("/api/login", expect.objectContaining({ method: "POST", body: JSON.stringify({ password: "wrong" }) }));
    expect(await s.connection.signIn("wrong")).toMatchObject({ message: "wrong password", triesLeft: 3 });
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "too many attempts", retryAfterMs: 720_000 }, 429)));
    const locked = await s.connection.signIn("x");
    expect(locked!.retryAt).toBeGreaterThan(Date.now() + 700_000);
    vi.stubGlobal("fetch", vi.fn(async () => json({ ok: true })));
    expect(await s.login("right")).toBeNull();
  });

  test("logout: disconnects and locks", async () => {
    const fetchMock = vi.fn(async () => json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const s = useSockpit();
    await s.logout();
    expect(fetchMock).toHaveBeenCalledWith("/api/logout", { method: "POST" });
    expect(s.source.value).toBe("locked");
  });

  test("sign-in screen: messages as text, tries left, pause, \"done\" after success", async () => {
    const signIn = vi.fn(async (p: string) =>
      p === "right" ? null : p === "many" ? { message: "x", retryAt: Date.now() + 12 * 60_000 } : p === "hostile" ? { message: "<b>nope</b>" } : { message: "wrong password", triesLeft: 3 },
    );
    const w = mount(SignInScreen, { props: { signIn, expired: true }, attachTo: document.body });
    expect(w.text()).toContain("You were signed out");
    const input = () => w.find("input[type=password]");
    const error = () => w.find('[role="alert"]');
    await input().setValue("wrong");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(error().text()).toBe("Wrong password. 3 tries left, then a 15-minute pause.");
    await input().setValue("hostile");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(error().text()).toBe("<b>nope</b>");
    expect(error().find("b").exists()).toBe(false);
    await input().setValue("many");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(error().text()).toBe("Too many wrong passwords from this address. Try again in 12 minutes.");
    expect(w.find('button[type="submit"]').attributes("disabled")).toBeDefined();
    w.unmount();
    const ok = mount(SignInScreen, { props: { signIn } });
    await ok.find("input[type=password]").setValue("right");
    await ok.find("form").trigger("submit");
    await flushPromises();
    expect(ok.emitted("done")).toHaveLength(1);
  });
});
