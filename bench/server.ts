/**
 * Benchmark fake game server: rooms, moves, chat, room ticks.
 * Measures its own cost every 5 seconds (CPU, loop latency, memory),
 * to compare with and without the module.
 *
 *   npm run bench:server              with the module
 *   npm run bench:server -- --no-observe   without the module (baseline)
 *   npm run bench:server:register     no code at all: the module is loaded at startup (--import)
 *
 * Planted faults (FAULT=kick,exclude,error; FAULT_AT=20 seconds after startup), to
 * check that Sockpit, or an AI reading its recordings, finds the cause:
 *   kick     on bot-7's first "move" after FAULT_AT, the handler removes it from its room by mistake:
 *            it no longer receives its room's "tick" or "state"
 *   exclude  from FAULT_AT on, the "tick" of bot-8's room excludes it by mistake
 *   slow     from FAULT_AT on, bot-9 receives four 450 KB "map" messages per second; with FAULT=slow
 *            on the bots side, it stops reading: delayed writes, then packets never sent when it leaves
 *   error    at FAULT_AT + 15 s, an unhandled promise rejection ("inconsistent score") stops the server
 */

import { createServer } from "node:http";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Server } from "socket.io";
import { observe } from "../packages/agent/src/index.js";

const PORT = Number(process.env.PORT ?? 3000);
const ROOMS = Number(process.env.ROOMS ?? 100);
const TICK_MS = Number(process.env.TICK_MS ?? 1000);
/** teams: cross-cutting rooms (about one player in three, on top of their room); 0 = none */
const TEAMS = Number(process.env.TEAMS ?? 0);
// --plain: the game doesn't call observe() (used with startup loading).
const PLAIN = process.argv.includes("--plain");
const OBSERVE = !PLAIN && !process.argv.includes("--no-observe");
const SIZE = process.argv.includes("--no-size") ? "off" : "estimate";
// --no-collector: batches are prepared (JSON) but not sent. Isolates the module's cost
// from the collector process, which competes for CPU when everything runs on one machine.
const NO_COLLECTOR = process.argv.includes("--no-collector");

const FAULTS = new Set((process.env.FAULT ?? "").split(",").filter(Boolean));
const FAULT_AT = Date.now() + Number(process.env.FAULT_AT ?? 20) * 1000;
const faulty = (what: string) => FAULTS.has(what) && Date.now() >= FAULT_AT;
if (FAULTS.size) console.log(`[server] planted faults: ${[...FAULTS].join(", ")} at ${new Date(FAULT_AT).toISOString()}`);

const http = createServer();
const io = new Server(http, { transports: ["websocket"] });

const observer = OBSERVE
  ? observe(io, {
      collectorUrl: process.env.SOCKPIT_URL ?? "http://127.0.0.1:4700/ingest",
      label: (s) => s.data?.name,
      size: SIZE,
      // MODE=detail: detail always sent; otherwise idle until the collector asks for it.
      mode: process.env.MODE === "detail" ? "detail" : "auto",
      // RECENT=0: without the last-seconds buffer (to measure its cost).
      ...(process.env.RECENT === "0" ? { recent: false as const } : {}),
      // CAUSE=0: without the cause → effect link (to measure its cost).
      ...(process.env.CAUSE === "0" ? { cause: false } : {}),
      // GROUPS=clear: room names in clear (to measure the cost of anonymization).
      ...(process.env.GROUPS === "clear" ? { groupNames: "clear" as const } : {}),
      // WIRE=0: without network write tracking (to measure its cost).
      ...(process.env.WIRE === "0" ? { wire: false as const } : {}),
      // BUDGET=0: without a cost ceiling; MAX_CPU=0.01: ceiling at 1% (to see it act).
      ...(process.env.BUDGET === "0" ? { budget: false as const } : {}),
      ...(process.env.MAX_CPU ? { budget: { maxCpu: Number(process.env.MAX_CPU) } } : {}),
      ...(NO_COLLECTOR ? { transport: (batch) => void JSON.stringify(batch) } : {}),
    })
  : undefined;

