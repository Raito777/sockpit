/**
 * Faux serveur de jeu écrit en CommonJS (require), sans aucun code pour le visualiseur.
 * Sert à vérifier le chargement au démarrage avec un jeu en require :
 *
 *   npm run bench:server:register:cjs
 */

const { createServer } = require("node:http");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT ?? 3000);
const ROOMS = Number(process.env.ROOMS ?? 100);

const http = createServer();
const io = new Server(http, { transports: ["websocket"] });

io.on("connection", (socket) => {
  socket.data.name = String(socket.handshake.query.name ?? socket.id);
  let room = String(socket.handshake.query.room ?? "room-0");
  socket.join(room);
  socket.on("move", (pos) => socket.to(room).emit("state", { id: socket.id, ...pos, t: Date.now() }));
  socket.on("chat", (text, ack) => { io.to(room).emit("chat", { text }); if (ack) ack("ok"); });
  socket.on("ping-me", () => socket.emit("pong-me", { t: Date.now() }));
  socket.on("switch", (next) => { socket.leave(room); room = String(next); socket.join(room); socket.emit("switched", { room }); });
});

setInterval(() => {
  for (let i = 0; i < ROOMS; i++) io.to(`room-${i}`).emit("tick", { room: i, t: Date.now() });
}, 1000);

http.listen(PORT, () => console.log(`[serveur CJS] port ${PORT}, ${ROOMS} rooms, aucun appel au module`));
