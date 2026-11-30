/**
 * Branchement sans code : Node charge ce fichier avant le jeu, et il se branche tout seul
 * sur chaque serveur Socket.IO créé par le jeu.
 *
 *   NODE_OPTIONS="--import socketio-visualizer/register"  VISUALIZER_URL=http://127.0.0.1:4700/ingest  npm start
 *
 * Variables d'environnement :
 *   VISUALIZER_URL         adresse du collecteur. Absente : ce fichier ne fait rien.
 *   VISUALIZER_LABEL       chemin du nom lisible d'un joueur sur le socket, ex. data.name ou handshake.query.name
 *   VISUALIZER_NAMESPACES  "*" (défaut : tous) ou liste séparée par des virgules, ex. /,/admin
 *   VISUALIZER_TOKEN       jeton envoyé au collecteur (en-tête Authorization: Bearer …)
 *   VISUALIZER_ID          identifiant de ce serveur (défaut : nom de la machine:pid)
 *   VISUALIZER_MODE        "auto" (défaut : veille jusqu'à ce que le collecteur demande le détail) ou "detail"
 *   VISUALIZER_QUIET=1     pas de message au démarrage
 *
 * Fonctionne que le jeu utilise import ou require : dans les deux cas, Socket.IO est chargé par
 * le chargeur CommonJS de Node (Module._load), que ce fichier observe.
 */

import Module from "node:module";
import { isObserved, observe, type ObserveOptions } from "./agent/index.js";

const env = process.env;

if (env.VISUALIZER_URL) install(env.VISUALIZER_URL);

function install(collectorUrl: string) {
  const options: ObserveOptions = {
    collectorUrl,
    namespaces: parseNamespaces(env.VISUALIZER_NAMESPACES),
    ...(env.VISUALIZER_TOKEN ? { headers: { authorization: `Bearer ${env.VISUALIZER_TOKEN}` } } : {}),
    ...(env.VISUALIZER_ID ? { id: env.VISUALIZER_ID } : {}),
    ...(env.VISUALIZER_LABEL ? { label: pathReader(env.VISUALIZER_LABEL) } : {}),
    ...(env.VISUALIZER_MODE === "detail" ? { mode: "detail" as const } : {}),
  };

  const loader = Module as unknown as { _load: (...args: unknown[]) => unknown };
  const originalLoad = loader._load;
  const patchedClasses = new WeakSet<object>();
  const observedServers = new WeakSet<object>();

  loader._load = function (this: unknown, ...args: unknown[]) {
    const exports = originalLoad.apply(this, args);
    try {
      patchSocketIo(exports);
    } catch {
      /* ne jamais empêcher le jeu de charger ses modules */
    }
    return exports;
  };

  /** Reconnaît les exports de socket.io et intercepte la création des serveurs. */
  function patchSocketIo(exports: any) {
    const Server = exports?.Server;
    if (typeof Server !== "function" || typeof exports.Namespace !== "function") return;
    const proto = Server.prototype;
    if (typeof proto?.of !== "function" || patchedClasses.has(Server)) return;
    patchedClasses.add(Server);

    // Chaque new Server() appelle of("/") pendant sa construction. On se branche juste après
    // la construction (microtâche) : à ce moment, io est complet et le jeu n'a encore reçu
    // aucune connexion. Un io.adapter(...) ajouté ensuite par le jeu est suivi par le module.
    const originalOf = proto.of;
    proto.of = function (this: object, ...args: unknown[]) {
      const nsp = originalOf.apply(this, args);
      if (!observedServers.has(this)) {
        observedServers.add(this);
        const io = this;
        queueMicrotask(() => attach(io));
      }
      return nsp;
    };
  }

  function attach(io: object) {
    try {
      if (isObserved(io)) {
        // Le jeu appelle déjà observe(io) dans son code : on garde ce branchement-là.
        if (env.VISUALIZER_QUIET !== "1") console.log("[visualiseur] déjà branché par observe() dans le jeu");
        return;
      }
      observe(io as { of(name: string): unknown }, options);
      if (env.VISUALIZER_QUIET !== "1") {
        console.log(`[visualiseur] observation active → ${collectorUrl}`);
      }
    } catch (err) {
      console.warn("[visualiseur] branchement impossible, le jeu continue sans observation :", err);
    }
  }
}

function parseNamespaces(value: string | undefined): ObserveOptions["namespaces"] {
  if (!value || value.trim() === "*") return "*";
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : "*";
}

/** "data.name" → (socket) => socket.data?.name, converti en texte. */
function pathReader(path: string): NonNullable<ObserveOptions["label"]> {
  const keys = path.split(".").map((k) => k.trim()).filter(Boolean);
  return (socket) => {
    let v: any = socket;
    for (const k of keys) {
      if (v == null) return undefined;
      v = v[k];
    }
    return v == null ? undefined : String(v);
  };
}
