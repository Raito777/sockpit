/** Petite partie enregistrée, commune aux tests du rangement et du serveur MCP. */

import type { Batch, ObsEvent, Snapshot } from "@sockpit/protocol";

export const T0 = Date.UTC(2026, 11, 1, 13, 0, 0);
const agent = { id: "jeu:1", host: "jeu", pid: 1, lib: "socket.io" };
let seq = 0;
export const batch = (events: ObsEvent[], extra: Partial<Batch> = {}): Batch => ({ v: 1, agent, seq: seq++, t: events.at(-1)?.t ?? T0, mode: "detail", dropped: 0, events, ...extra });
const snap = (t: number, sockets: Snapshot["namespaces"][string]["sockets"]): Snapshot => ({ t, namespaces: { "/": { sockets } } });

/** Une petite partie : A et B déjà là au début, C arrive, A change de groupe, B part. */
export function scenario(): Batch[] {
  seq = 0;
  return [
    batch([], { snapshot: snap(T0, [{ sid: "A", label: "alice", groups: ["g1"] }, { sid: "B", groups: ["g1", "g2"] }]) }),
    batch([
      { k: "connect", t: T0 + 1000, ns: "/", sid: "C", label: "carol" },
      { k: "join", t: T0 + 1001, ns: "/", sid: "C", group: "g1" },
      { k: "in", t: T0 + 2000, ns: "/", sid: "A", ev: "move", bytes: 40, id: 7 },
      { k: "bcast", t: T0 + 2001, ns: "/", from: "A", groups: ["g1"], except: ["A"], ev: "state", bytes: 50, n: 2, cause: 7 },
      { k: "in", t: T0 + 3000, ns: "/", sid: "A", ev: "switch", bytes: 20, id: 8 },
      { k: "leave", t: T0 + 3001, ns: "/", sid: "A", group: "g1", cause: 8 },
      { k: "join", t: T0 + 3002, ns: "/", sid: "A", group: "g3", cause: 8 },
      { k: "out", t: T0 + 3003, ns: "/", sid: "A", ev: "switched", bytes: 10, cause: 8 },
      { k: "bcast", t: T0 + 4000, ns: "/", from: "server", groups: ["g1"], except: [], ev: "tick", bytes: 100, n: 2 },
      { k: "wire", t: T0 + 4500, ns: "/", sid: "C", packets: 3, waitMs: 120 },
      { k: "leave", t: T0 + 4800, ns: "/", sid: "D", group: "g9" },
      { k: "disconnect", t: T0 + 5000, ns: "/", sid: "B", reason: "transport close", unsent: 4 },
      { k: "bcast", t: T0 + 6000, ns: "/", from: "server", groups: [], except: ["g3"], ev: "news", bytes: 30, n: 1 },
      { k: "trigger", t: T0 + 6500, source: "game", reason: "score incohérent" },
    ], {
      counters: {
        from: T0, to: T0 + 1000, players: 3, groups: 3,
        types: [{ dir: "bcast", ev: "tick", n: 1, bytes: 100, deliveries: 2 }],
        load: { cpu: 3.4, shed: ["wire"] },
      },
    }),
  ];
}

