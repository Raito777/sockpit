/**
 * Sockpit — zero-code attach: Node loads this file before the game, and it attaches itself
 * to every Socket.IO server the game creates.
 *
 *   NODE_OPTIONS="--import @sockpit/agent/register"  SOCKPIT_URL=http://127.0.0.1:4700/ingest  npm start
 *
 * Environment variables:
 *   SOCKPIT_URL            collector address. Unset: this file does nothing.
 *   SOCKPIT_LABEL          path to a readable player name on the socket, e.g. data.name or handshake.query.name
 *   SOCKPIT_NAMESPACES     "*" (default: all) or a comma-separated list, e.g. /,/admin
 *   SOCKPIT_TOKEN          token sent to the collector (Authorization: Bearer … header)
 *   SOCKPIT_ID             identifier of this server (default: hostname:pid)
 *   SOCKPIT_MODE           "auto" (default: idle until the collector asks for detail) or "detail"
 *   SOCKPIT_GROUP_NAMES    "clear" to send group (room) names in clear (default: anonymized)
 *   SOCKPIT_MAX_CPU        cost ceiling of the module in % of one core (default: 3); "off" = no ceiling
 *   SOCKPIT_QUIET=1        no startup message
 *
 * Works whether the game uses import or require: in both cases, Socket.IO is loaded by
 * Node's CommonJS loader (Module._load), which this file observes.
 */

import Module from "node:module";
import { isObserved, observe, type ObserveOptions } from "./index.js";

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
      /* never keep the game from loading its modules */
    }
    return exports;
  };

  /** Recognizes socket.io's exports and intercepts server creation. */
  function patchSocketIo(exports: any) {
    const Server = exports?.Server;
    if (typeof Server !== "function" || typeof exports.Namespace !== "function") return;
    const proto = Server.prototype;
    if (typeof proto?.of !== "function" || patchedClasses.has(Server)) return;
    patchedClasses.add(Server);

    // Every new Server() calls of("/") during construction. We attach right after
    // construction (microtask): at that point, io is complete and the game has not received
    // any connection yet. An io.adapter(...) added later by the game is followed by the module.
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
        // The game already calls observe(io) in its code: keep that attach.
        if (env.SOCKPIT_QUIET !== "1") console.log("[sockpit] already attached by observe() in the game");
        return;
      }
      observe(io as { of(name: string): unknown }, options);
      if (env.SOCKPIT_QUIET !== "1") {
        console.log(`[sockpit] observation active → ${collectorUrl}`);
      }
    } catch (err) {
      console.warn("[sockpit] could not attach, the game keeps running without observation:", err);
    }
  }
}

/** "3" → ceiling at 3% of one core; "off" → no ceiling; unset or unreadable → module default. */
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

/** "data.name" → (socket) => socket.data?.name, converted to text. */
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
