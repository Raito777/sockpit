/** Serveur MCP du collecteur, essayé avec le client officiel (vrai protocole, HTTP). */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Batch } from "@sockpit/protocol";
import { createCollector, type CollectorOptions } from "../src/collector.js";
import { T0, scenario } from "./fixtures.js";

async function start(opts: CollectorOptions = {}) {
  const c = await createCollector({ liveIntervalMs: 20, ...opts });
  await c.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (c.app.server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/mcp`;
  const connect = async (headers: Record<string, string> = {}) => {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    return client;
  };
  return { c, url, port, connect };
}

/** Enregistre la petite partie dans une session terminée. */
function record(c: Awaited<ReturnType<typeof createCollector>>) {
  const s = c.sessions.create("partie", "manual", T0, null);
  for (const b of scenario()) c.sessions.append(s.id, b, b.t);
  c.sessions.finish(s.id, T0 + 7000);
  return s.id;
}

const json = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);

test("outils en lecture : sessions, résumé, événements, cause, pourquoi pas reçu", async () => {
  const { c, connect } = await start();
  const client = await connect();
  try {
    const id = record(c);
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["bandwidth", "client_info", "compare_sessions", "list_sessions", "query_events", "session_summary", "trace", "why_not_received"]);

    const readme = await client.readResource({ uri: "sockpit://readme" });
    assert.match((readme.contents[0] as { text: string }).text, /last_session/);

    const list = json(await client.callTool({ name: "list_sessions", arguments: {} }));
    assert.equal(list.sessions[0].id, id);
    assert.match(list.sessions[0].headline, /score incohérent/);

    const sum = json(await client.callTool({ name: "session_summary", arguments: {} }));
    assert.equal(sum.session.id, id, "sans numéro : la plus récente");
    assert.equal(sum.anomalies.wire_delayed, 1);

    // Pages de 5 événements, sans trou ni doublon.
    const seen: number[] = [];
    let after: number | undefined;
    for (;;) {
      const page = json(await client.callTool({ name: "query_events", arguments: { limit: 5, ...(after ? { after } : {}) } }));
      seen.push(...page.events.map((e: { id: number }) => e.id));
      if (page.next_after === null) break;
      after = page.next_after;
    }
    assert.equal(seen.length, 14);
    assert.equal(new Set(seen).size, 14);
    const forAlice = json(await client.callTool({ name: "query_events", arguments: { client: "alice", kinds: ["in", "bcast"] } }));
    assert.deepEqual(forAlice.events.map((e: { ev: string }) => e.ev), ["move", "state", "switch"], "par nom lisible : envoyés par A, diffusés par A");

    const out = forAlice.events.find((e: { ev: string }) => e.ev === "switch");
    const tr = json(await client.callTool({ name: "trace", arguments: { event_id: out.id } }));
    assert.deepEqual(tr.effects.map((e: { kind: string }) => e.kind), ["leave", "join", "out"]);

    // A a quitté g1 (message « switch ») avant le tick envoyé à g1.
    const why = json(await client.callTool({ name: "why_not_received", arguments: { client: "alice", ev: "tick", at: "+4", window_s: 1 } }));
    assert.equal(why.verdict, "not_targeted");
    assert.equal(why.sends[0].status, "not_targeted");
    assert.match(why.sends[0].detail, /visait g1, dont le client était sorti à 2026-12-01T13:00:03.001Z/);
    assert.ok(why.explanation.some((l: string) => /a quitté g1 .*message « switch » de ce client lui-même/.test(l)), why.explanation.join("\n"));
    // Sortie hors de la fenêtre : toujours citée.
    const later = json(await client.callTool({ name: "why_not_received", arguments: { client: "alice", ev: "news", at: "+6", window_s: 0.5 } }));
    assert.ok(later.explanation.some((l: string) => /a quitté g1/.test(l)));
    // B ne lisait plus : ses 4 paquets jamais écrits couvrent ses derniers envois.
    const stuck = json(await client.callTool({ name: "why_not_received", arguments: { client: "B", ev: "tick", at: "+4", window_s: 0.5 } }));
    assert.equal(stuck.verdict, "never_written");
    assert.match(stuck.explanation.join(" "), /ne sont jamais partis/);

    const self = json(await client.callTool({ name: "why_not_received", arguments: { client: "A", ev: "state", at: T0 + 2001 } }));
    assert.equal(self.verdict, "excluded");
    assert.match(self.sends[0].detail, /son propre message « move »/);
    const gone = json(await client.callTool({ name: "why_not_received", arguments: { client: "B", ev: "news", at: "+6", window_s: 0.5 } }));
    assert.equal(gone.verdict, "disconnected");
    const got = json(await client.callTool({ name: "why_not_received", arguments: { client: "carol", ev: "tick", at: "+4" } }));
    assert.equal(got.verdict, "delivered_late", "reçu, avec une écriture retardée juste après");
    const never = json(await client.callTool({ name: "why_not_received", arguments: { client: "C", ev: "boom", at: "+4" } }));
    assert.equal(never.verdict, "not_sent");
    assert.match(never.explanation.join(" "), /jamais été envoyé/);
    const nobody = json(await client.callTool({ name: "why_not_received", arguments: { client: "zoe", at: "+4" } }));
    assert.equal(nobody.verdict, "unknown_client");

    const info = json(await client.callTool({ name: "client_info", arguments: { client: "alice" } }));
    assert.deepEqual(info.clients[0].groups.map((g: { group: string }) => g.group), ["g1", "g3"]);
    const bw = json(await client.callTool({ name: "bandwidth", arguments: { ev: "tick" } }));
    assert.equal(bw.types[0].deliveries, 2);
    assert.equal(bw.series.length, 1);
    const cmp = json(await client.callTool({ name: "compare_sessions", arguments: { a: id, b: "last" } }));
    assert.equal(cmp.a.id, cmp.b.id);

    const bad = await client.callTool({ name: "session_summary", arguments: { session: 99 } });
    assert.equal((bad as { isError?: boolean }).isError, true);
  } finally {
    await client.close();
    await c.close();
  }
});

test("accès : jeton exigé s'il est défini ; sans jeton, hôtes locaux seulement", async () => {
  const { c, url, connect } = await start({ mcp: { token: "secret" } });
  try {
    await assert.rejects(connect());
    const ok = await connect({ authorization: "Bearer secret" });
    assert.ok((await ok.listTools()).tools.length > 0);
    await ok.close();
  } finally {
    await c.close();
  }
  const open = await start();
  try {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } };
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const evil = await open.c.app.inject({ method: "POST", url: "/mcp", headers: { ...headers, host: "evil.example" }, payload: init });
    assert.equal(evil.statusCode, 403, "DNS rebinding : nom d'hôte étranger refusé");
    const local = await open.c.app.inject({ method: "POST", url: "/mcp", headers: { ...headers, host: "localhost:4700" }, payload: init });
    assert.equal(local.statusCode, 200);
    void url;
  } finally {
    await open.c.close();
  }
  const off = await start({ mcp: false });
  try {
    assert.equal((await fetch(off.url, { method: "POST" })).status, 404);
  } finally {
    await off.c.close();
  }
});

test("outils qui enregistrent : absents par défaut, limités quand ils sont activés", async () => {
  const { c, connect } = await start({ mcp: { write: true, limits: { recordingsPerHour: 2, triggersPerHour: 1, maxRecordMs: 60_000 } } });
  const client = await connect();
  const agent = { id: "jeu:1", host: "jeu", pid: 1, lib: "socket.io" };
  let seq = 0;
  const post = (events: Batch["events"] = []) => c.app.inject({ method: "POST", url: "/ingest", payload: { v: 1, agent, seq: seq++, t: Date.now(), mode: "detail", dropped: 0, events } satisfies Batch });
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["start_recording", "stop_recording", "freeze", "trigger"]) assert.ok(names.includes(n), n);

    const started = json(await client.callTool({ name: "start_recording", arguments: { name: "essai IA", seconds: 120 } }));
    assert.equal(started.session.origin, "mcp");
    assert.ok(Date.parse(started.ends_at) - Date.now() <= 60_000, "durée bornée par la limite");
    const twice = await client.callTool({ name: "start_recording", arguments: {} });
    assert.equal((twice as { isError?: boolean }).isError, true, "un seul à la fois");
    await post([{ k: "in", t: Date.now(), ns: "/", sid: "A", ev: "move", bytes: 1 }]);
    const stopped = json(await client.callTool({ name: "stop_recording", arguments: {} }));
    assert.equal(stopped.session.events, 1);

    const frozen = json(await client.callTool({ name: "freeze", arguments: { seconds: 10 } }));
    assert.equal(frozen.recordings_left_this_hour, 0);
    const third = await client.callTool({ name: "freeze", arguments: {} });
    assert.match((third as { content: { text: string }[] }).content[0].text, /limite atteinte : 2 enregistrements par heure/);

    const trig = json(await client.callTool({ name: "trigger", arguments: { reason: "vérifier le lag" } }));
    assert.equal(trig.agents, 1);
    const reply = (await post()).json() as { trigger?: string };
    assert.equal(reply.trigger, "IA : vérifier le lag", "transmis au module au lot suivant");
    const again = await client.callTool({ name: "trigger", arguments: { reason: "encore" } });
    assert.equal((again as { isError?: boolean }).isError, true);
  } finally {
    await client.close();
    await c.close();
  }
  const ro = await start();
  const roClient = await ro.connect();
  try {
    assert.ok(!(await roClient.listTools()).tools.some((t) => t.name === "trigger"));
  } finally {
    await roClient.close();
    await ro.c.close();
  }
});
