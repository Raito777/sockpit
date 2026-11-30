import { describe, expect, test } from "vitest";
import type { ObsEvent } from "@sockpit/protocol";
import { emptyFilter, matches } from "../src/data/filter.js";
import { KINDS, route } from "../src/data/describe.js";

const bcast: ObsEvent = { k: "bcast", t: 1, ns: "/", from: "Alice123456789", groups: ["g-aaaaaaaaaaaa"], except: [], ev: "state", bytes: 1, n: 3 };
const connect: ObsEvent = { k: "connect", t: 1, ns: "/", sid: "XYZ", label: "Bob" };
const trig: ObsEvent = { k: "trigger", t: 1, source: "error", reason: "TypeError: boom" };

describe("filtres", () => {
  test("par type, client (id, nom lisible, émetteur), groupe, nom", () => {
    const f = emptyFilter(KINDS);
    expect(matches(bcast, f)).toBe(true);
    f.kinds.delete("bcast");
    expect(matches(bcast, f)).toBe(false);
    const g = emptyFilter(KINDS);
    g.client = "alice";
    expect(matches(bcast, g)).toBe(true);
    expect(matches(connect, g)).toBe(false);
    g.client = "bob";
    expect(matches(connect, g)).toBe(true);
    const h = emptyFilter(KINDS);
    h.group = "aaaa";
    expect(matches(bcast, h)).toBe(true);
    expect(matches(trig, h)).toBe(false);
    const n = emptyFilter(KINDS);
    n.name = "STA";
    expect(matches(bcast, n)).toBe(true);
    expect(matches(trig, n)).toBe(false);
  });

  test("textes de provenance → destination", () => {
    expect(route(bcast)).toBe("Alice1… → g-aaaa… (3)");
    expect(route({ ...bcast, from: "server", groups: [] })).toBe("serveur → tous (3)");
    expect(route(trig)).toBe("error : TypeError: boom");
    expect(route({ k: "disconnect", t: 1, ns: "/", sid: "A", reason: "ping timeout", unsent: 2 })).toBe("A : ping timeout, 2 paquets jamais écrits");
  });
});
