/**
 * Sockpit — branchement sans code : Node charge ce fichier avant le jeu, et il se branche tout seul
 * sur chaque serveur Socket.IO créé par le jeu.
 *
 *   NODE_OPTIONS="--import @sockpit/agent/register"  SOCKPIT_URL=http://127.0.0.1:4700/ingest  npm start
 *
 * Variables d'environnement :
 *   SOCKPIT_URL            adresse du collecteur. Absente : ce fichier ne fait rien.
 *   SOCKPIT_LABEL          chemin du nom lisible d'un joueur sur le socket, ex. data.name ou handshake.query.name
 *   SOCKPIT_NAMESPACES     "*" (défaut : tous) ou liste séparée par des virgules, ex. /,/admin
 *   SOCKPIT_TOKEN          jeton envoyé au collecteur (en-tête Authorization: Bearer …)
 *   SOCKPIT_ID             identifiant de ce serveur (défaut : nom de la machine:pid)
 *   SOCKPIT_MODE           "auto" (défaut : veille jusqu'à ce que le collecteur demande le détail) ou "detail"
 *   SOCKPIT_GROUP_NAMES    "clear" pour envoyer les noms des groupes (rooms) en clair (défaut : anonymisés)
 *   SOCKPIT_MAX_CPU        plafond de coût du module en % d'un cœur (défaut : 3) ; "off" = pas de plafond
 *   SOCKPIT_QUIET=1        pas de message au démarrage
 *
 * Fonctionne que le jeu utilise import ou require : dans les deux cas, Socket.IO est chargé par
 * le chargeur CommonJS de Node (Module._load), que ce fichier observe.
 */

import Module from "node:module";
import { isObserved, observe, type ObserveOptions } from "./agent/index.js";

const env = process.env;

if (env.SOCKPIT_URL) install(env.SOCKPIT_URL);

function install(collectorUrl: string) {
  const options: ObserveOptions = {
    collectorUrl,
    namespaces: parseNamespaces(env.SOCKPIT_NAMESPACES),
    ...(env.SOCKPIT_TOKEN ? { headers: { authorization: `Bearer ${env.SOCKPIT_TOKEN}` } } : {}),
    ...(env.SOCKPIT_ID ? { id: env.SOCKPIT_ID } : {}),
    ...(env.SOCKPIT_LABEL ? { label: pathReader(env.SOCKPIT_LABEL) } : {}),
    ...(env.SOCKPIT_MODE === "detail" ? { mode: "detail" as const } : {}),
    ...(env.SOCKPIT_GROUP_NAMES === "clear" ? { groupNames: "clear" as const } : {}),
    ...parseBudget(env.SOCKPIT_MAX_CPU),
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
        if (env.SOCKPIT_QUIET !== "1") console.log("[sockpit] déjà branché par observe() dans le jeu");
        return;
      }
      observe(io as { of(name: string): unknown }, options);
      if (env.SOCKPIT_QUIET !== "1") {
        console.log(`[sockpit] observation active → ${collectorUrl}`);
      }
    } catch (err) {
      console.warn("[sockpit] branchement impossible, le jeu continue sans observation :", err);
    }
  }
}

/** "3" → plafond à 3 % d'un cœur ; "off" → pas de plafond ; absent ou illisible → défaut du module. */
function parseBudget(value: string | undefined): Pick<ObserveOptions, "budget"> {
  if (!value) return {};
  if (value.trim() === "off") return { budget: false };
  const pct = Number(value.replace(",", "."));
  return pct > 0 ? { budget: { maxCpu: pct / 100 } } : {};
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
