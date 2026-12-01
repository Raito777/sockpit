/** Sessions enregistrées : figer, enregistrer et arrêter, déclenchement, relecture, conservation, persistance. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { createCollector, type CollectorOptions } from "../src/collector.js";
import { SessionStore, type SessionInfo } from "../src/sessions.js";

const agent = { id: "jeu:1", host: "jeu", pid: 1, lib: "socket.io" };
let seq = 0;
const batch = (events: ObsEvent[] = []): Batch => ({ v: 1, agent, seq: seq++, t: Date.now(), mode: "detail", dropped: 0, events });
const move = (): ObsEvent => ({ k: "in", t: Date.now(), ns: "/", sid: "A", ev: "move", bytes: 10 });

async function start(opts: CollectorOptions = {}) {
  seq = 0;
  const c = await createCollector({ liveIntervalMs: 20, ...opts });
  const post = (b: Batch) => c.app.inject({ method: "POST", url: "/ingest", payload: b });
  const api = async (method: "GET" | "POST" | "DELETE", url: string) => c.app.inject({ method, url });
  return { c, post, api };
}

test("figer la boîte noire : une session terminée avec les lots des dernières secondes", async () => {
  const { c, post, api } = await start();
  try {
    assert.equal((await api("POST", "/api/sessions/freeze")).statusCode, 409, "boîte noire vide");
    for (let i = 0; i < 5; i++) await post(batch([move(), move()]));
    const res = await api("POST", "/api/sessions/freeze?name=" + encodeURIComponent("lag au lobby"));
    const s = res.json() as SessionInfo;
    assert.equal(s.kind, "freeze");
    assert.equal(s.name, "lag au lobby");
    assert.equal(s.batches, 5);
    assert.equal(s.events, 10);
    assert.ok(s.endedAt);
    const full = (await api("GET", `/api/sessions/${s.id}`)).json() as { session: SessionInfo; batches: Batch[] };
    assert.equal(full.batches.flatMap((b) => b.events).length, 10, "lots reconstitués : tous les événements");
    assert.equal(full.batches[0].events[0].k, "in");
    assert.deepEqual(full.batches.map((b) => b.seq), full.batches.map((_, i) => i), "numéros suivis, sans trou");
  } finally {
    await c.close();
  }
});

test("enregistrer puis arrêter ; arrêt automatique à la durée maximale", async () => {
  const { c, post, api } = await start({ maxRecordMs: 150 });
  try {
    await post(batch([move()])); // avant : pas dans la session
    const s = (await api("POST", "/api/sessions/record")).json() as SessionInfo;
    assert.equal(s.endedAt, null);
    await post(batch([move()]));
    await post(batch([move(), move()]));
    const stopped = (await api("POST", `/api/sessions/${s.id}/stop`)).json() as SessionInfo;
    assert.equal(stopped.events, 3);
    assert.ok(stopped.endedAt);
    await post(batch([move()]));
    assert.equal(c.sessions.get(s.id)!.events, 3, "rien après l'arrêt");
    assert.equal((await api("POST", `/api/sessions/${s.id}/stop`)).statusCode, 409);

    const auto = (await api("POST", "/api/sessions/record")).json() as SessionInfo;
    await sleep(1_300);
    assert.ok(c.sessions.get(auto.id)!.endedAt, "arrêtée seule après la durée maximale");
  } finally {
    await c.close();
  }
});

test("déclenchement du module : 30 s avant (boîte noire) et 30 s après, une seule session si ça se répète", async () => {
  const { c, post } = await start({ triggerBeforeMs: 5_000, triggerAfterMs: 200 });
  try {
    const t0 = Date.now();
    await post(batch([move()]));
    await post(batch([move(), { k: "trigger", t: Date.now(), source: "error", reason: "TypeError: x is undefined" }]));
    await post(batch([move()]));
    await post(batch([{ k: "trigger", t: Date.now(), source: "game", reason: "encore" }]));
    const list = c.sessions.list();
    assert.equal(list.length, 1, "un déclenchement pendant l'enregistrement le prolonge");
    assert.equal(list[0].kind, "trigger");
    assert.equal(list[0].reason, "error: TypeError: x is undefined");
    await sleep(1_300);
    await post(batch([move()]));
    const s = c.sessions.get(list[0].id)!;
    assert.ok(s.endedAt);
    assert.equal(s.batches, 4, "le lot d'avant, celui du déclenchement, et les deux suivants");
    assert.ok(s.startedAt >= t0, "le début est le premier événement gardé, pas 30 s avant si la boîte noire couvre moins");
  } finally {
    await c.close();
  }
});

test("suppression, conservation bornée, et persistance après redémarrage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-db-"));
  const dataPath = join(dir, "sockpit.db");
  const first = await start({ dataPath });
  await first.post(batch([move()]));
  const a = (await first.api("POST", "/api/sessions/freeze")).json() as SessionInfo;
  const b = (await first.api("POST", "/api/sessions/freeze")).json() as SessionInfo;
  const open = (await first.api("POST", "/api/sessions/record")).json() as SessionInfo;
  assert.equal((await first.api("DELETE", `/api/sessions/${a.id}`)).statusCode, 200);
  assert.equal((await first.api("DELETE", `/api/sessions/${a.id}`)).statusCode, 404);
  await first.c.close();

  const second = await start({ dataPath });
  try {
    const ids = second.c.sessions.list().map((s) => s.id);
    assert.deepEqual(ids, [open.id, b.id], "sessions retrouvées après redémarrage");
    assert.ok(second.c.sessions.get(open.id)!.endedAt, "l'enregistrement interrompu est clos");
    const full = (await second.api("GET", `/api/sessions/${b.id}`)).json() as { batches: Batch[] };
    assert.equal(full.batches.length, 1);
  } finally {
    await second.c.close();
  }

  const store = new SessionStore(":memory:");
  for (let i = 0; i < 5; i++) store.finish(store.create("", "freeze", i, null).id, 1_000 + i);
  assert.equal(store.prune(1_002, 10), 2, "trop anciennes");
  assert.equal(store.prune(0, 2), 1, "au-delà du nombre maximal");
  assert.deepEqual(store.list().map((s) => s.endedAt), [1_004, 1_003]);
  store.close();
});

test("résumé (JSON et Markdown) et export d'une session pour une IA", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-"));
  const { c, post, api } = await start({ dataPath: join(dir, "s.db") });
  try {
    const s = (await api("POST", "/api/sessions/record?name=" + encodeURIComponent("lag à 14 h"))).json() as SessionInfo;
    await post(batch([move(), move(), { k: "trigger", t: Date.now(), source: "game", reason: "score incohérent" }]));
    await api("POST", `/api/sessions/${s.id}/stop`);
    const sum = (await api("GET", `/api/sessions/${s.id}/summary`)).json() as { events: Record<string, number>; triggers: unknown[] };
    assert.equal(sum.events.in, 2);
    const md = await api("GET", `/api/sessions/${s.id}/summary?format=md`);
    assert.match(md.headers["content-type"] as string, /text\/markdown/);
    assert.match(md.body, /# Session Sockpit/);
    assert.match(md.body, /score incohérent/);

    const res = await api("GET", `/api/sessions/${s.id}/export`);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-disposition"] as string, /attachment; filename="sockpit-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-lag-a-14-h\.db"/);
    const file = join(dir, "export.db");
    writeFileSync(file, res.rawPayload);
    const x = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal((x.prepare("SELECT name FROM last_session").get() as { name: string }).name, "lag à 14 h");
      assert.equal((x.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 3);
    } finally {
      x.close();
    }
    assert.equal((await api("GET", "/api/sessions/999/export")).statusCode, 404);
  } finally {
    await c.close();
  }
});

test("enregistrement sans page ouverte : le collecteur demande quand même le détail au module", async () => {
  const { c, post, api } = await start();
  try {
    assert.equal((await post(batch())).json().detail, undefined, "personne ne regarde : veille");
    const s = (await api("POST", "/api/sessions/record")).json() as SessionInfo;
    assert.equal((await post(batch())).json().detail, true);
    await api("POST", `/api/sessions/${s.id}/stop`);
    assert.equal((await post(batch())).json().detail, undefined, "retour en veille à l'arrêt");
  } finally {
    await c.close();
  }
});

test("nombre de sessions borné (10 par défaut) : la plus ancienne part dès qu'une nouvelle se termine", async () => {
  const { c, post, api } = await start({ maxSessions: 2 });
  try {
    await post(batch([move()]));
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) ids.push(((await api("POST", "/api/sessions/freeze")).json() as SessionInfo).id);
    assert.deepEqual(c.sessions.list().map((s) => s.id), [ids[2], ids[1]]);
  } finally {
    await c.close();
  }
});

test("poids des enregistrements : taille estimée par session, taille du fichier, annoncés à la page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-poids-"));
  const store = new SessionStore(join(dir, "s.db"), 0);
  try {
    const t = Date.now();
    const many = store.create("gros", "manual", t, null);
    const few = store.create("petit", "manual", t, null);
    const ev = (i: number): ObsEvent => ({ k: "in", t: t + i, ns: "/", sid: `s${i % 50}`, ev: "move", bytes: 10 });
    for (let b = 0; b < 40; b++) store.append(many.id, batch(Array.from({ length: 250 }, (_, i) => ev(b * 250 + i))), t + b);
    store.append(few.id, batch(Array.from({ length: 1_000 }, (_, i) => ev(i))), t);
    store.finish(many.id, t + 20_000);
    store.finish(few.id, t + 20_000);
    const [p, g] = store.list();
    assert.equal(g.name, "gros");
    assert.ok(g.bytes > 100_000, `gros : ${g.bytes} octets`);
    // 10 000 événements contre 1 000 : dix fois plus lourd.
    assert.ok(Math.abs(g.bytes / p.bytes - 10) < 0.01, `${g.bytes} / ${p.bytes}`);
    const s = store.storage();
    assert.ok(g.bytes + p.bytes <= s.fileBytes, "les sessions tiennent dans le fichier");
    assert.equal(store.get(g.id)!.bytes, g.bytes);
    // Supprimer libère de la place dans le fichier (réutilisée), sans le faire rétrécir.
    store.delete(g.id);
    assert.ok(store.storage().freeBytes > 0);
    assert.ok(store.list()[0].bytes < g.bytes);
  } finally {
    store.db.close();
  }

  const { c, post, api } = await start();
  try {
    const st = (await api("GET", "/api/storage")).json() as { fileBytes: number; freeBytes: number };
    assert.ok(st.fileBytes > 0);
    await post(batch([move(), move()]));
    const s = (await api("POST", "/api/sessions/freeze")).json() as SessionInfo;
    assert.ok(s.bytes > 0, "taille dans la réponse");
    assert.ok(((await api("GET", "/api/sessions")).json() as SessionInfo[])[0].bytes > 0);
  } finally {
    await c.close();
  }
});

test("un enregistrement qui commence demande un instantané au module (état des groupes dès le début)", async () => {
  const { c, post, api } = await start();
  try {
    await post(batch([move()]));
    assert.equal((await post(batch([move()]))).json().snapshot, undefined);
    await api("POST", "/api/sessions/record");
    assert.equal((await post(batch([move()]))).json().snapshot, true, "demandé au lot suivant");
    assert.equal((await post(batch([move()]))).json().snapshot, undefined, "une seule fois");
  } finally {
    await c.close();
  }
});
