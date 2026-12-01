/**
 * Faux serveur de jeu du banc d'essai : rooms, déplacements, chat, ticks de room.
 * Mesure son propre coût toutes les 5 secondes (CPU, latence de boucle, mémoire),
 * pour comparer avec et sans le module.
 *
 *   npm run bench:server              avec le module
 *   npm run bench:server -- --no-observe   sans le module (référence)
 *   npm run bench:server:register     sans aucun code : le module est chargé au démarrage (--import)
 *
 * Pannes plantées (FAULT=kick,exclude,error ; FAULT_AT=20 secondes après le démarrage), pour
 * vérifier que Sockpit, ou une IA qui lit ses enregistrements, en retrouve la cause :
 *   kick     au premier « move » de bot-7 après FAULT_AT, le gestionnaire le sort de sa room par erreur :
 *            il ne reçoit plus ni les « tick » ni les « state » de sa room
 *   exclude  à partir de FAULT_AT, le « tick » de la room de bot-8 l'exclut par erreur
 *   slow     à partir de FAULT_AT, bot-9 reçoit quatre « map » de 450 Ko par seconde ; avec FAULT=slow
 *            côté bots, il ne lit plus rien : écritures retardées, puis paquets jamais envoyés à son départ
 *   error    à FAULT_AT + 15 s, une promesse rejetée non gérée (« score incohérent ») arrête le serveur
 */

import { createServer } from "node:http";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Server } from "socket.io";
import { observe } from "../packages/agent/src/index.js";

const PORT = Number(process.env.PORT ?? 3000);
const ROOMS = Number(process.env.ROOMS ?? 100);
const TICK_MS = Number(process.env.TICK_MS ?? 1000);
/** équipes : rooms transversales (un joueur sur trois environ, en plus de sa room) ; 0 = aucune */
const TEAMS = Number(process.env.TEAMS ?? 0);
// --plain : le jeu n'appelle pas observe() (utilisé avec le chargement au démarrage).
const PLAIN = process.argv.includes("--plain");
const OBSERVE = !PLAIN && !process.argv.includes("--no-observe");
const SIZE = process.argv.includes("--no-size") ? "off" : "estimate";
// --no-collector : les lots sont préparés (JSON) mais pas envoyés. Isole le coût du module
// de celui du processus collecteur, qui se dispute le CPU quand tout tourne sur une machine.
const NO_COLLECTOR = process.argv.includes("--no-collector");

const FAULTS = new Set((process.env.FAULT ?? "").split(",").filter(Boolean));
const FAULT_AT = Date.now() + Number(process.env.FAULT_AT ?? 20) * 1000;
const faulty = (what: string) => FAULTS.has(what) && Date.now() >= FAULT_AT;
if (FAULTS.size) console.log(`[serveur] pannes plantées : ${[...FAULTS].join(", ")} à ${new Date(FAULT_AT).toISOString()}`);

const http = createServer();
const io = new Server(http, { transports: ["websocket"] });

const observer = OBSERVE
  ? observe(io, {
      collectorUrl: process.env.SOCKPIT_URL ?? "http://127.0.0.1:4700/ingest",
      label: (s) => s.data?.name,
      size: SIZE,
      // MODE=detail : détail toujours envoyé ; sinon veille jusqu'à ce que le collecteur le demande.
      mode: process.env.MODE === "detail" ? "detail" : "auto",
      // RECENT=0 : sans tampon des dernières secondes (pour mesurer son coût).
      ...(process.env.RECENT === "0" ? { recent: false as const } : {}),
      // CAUSE=0 : sans lien cause → effet (pour mesurer son coût).
      ...(process.env.CAUSE === "0" ? { cause: false } : {}),
      // GROUPS=clear : noms des rooms en clair (pour mesurer le coût de l'anonymisation).
      ...(process.env.GROUPS === "clear" ? { groupNames: "clear" as const } : {}),
      // WIRE=0 : sans surveillance de l'écriture sur le réseau (pour mesurer son coût).
      ...(process.env.WIRE === "0" ? { wire: false as const } : {}),
      // BUDGET=0 : sans plafond de coût ; MAX_CPU=0.01 : plafond à 1 % (pour le voir agir).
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
  // Équipe : room partagée par des joueurs de rooms différentes (carte : groupes communs).
  const num = Number(name.replace(/\D/g, "")) || 0;
  const team = TEAMS > 0 && num % 3 === 0 ? `team-${Math.floor(num / 3) % TEAMS}` : undefined;
  if (team) socket.join(team);

  // Déplacement : relayé aux autres joueurs de la room (socket.to → émetteur exclu).
  let kicked = false;
  socket.on("move", (pos: { x: number; y: number }) => {
    // Panne plantée « kick » : le gestionnaire sort le joueur de sa room par erreur.
    if (name === "bot-7" && !kicked && faulty("kick")) {
      kicked = true;
      socket.leave(room);
      return;
    }
    socket.to(room).emit("state", { id: socket.id, ...pos, t: Date.now() });
  });

  // Chat : diffusé à toute la room depuis le serveur, avec accusé de réception ; un message sur
  // deux d'un joueur d'équipe va à son équipe.
  let chats = 0;
  socket.on("chat", (text: string, ack?: (r: string) => void) => {
    io.to(team && ++chats % 2 === 0 ? team : room).emit("chat", { from: name, text });
    ack?.("ok");
  });

  // Ping : réponse directe à un seul joueur (socket.emit).
  socket.on("ping-me", () => socket.emit("pong-me", { t: Date.now() }));

  // Changement de room.
  socket.on("switch", (next: string) => {
    socket.leave(room);
    room = String(next);
    socket.join(room);
    socket.emit("switched", { room });
  });
});

