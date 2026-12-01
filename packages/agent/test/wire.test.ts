/**
 * "Written to the network" (prototype, step 3, block F), with the real Socket.IO and a real client.
 * The slow client is simulated by pausing its TCP socket: the server can no longer write.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { io as connect } from "socket.io-client";
import { observe, type Batch, type ObsEvent } from "../src/index.js";

async function setup() {
  const http = createServer();
  const io = new Server(http, { transports: ["websocket"] });
  const batches: Batch[] = [];
  const observer = observe(io, { mode: "detail", flushIntervalMs: 60_000, triggers: { maxMessageBytes: false }, transport: (b) => { batches.push(b); } });
  const connected = new Promise<Socket>((r) => io.on("connection", r));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  const client = connect(`http://127.0.0.1:${(http.address() as { port: number }).port}`, { transports: ["websocket"] });
  const server = await connected;
  // Client TCP socket (engine.io-client → ws): pausing it blocks writes on the server side.
  const tcp = (client.io.engine as any).transport.ws._socket as import("node:net").Socket;
  const events = () => batches.flatMap((b) => b.events);
  const close = async () => { await observer.stop(); client.close(); await new Promise((r) => io.close(() => r(undefined))); };
  return { server, client, tcp, observer, events, close };
}

const big = (c: string) => c.repeat(1_000_000);

test("slow client: pending packets are reported once written", async () => {
  const { server, client, tcp, observer, events, close } = await setup();
  try {
  let received = 0;
  client.on("big", () => received++);
  tcp.pause();
  for (let i = 0; i < 20; i++) server.emit("big", big("x"));
  await new Promise((r) => setTimeout(r, 300));
  tcp.resume();
  const t0 = Date.now();
  while (received < 20 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
  assert.equal(received, 20);
  await observer.flush();
  const wire = events().filter((e): e is Extract<ObsEvent, { k: "wire" }> => e.k === "wire");
  assert.ok(wire.length >= 1, "at least one queue flushed after waiting");
  assert.ok(wire.some((w) => w.waitMs >= 250), `measured wait: ${wire.map((w) => w.waitMs).join(", ")} ms`);
  // The first packet may leave before the queue gets stuck: it is not necessarily delayed.
  assert.ok(wire.reduce((n, w) => n + w.packets, 0) >= 19, "packets left in the queue are counted");
  } finally {
    await close();
  }
});

test("client cut off: packets never written are counted on disconnect", async () => {
  const { server, tcp, observer, events, close } = await setup();
  try {
  tcp.pause();
  for (let i = 0; i < 20; i++) server.emit("big", big("y"));
  await new Promise((r) => setTimeout(r, 100));
  tcp.destroy();
  await new Promise((r) => setTimeout(r, 300));
  await observer.flush();
  const d = events().find((e) => e.k === "disconnect");
  assert.ok(d && d.k === "disconnect" && (d.unsent ?? 0) >= 15, `never written: ${d && d.k === "disconnect" ? d.unsent : "?"}`);
  } finally {
    await close();
  }
});

test("fast client: no write event", async () => {
  const { server, client, observer, events, close } = await setup();
  try {
    let received = 0;
    client.on("small", () => received++);
    for (let i = 0; i < 200; i++) server.emit("small", { i });
    const t0 = Date.now();
    while (received < 200 && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 10));
    await observer.flush();
    assert.equal(events().filter((e) => e.k === "wire").length, 0);
  } finally {
    await close();
  }
});