io.on("connection", (socket) => {
  const name = String(socket.handshake.query.name ?? socket.id);
  let room = String(socket.handshake.query.room ?? "room-0");
  socket.data.name = name;
  socket.join(room);
  // Team: room shared by players from different rooms (map: shared groups).
  const num = Number(name.replace(/\D/g, "")) || 0;
  const team = TEAMS > 0 && num % 3 === 0 ? `team-${Math.floor(num / 3) % TEAMS}` : undefined;
  if (team) socket.join(team);

  // Move: relayed to the other players in the room (socket.to → sender excluded).
  let kicked = false;
  socket.on("move", (pos: { x: number; y: number }) => {
    // Planted "kick" fault: the handler removes the player from its room by mistake.
    if (name === "bot-7" && !kicked && faulty("kick")) {
      kicked = true;
      socket.leave(room);
      return;
    }
    socket.to(room).emit("state", { id: socket.id, ...pos, t: Date.now() });
  });

  // Chat: broadcast to the whole room from the server, with an acknowledgement; one message in
  // two from a team player goes to their team.
  let chats = 0;
  socket.on("chat", (text: string, ack?: (r: string) => void) => {
    io.to(team && ++chats % 2 === 0 ? team : room).emit("chat", { from: name, text });
    ack?.("ok");
  });

  // Ping: direct reply to a single player (socket.emit).
  socket.on("ping-me", () => socket.emit("pong-me", { t: Date.now() }));

  // Room change.
  socket.on("switch", (next: string) => {
    socket.leave(room);
    room = String(next);
    socket.join(room);
    socket.emit("switched", { room });
  });
});

// Tick per room, like a game loop (io.to(room) → attributed to the server).
setInterval(() => {
  // Planted "exclude" fault: bot-8 excluded by mistake from its room's tick.
  const victim = faulty("exclude") ? [...io.sockets.sockets.values()].find((s) => s.data.name === "bot-8") : undefined;
  for (let i = 0; i < ROOMS; i++) {
    const to = io.to(`room-${i}`);
    (victim?.rooms.has(`room-${i}`) ? to.except(victim.id) : to).emit("tick", { room: i, t: Date.now() });
  }
}, TICK_MS);

// Planted "slow" fault: big messages for bot-9, which no longer reads them (bots side).
if (FAULTS.has("slow")) {
  const map = { tiles: "x".repeat(450_000) };
  setInterval(() => {
    if (!faulty("slow")) return;
    for (const s of io.sockets.sockets.values()) if (s.data.name === "bot-9") s.emit("map", map);
  }, 250);
}

// Planted "error" fault: unhandled promise rejection, the server stops (Sockpit triggers).
if (FAULTS.has("error")) {
  setTimeout(() => void Promise.reject(new Error("inconsistent score in room 3")), FAULT_AT - Date.now() + 15_000);
}

// Measuring the server's cost.
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
let lastCpu = process.cpuUsage();
let lastTime = process.hrtime.bigint();
let lastElu = performance.eventLoopUtilization();
// On Windows, timers have a granularity of about 15.6 ms: loop latency is
// coarse there. Event loop utilization (ELU) is the most reliable measure to compare.

setInterval(() => {
  const now = process.hrtime.bigint();
  const cpu = process.cpuUsage(lastCpu);
  const elapsedUs = Number(now - lastTime) / 1000;
  const cpuPct = ((cpu.user + cpu.system) / elapsedUs) * 100;
  lastCpu = process.cpuUsage();
  lastTime = now;
  const elu = performance.eventLoopUtilization(lastElu);
  lastElu = performance.eventLoopUtilization();
  const ms = (ns: number) => (ns / 1e6).toFixed(1);
  const s = observer?.stats();
  console.log(
    `[server ${PLAIN ? "no code, register" : OBSERVE ? (SIZE === "off" ? "module without size" : "with module") : "WITHOUT module"}] players=${io.engine.clientsCount}` +
      ` | CPU=${cpuPct.toFixed(1)}% | loop busy=${(elu.utilization * 100).toFixed(1)}%` +
      ` | loop p50=${ms(loop.percentile(50))} ms p99=${ms(loop.percentile(99))} ms max=${ms(loop.max)} ms` +
      ` | memory=${(process.memoryUsage().rss / 1048576).toFixed(0)} MB (heap ${(process.memoryUsage().heapUsed / 1048576).toFixed(0)} MB)` +
      (s ? ` | module ${s.mode}: events=${s.events} dropped=${s.dropped} batches ok=${s.batchesSent} failed=${s.batchesFailed} buffer=${s.buffered}` +
          ` last seconds=${s.recent} (${(s.recentBytes / 1048576).toFixed(1)} MB estimated) triggers=${s.triggers}` +
          ` estimated cost=${s.cpu}% cut=[${s.shed.join(",")}]` : ""),
  );
  loop.reset();
}, 5_000);

http.listen(PORT, () => {
  console.log(`[server] port ${PORT}, ${ROOMS} rooms, ${PLAIN ? "no call to the module (startup loading)" : `module ${OBSERVE ? "enabled" : "disabled"}`}`);
});

process.on("SIGINT", async () => {
  await observer?.stop();
  process.exit(0);
});
