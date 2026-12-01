/**
 * Bots du banc d'essai : BOTS joueurs répartis dans ROOMS rooms, RATE message(s) par seconde chacun.
 * Mélange : ~90 % déplacements, ~5 % chat, ~4 % ping, ~1 % changement de room.
 *
 *   npm run bench:bots                 (1 000 bots, 100 rooms, 1 msg/s)
 *   BOTS=20 ROOMS=4 npm run bench:bots
 */

import { io, type Socket } from "socket.io-client";

const URL = process.env.SERVER_URL ?? "http://127.0.0.1:3000";
const BOTS = Number(process.env.BOTS ?? 1000);
const ROOMS = Number(process.env.ROOMS ?? 100);
const RATE = Number(process.env.RATE ?? 1);
const RAMP_PER_100MS = Number(process.env.RAMP ?? 50);
// Panne plantée « slow » (FAULT=slow, FAULT_AT=20) : à FAULT_AT, bot-9 ne lit plus rien (client
// lent : le serveur ne peut plus écrire), puis se déconnecte 12 s plus tard.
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
      console.log("[bots] bot-9 ne lit plus (client lent)");
      setTimeout(() => socket.disconnect(), 12_000);
    }, FAULT_AT);
  }

  const period = 1000 / RATE;
  // Décalage aléatoire pour ne pas envoyer tous en même temps.
  setTimeout(() => {
    setInterval(() => {
      if (!socket.connected) return;
      sent++;
      const r = Math.random();
      if (r < 0.9) socket.emit("move", { x: Math.random() * 1000, y: Math.random() * 1000 });
      else if (r < 0.95) socket.emit("chat", `salut de bot-${i}`, () => {});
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
  console.log(`[bots] connectés=${connected}/${BOTS} | envoyés=${Math.round(sent / 5)}/s | reçus=${Math.round(received / 5)}/s`);
  sent = 0;
  received = 0;
}, 5_000);

process.on("SIGINT", () => {
  for (const s of sockets) s.close();
  process.exit(0);
});
