/**
 * Benchmark bots: BOTS players spread over ROOMS rooms, RATE message(s) per second each.
 * Mix: ~90% moves, ~5% chat, ~4% ping, ~1% room change.
 *
 *   npm run bench:bots                 (1,000 bots, 100 rooms, 1 msg/s)
 *   BOTS=20 ROOMS=4 npm run bench:bots
 */

import { io, type Socket } from "socket.io-client";

const URL = process.env.SERVER_URL ?? "http://127.0.0.1:3000";
const BOTS = Number(process.env.BOTS ?? 1000);
const ROOMS = Number(process.env.ROOMS ?? 100);
const RATE = Number(process.env.RATE ?? 1);
const RAMP_PER_100MS = Number(process.env.RAMP ?? 50);
// Planted "slow" fault (FAULT=slow, FAULT_AT=20): at FAULT_AT, bot-9 stops reading (slow
// client: the server can no longer write), then disconnects 12 s later.
const SLOW = (process.env.FAULT ?? "").split(",").includes("slow");
const FAULT_AT = Number(process.env.FAULT_AT ?? 20) * 1000;

const sockets: Socket[] = [];
let received = 0;
let sent = 0;

function startBot(i: number) {
  const socket = io(URL, {
    transports: ["websocket"],
    query: { name: `bot-${i}`, room: `room-${i % ROOMS}` },
    reconnection: true,
  });
  socket.onAny(() => received++);
  sockets.push(socket);
  if (SLOW && i === 9) {
    setTimeout(() => {
      const ws = (socket.io.engine as unknown as { transport: { ws?: { _socket?: { pause(): void } } } }).transport.ws;
      ws?._socket?.pause();
      console.log("[bots] bot-9 stops reading (slow client)");
      setTimeout(() => socket.disconnect(), 12_000);
    }, FAULT_AT);
  }

  const period = 1000 / RATE;
  // Random offset so they don't all send at the same time.
  setTimeout(() => {
    setInterval(() => {
      if (!socket.connected) return;
      sent++;
      const r = Math.random();
      if (r < 0.9) socket.emit("move", { x: Math.random() * 1000, y: Math.random() * 1000 });
      else if (r < 0.95) socket.emit("chat", `hi from bot-${i}`, () => {});
      else if (r < 0.99) socket.emit("ping-me");
      else socket.emit("switch", `room-${Math.floor(Math.random() * ROOMS)}`);
    }, period);
  }, Math.random() * period);
}

let started = 0;
const ramp = setInterval(() => {
  for (let k = 0; k < RAMP_PER_100MS && started < BOTS; k++) startBot(started++);
  if (started >= BOTS) clearInterval(ramp);
}, 100);

setInterval(() => {
  const connected = sockets.filter((s) => s.connected).length;
  console.log(`[bots] connected=${connected}/${BOTS} | sent=${Math.round(sent / 5)}/s | received=${Math.round(received / 5)}/s`);
  sent = 0;
  received = 0;
}, 5_000);

process.on("SIGINT", () => {
  for (const s of sockets) s.close();
  process.exit(0);
});
