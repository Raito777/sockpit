/** The collector's MCP server, tried with the official client (real protocol, HTTP). */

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

/** Records the small game into a finished session. */
function record(c: Awaited<ReturnType<typeof createCollector>>) {
  const s = c.sessions.create("partie", "manual", T0, null);
  for (const b of scenario()) c.sessions.append(s.id, b, b.t);
  c.sessions.finish(s.id, T0 + 7000);
  return s.id;
}

const json = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);

test("read tools: sessions, summary, events, cause, why not received", async () => {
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
    assert.match(list.sessions[0].headline, /inconsistent score/);

    const sum = json(await client.callTool({ name: "session_summary", arguments: {} }));
    assert.equal(sum.session.id, id, "without a number: the most recent");
    assert.equal(sum.anomalies.wire_delayed, 1);

    // Pages of 5 events, without gaps or duplicates.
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
    assert.deepEqual(forAlice.events.map((e: { ev: string }) => e.ev), ["move", "state", "switch"], "by readable name: sent by A, broadcast by A");

    const out = forAlice.events.find((e: { ev: string }) => e.ev === "switch");
    const tr = json(await client.callTool({ name: "trace", arguments: { event_id: out.id } }));
    assert.deepEqual(tr.effects.map((e: { kind: string }) => e.kind), ["leave", "join", "out"]);

    // A left g1 (message "switch") before the tick sent to g1.
    const why = json(await client.callTool({ name: "why_not_received", arguments: { client: "alice", ev: "tick", at: "+4", window_s: 1 } }));
    assert.equal(why.verdict, "not_targeted");
    assert.equal(why.sends[0].status, "not_targeted");
    assert.match(why.sends[0].detail, /targeted g1, which the client had left at 2026-12-01T13:00:03.001Z/);
    assert.ok(why.explanation.some((l: string) => /left g1 .*message "switch" from this client itself/.test(l)), why.explanation.join("\n"));
    // Leave outside the window: still mentioned.
    const later = json(await client.callTool({ name: "why_not_received", arguments: { client: "alice", ev: "news", at: "+6", window_s: 0.5 } }));
    assert.ok(later.explanation.some((l: string) => /left g1/.test(l)));
    // B was no longer reading: its 4 packets never written cover its last sends.
    const stuck = json(await client.callTool({ name: "why_not_received", arguments: { client: "B", ev: "tick", at: "+4", window_s: 0.5 } }));
    assert.equal(stuck.verdict, "never_written");
    assert.match(stuck.explanation.join(" "), /never went out/);

    const self = json(await client.callTool({ name: "why_not_received", arguments: { client: "A", ev: "state", at: T0 + 2001 } }));
    assert.equal(self.verdict, "excluded");
    assert.match(self.sends[0].detail, /its own message "move"/);
    const gone = json(await client.callTool({ name: "why_not_received", arguments: { client: "B", ev: "news", at: "+6", window_s: 0.5 } }));
    assert.equal(gone.verdict, "disconnected");
    const got = json(await client.callTool({ name: "why_not_received", arguments: { client: "carol", ev: "tick", at: "+4" } }));
    assert.equal(got.verdict, "delivered_late", "received, with a delayed write right after");
    const never = json(await client.callTool({ name: "why_not_received", arguments: { client: "C", ev: "boom", at: "+4" } }));
    assert.equal(never.verdict, "not_sent");
    assert.match(never.explanation.join(" "), /was never sent/);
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

test("access: token required if set; without a token, local hosts only", async () => {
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
    assert.equal(evil.statusCode, 403, "DNS rebinding: foreign host name refused");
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

test("recording tools: absent by default, rate-limited when enabled", async () => {
  const { c, connect } = await start({ mcp: { write: true, limits: { recordingsPerHour: 2, triggersPerHour: 1, maxRecordMs: 60_000 } } });
  const client = await connect();
  const agent = { id: "game:1", host: "game", pid: 1, lib: "socket.io" };
  let seq = 0;
  const post = (events: Batch["events"] = []) => c.app.inject({ method: "POST", url: "/ingest", payload: { v: 1, agent, seq: seq++, t: Date.now(), mode: "detail", dropped: 0, events } satisfies Batch });
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["start_recording", "stop_recording", "freeze", "trigger"]) assert.ok(names.includes(n), n);

    const started = json(await client.callTool({ name: "start_recording", arguments: { name: "AI test", seconds: 120 } }));
    assert.equal(started.session.origin, "mcp");
    assert.ok(Date.parse(started.ends_at) - Date.now() <= 60_000, "duration bounded by the limit");
    const twice = await client.callTool({ name: "start_recording", arguments: {} });
    assert.equal((twice as { isError?: boolean }).isError, true, "only one at a time");
    await post([{ k: "in", t: Date.now(), ns: "/", sid: "A", ev: "move", bytes: 1 }]);
    const stopped = json(await client.callTool({ name: "stop_recording", arguments: {} }));
    assert.equal(stopped.session.events, 1);

    const frozen = json(await client.callTool({ name: "freeze", arguments: { seconds: 10 } }));
    assert.equal(frozen.recordings_left_this_hour, 0);
    const third = await client.callTool({ name: "freeze", arguments: {} });
    assert.match((third as { content: { text: string }[] }).content[0].text, /limit reached: 2 recordings per hour/);

    const trig = json(await client.callTool({ name: "trigger", arguments: { reason: "check the lag" } }));
    assert.equal(trig.agents, 1);
    const reply = (await post()).json() as { trigger?: string };
    assert.equal(reply.trigger, "AI: check the lag", "passed on to the module with the next batch");
    const again = await client.callTool({ name: "trigger", arguments: { reason: "again" } });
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