// Tick par room, comme une boucle de jeu (io.to(room) → attribué au serveur).
setInterval(() => {
  // Panne plantée « exclude » : bot-8 exclu par erreur du tick de sa room.
  const victim = faulty("exclude") ? [...io.sockets.sockets.values()].find((s) => s.data.name === "bot-8") : undefined;
  for (let i = 0; i < ROOMS; i++) {
    const to = io.to(`room-${i}`);
    (victim?.rooms.has(`room-${i}`) ? to.except(victim.id) : to).emit("tick", { room: i, t: Date.now() });
  }
}, TICK_MS);

// Panne plantée « slow » : de gros messages pour bot-9, qui ne les lit plus (côté bots).
if (FAULTS.has("slow")) {
  const map = { tiles: "x".repeat(450_000) };
  setInterval(() => {
    if (!faulty("slow")) return;
    for (const s of io.sockets.sockets.values()) if (s.data.name === "bot-9") s.emit("map", map);
  }, 250);
}

// Panne plantée « error » : promesse rejetée non gérée, le serveur s'arrête (Sockpit déclenche).
if (FAULTS.has("error")) {
  setTimeout(() => void Promise.reject(new Error("score incohérent dans la room 3")), FAULT_AT - Date.now() + 15_000);
}

// Mesure du coût du serveur.
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
let lastCpu = process.cpuUsage();
let lastTime = process.hrtime.bigint();
let lastElu = performance.eventLoopUtilization();
// Sous Windows, les minuteries ont une granularité d'environ 15,6 ms : la latence de boucle
// y est grossière. L'occupation de la boucle (ELU) est la mesure la plus fiable pour comparer.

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
    `[serveur ${PLAIN ? "sans code, register" : OBSERVE ? (SIZE === "off" ? "module sans taille" : "avec module") : "SANS module"}] joueurs=${io.engine.clientsCount}` +
      ` | CPU=${cpuPct.toFixed(1)} % | boucle occupée=${(elu.utilization * 100).toFixed(1)} %` +
      ` | boucle p50=${ms(loop.percentile(50))} ms p99=${ms(loop.percentile(99))} ms max=${ms(loop.max)} ms` +
      ` | mémoire=${(process.memoryUsage().rss / 1048576).toFixed(0)} Mo (tas ${(process.memoryUsage().heapUsed / 1048576).toFixed(0)} Mo)` +
      (s ? ` | module ${s.mode}: événements=${s.events} perdus=${s.dropped} lots ok=${s.batchesSent} échecs=${s.batchesFailed} tampon=${s.buffered}` +
          ` dernières secondes=${s.recent} (${(s.recentBytes / 1048576).toFixed(1)} Mo estimés) déclenchements=${s.triggers}` +
          ` coût estimé=${s.cpu} % coupé=[${s.shed.join(",")}]` : ""),
  );
  loop.reset();
}, 5_000);

http.listen(PORT, () => {
  console.log(`[serveur] port ${PORT}, ${ROOMS} rooms, ${PLAIN ? "aucun appel au module (chargement au démarrage)" : `module ${OBSERVE ? "activé" : "désactivé"}`}`);
});

process.on("SIGINT", async () => {
  await observer?.stop();
  process.exit(0);
});
