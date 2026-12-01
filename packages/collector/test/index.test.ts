/** Rangement des sessions : événements indexés, appartenances, joueurs, résumé, conversion, export. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Batch, ObsEvent, Snapshot } from "@sockpit/protocol";
import { SessionStore } from "../src/sessions.js";

const T0 = Date.UTC(2026, 11, 1, 13, 0, 0);
const agent = { id: "jeu:1", host: "jeu", pid: 1, lib: "socket.io" };
let seq = 0;
const batch = (events: ObsEvent[], extra: Partial<Batch> = {}): Batch => ({ v: 1, agent, seq: seq++, t: events.at(-1)?.t ?? T0, mode: "detail", dropped: 0, events, ...extra });
const snap = (t: number, sockets: Snapshot["namespaces"][string]["sockets"]): Snapshot => ({ t, namespaces: { "/": { sockets } } });

/** Une petite partie : A et B déjà là au début, C arrive, A change de groupe, B part. */
function scenario(): Batch[] {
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

function filled() {
  const store = new SessionStore(":memory:");
  const s = store.create("essai", "manual", T0, null);
  for (const b of scenario()) store.append(s.id, b, b.t);
  store.finish(s.id, T0 + 7000);
  return { store, id: s.id };
}

test("une ligne par événement, avec ses champs", () => {
  const { store, id } = filled();
  try {
    const rows = store.db.prepare("SELECT kind, sid, ev, bytes, msg_id, cause, sender, targets, excluded, recipients, group_name, wait_ms, unsent, reason, trigger_source, label, time FROM events WHERE session_id = ? ORDER BY id").all(id) as Record<string, unknown>[];
    assert.equal(rows.length, 14);
    assert.deepEqual({ ...rows[0] }, { kind: "connect", sid: "C", ev: null, bytes: null, msg_id: null, cause: null, sender: null, targets: null, excluded: null, recipients: null, group_name: null, wait_ms: null, unsent: null, reason: null, trigger_source: null, label: "carol", time: "2026-12-01T13:00:01.000Z" });
    const bcast = rows.find((r) => r.ev === "state")!;
    assert.equal(bcast.sender, "A");
    assert.equal(bcast.targets, '["g1"]');
    assert.equal(bcast.recipients, 2);
    assert.equal(bcast.cause, 7);
    assert.equal(rows.find((r) => r.ev === "move")!.msg_id, 7);
    assert.equal(rows.find((r) => r.kind === "trigger")!.trigger_source, "game");
    assert.equal(rows.find((r) => r.kind === "disconnect")!.unsent, 4);
    // Cause → effet par la jointure documentée.
    const effects = store.db.prepare(`SELECT e.kind, e.ev FROM events e JOIN events c ON c.session_id = e.session_id AND c.agent = e.agent AND c.msg_id = e.cause
      WHERE c.session_id = ? AND c.msg_id = 8 ORDER BY e.id`).all(id) as { kind: string; ev: string | null }[];
    assert.deepEqual(effects.map((e) => e.kind), ["leave", "join", "out"]);
    const counters = store.db.prepare("SELECT dir, ev, deliveries FROM counters WHERE session_id = ?").all(id);
    assert.equal(counters.length, 1);
    const w = store.db.prepare("SELECT cpu, shed FROM agent_windows WHERE session_id = ?").get(id) as { cpu: number; shed: string };
    assert.deepEqual([w.cpu, w.shed], [3.4, '["wire"]']);
  } finally {
    store.close();
  }
});

test("appartenances reconstituées : instantané, entrées et sorties vues, sorties sans entrée", () => {
  const { store, id } = filled();
  try {
    const m = store.db.prepare("SELECT sid, group_name AS g, from_t - ? AS f, from_exact AS fe, to_t - ? AS t, to_exact AS te FROM memberships WHERE session_id = ? ORDER BY sid, g, f").all(T0, T0, id);
    assert.deepEqual(m.map((r) => ({ ...r })), [
      { sid: "A", g: "g1", f: 0, fe: 0, t: 3001, te: 1 }, // vu dans l'instantané, sortie vue
      { sid: "A", g: "g3", f: 3002, fe: 1, t: null, te: 0 }, // entrée vue, encore dedans
      { sid: "B", g: "g1", f: 0, fe: 0, t: 5000, te: 1 }, // déconnexion
      { sid: "B", g: "g2", f: 0, fe: 0, t: 5000, te: 1 },
      { sid: "C", g: "g1", f: 1001, fe: 1, t: null, te: 0 },
      { sid: "D", g: "g9", f: 0, fe: 0, t: 4800, te: 1 }, // sortie sans entrée vue : depuis le début
    ]);
    const clients = store.db.prepare("SELECT sid, label, connected_at - ? AS c, disconnected_at - ? AS d, disconnect_reason AS r, unsent, messages_in AS n FROM clients WHERE session_id = ? ORDER BY sid").all(T0, T0, id);
    assert.deepEqual(clients.map((r) => ({ ...r })), [
      { sid: "A", label: "alice", c: null, d: null, r: null, unsent: null, n: 2 },
      { sid: "B", label: null, c: null, d: 5000, r: "transport close", unsent: 4, n: 0 },
      { sid: "C", label: "carol", c: 1000, d: null, r: null, unsent: null, n: 0 },
      { sid: "D", label: null, c: null, d: null, r: null, unsent: null, n: 0 },
    ]);
  } finally {
    store.close();
  }
});

test("destinataires reconstitués (vue deliveries) : groupes, exclusions, tout l'espace", () => {
  const { store, id } = filled();
  try {
    const got = (ev: string) => (store.db.prepare("SELECT recipient FROM deliveries WHERE session_id = ? AND ev = ? ORDER BY recipient").all(id, ev) as { recipient: string }[]).map((r) => r.recipient);
    assert.deepEqual(got("state"), ["B", "C"], "A exclu de sa propre diffusion");
    assert.deepEqual(got("tick"), ["B", "C"], "A n'est plus dans g1");
    assert.deepEqual(got("switched"), ["A"], "envoi direct");
    assert.deepEqual(got("news"), ["C", "D"], "tout l'espace sauf g3 (A) ; B est parti");
  } finally {
    store.close();
  }
});

test("le fichier se décrit lui-même : description, colonnes, vues, résumé", () => {
  const { store, id } = filled();
  try {
    const readme = (store.db.prepare("SELECT text FROM sockpit_readme").get() as { text: string }).text;
    assert.match(readme, /last_session/);
    assert.match(readme, /Jamais le contenu des messages/);
    const cols = store.db.prepare("SELECT description FROM sockpit_columns WHERE table_name = 'events' AND column_name = 'sender'").get() as { description: string };
    assert.match(cols.description, /émetteur/, "description reprise du format v1");
    // Toutes les colonnes de events sont décrites.
    const missing = store.db.prepare(`SELECT name FROM pragma_table_xinfo('events') WHERE name NOT IN
      (SELECT column_name FROM sockpit_columns WHERE table_name = 'events')`).all();
    assert.deepEqual(missing, []);
    const meta = Object.fromEntries((store.db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    assert.equal(meta.schema_version, "2");
    assert.equal(meta.format_version, "1");
    const last = store.db.prepare("SELECT * FROM last_session").get() as Record<string, unknown>;
    assert.equal(last.id, id);
    assert.equal(last.started, "2026-12-01T13:00:00.000Z");
    assert.equal(last.duration_s, 7);
    assert.equal(last.clients, 4);
    assert.match(String(last.headline), /score incohérent/);
    const sum = store.summary(id)! as Record<string, any>;
    assert.equal(sum.groups, 4);
    assert.equal(sum.events.bcast, 3);
    assert.equal(sum.top_types[0].ev, "tick", "classé par octets livrés");
    assert.equal(sum.anomalies.wire_delayed, 1);
    assert.equal(sum.anomalies.unsent_packets, 4);
    assert.deepEqual(sum.anomalies.shed, ["wire"]);
    assert.equal(sum.triggers[0].reason, "score incohérent");
    assert.ok(sum.notes.length >= 3);
  } finally {
    store.close();
  }
});

test("conversion d'un fichier de la version précédente (lots seulement)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-"));
  const path = join(dir, "old.db");
  const old = new DatabaseSync(path);
  // Schéma de l'étape 7, tel quel.
  old.exec(`
    CREATE TABLE sessions (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, started_at INTEGER NOT NULL,
      ended_at INTEGER, until INTEGER, batches INTEGER NOT NULL DEFAULT 0, events INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE batches (session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, at INTEGER NOT NULL, agent TEXT NOT NULL,
      seq INTEGER NOT NULL, events INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX batches_by_session ON batches(session_id, at);`);
  old.prepare("INSERT INTO sessions (id, name, kind, started_at, ended_at, batches, events) VALUES (1, 'ancienne', 'freeze', ?, ?, 2, 14)").run(T0, T0 + 7000);
  for (const b of scenario()) old.prepare("INSERT INTO batches VALUES (1, ?, ?, ?, ?, ?)").run(b.t, b.agent.id, b.seq, b.events.length, JSON.stringify(b));
  old.close();

  const store = new SessionStore(path);
  try {
    assert.equal(store.get(1)!.indexed, false);
    assert.equal(store.get(1)!.origin, "user");
    let steps = 0;
    while (store.backfillStep(1)) steps++;
    assert.equal(steps, 3, "un lot par pas, puis la fin");
    assert.equal(store.get(1)!.indexed, true);
    assert.equal((store.db.prepare("SELECT count(*) AS n FROM events WHERE session_id = 1").get() as { n: number }).n, 14);
    assert.equal((store.db.prepare("SELECT count(*) AS n FROM memberships WHERE session_id = 1").get() as { n: number }).n, 6);
    assert.equal((store.summary(1) as { clients: number }).clients, 4);
    assert.equal((store.db.prepare("SELECT mode FROM batches LIMIT 1").get() as { mode: string }).mode, "detail");
    assert.equal(store.bodies(1).length, 2, "relecture inchangée");
  } finally {
    store.close();
  }
  const again = new SessionStore(path);
  try {
    assert.equal(again.backfillStep(), false, "rien à refaire au redémarrage");
    assert.equal((again.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 2);
  } finally {
    again.close();
  }
});

test("export : un fichier autonome avec une seule session, sans les lots bruts", () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-"));
  const store = new SessionStore(join(dir, "s.db"));
  try {
    const other = store.create("autre", "manual", T0, null);
    store.append(other.id, batch([{ k: "in", t: T0, ns: "/", sid: "Z", ev: "x", bytes: 1 }]), T0);
    store.finish(other.id, T0 + 1);
    const s = store.create("essai", "manual", T0, null);
    for (const b of scenario()) store.append(s.id, b, b.t);
    store.finish(s.id, T0 + 7000);

    const target = join(dir, "export.db");
    store.exportSession(s.id, target);
    const x = new DatabaseSync(target, { readOnly: true });
    try {
      assert.deepEqual((x.prepare("SELECT id FROM sessions").all() as { id: number }[]).map((r) => r.id), [s.id]);
      assert.equal((x.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 14);
      assert.equal((x.prepare("SELECT count(*) AS n FROM batches").get() as { n: number }).n, 0);
      assert.equal((x.prepare("SELECT id FROM last_session").get() as { id: number }).id, s.id);
      assert.ok((x.prepare("SELECT summary FROM sessions").get() as { summary: string }).summary);
      assert.equal((x.prepare("SELECT count(*) AS n FROM deliveries WHERE ev = 'tick'").get() as { n: number }).n, 2);
      const idx = (x.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'events_%'").all() as { name: string }[]).length;
      assert.equal(idx, 6);
      const meta = x.prepare("SELECT value FROM meta WHERE key = 'exported_session'").get() as { value: string };
      assert.equal(meta.value, String(s.id));
    } finally {
      x.close();
    }
  } finally {
    store.close();
  }
});

test("suppression d'une session : tout part avec elle", () => {
  const { store, id } = filled();
  try {
    store.delete(id);
    for (const t of ["events", "memberships", "clients", "counters", "agent_windows", "snapshots", "session_agents", "batches"]) {
      assert.equal((store.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n, 0, t);
    }
  } finally {
    store.close();
  }
});
