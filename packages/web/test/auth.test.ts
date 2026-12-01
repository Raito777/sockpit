import { afterEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { useSockpit } from "../src/composables/useSockpit.js";
import LoginForm from "../src/components/LoginForm.vue";

afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("connexion au collecteur", () => {
  test("état de la connexion lu sur /api/auth ; collecteur absent = undefined", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ required: true, authenticated: false })));
    const s = useSockpit();
    expect(await s.authState()).toEqual({ required: true, authenticated: false });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("injoignable"); }));
    expect(await s.authState()).toBeUndefined();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { headers: { "content-type": "text/html" } })));
    expect(await s.authState()).toBeUndefined();
  });

  test("une réponse 401 de l'API ramène à l'écran de connexion", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "connexion requise" }, 401)));
    const s = useSockpit();
    await s.openSession(3);
    expect(s.source.value).toBe("locked");
  });

  test("login : mot de passe envoyé en JSON, message d'erreur du collecteur rendu tel quel", async () => {
    const fetchMock = vi.fn(async () => json({ error: "mot de passe incorrect" }, 401));
    vi.stubGlobal("fetch", fetchMock);
    const s = useSockpit();
    expect(await s.login("faux")).toBe("mot de passe incorrect");
    expect(fetchMock).toHaveBeenCalledWith("/api/login", expect.objectContaining({ method: "POST", body: JSON.stringify({ password: "faux" }) }));
    vi.stubGlobal("fetch", vi.fn(async () => json({ ok: true })));
    expect(await s.login("bon")).toBeNull();
  });

  test("logout : déconnecte et verrouille", async () => {
    const fetchMock = vi.fn(async () => json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const s = useSockpit();
    await s.logout();
    expect(fetchMock).toHaveBeenCalledWith("/api/logout", { method: "POST" });
    expect(s.source.value).toBe("locked");
  });

  test("écran de connexion : erreur affichée en texte, « done » après succès", async () => {
    const login = vi.fn(async (p: string) => (p === "bon" ? null : "<b>mot de passe incorrect</b>"));
    const w = mount(LoginForm, { props: { login } });
    await w.find("input[type=password]").setValue("faux");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(w.find(".error").text()).toBe("<b>mot de passe incorrect</b>");
    expect(w.find(".error b").exists()).toBe(false);
    expect(w.emitted("done")).toBeUndefined();
    await w.find("input[type=password]").setValue("bon");
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(login).toHaveBeenLastCalledWith("bon");
    expect(w.emitted("done")).toHaveLength(1);
    expect((w.find("input[type=password]").element as HTMLInputElement).value).toBe("");
  });
});
