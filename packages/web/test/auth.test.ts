import { afterEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { useSockpit } from "../src/composables/useSockpit.js";
import LoginForm from "../src/components/LoginForm.vue";

afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("collector login", () => {
  test("login state read from /api/auth; collector missing = undefined", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ required: true, authenticated: false })));
    const s = useSockpit();
    expect(await s.authState()).toEqual({ required: true, authenticated: false });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("unreachable"); }));
    expect(await s.authState()).toBeUndefined();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { headers: { "content-type": "text/html" } })));
    expect(await s.authState()).toBeUndefined();
  });

  test("a 401 response from the API goes back to the login screen", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "login required" }, 401)));
    const s = useSockpit();
    await s.openSession(3);
    expect(s.source.value).toBe("locked");
  });

  test("login: password sent as JSON, collector error message rendered as is", async () => {
    const fetchMock = vi.fn(async () => json({ error: "wrong password" }, 401));
    vi.stubGlobal("fetch", fetchMock);
    const s = useSockpit();
    expect(await s.login("wrong")).toBe("wrong password");
    expect(fetchMock).toHaveBeenCalledWith("/api/login", expect.objectContaining({ method: "POST", body: JSON.stringify({ password: "wrong" }) }));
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

  test("login screen: error shown as text, \"done\" after success", async () => {
    const login = vi.fn(async (p: string) => (p === "right" ? null : "<b>wrong password</b>"));
    const w = mount(LoginForm, { props: { login } });
    await w.find("input[type=password]").setValue("wrong");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(w.find(".error").text()).toBe("<b>wrong password</b>");
    expect(w.find(".error b").exists()).toBe(false);
    expect(w.emitted("done")).toBeUndefined();
    await w.find("input[type=password]").setValue("right");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(login).toHaveBeenLastCalledWith("right");
    expect(w.emitted("done")).toHaveLength(1);
    expect((w.find("input[type=password]").element as HTMLInputElement).value).toBe("");
  });
});
