#!/usr/bin/env node
/**
 * Lance le collecteur.
 *
 *   node packages/collector/dist/main.js        (ou npm run collector à la racine, sans compiler)
 *
 * Variables d'environnement :
 *   PORT                    port (défaut 4700) ; le module envoie à http://127.0.0.1:4700/ingest
 *   HOST                    adresse d'écoute (défaut 127.0.0.1 : local seulement, en attendant
 *                           l'authentification ; 0.0.0.0 dans l'image Docker, publiée en local)
 *   SOCKPIT_TOKEN           jeton attendu du module (Authorization: Bearer …) ; absent = pas de vérification
 *   SOCKPIT_BLACKBOX_MS     durée gardée en mémoire (défaut 300 000 = 5 minutes)
 *   SOCKPIT_WEB_ROOT        dossier de la page compilée (défaut : packages/web/dist)
 *   SOCKPIT_DATA            fichier SQLite des sessions enregistrées (défaut : data/sockpit.db
 *                           dans le dossier courant ; /data/sockpit.db dans l'image Docker)
 *   SOCKPIT_RETENTION_DAYS  conservation des sessions (défaut 30 jours)
 *   SOCKPIT_MAX_SESSIONS    nombre de sessions gardées (défaut 10 ; au-delà, les plus anciennes partent)
 *   SOCKPIT_MCP             off : pas de serveur MCP (/mcp) pour les IA
 *   SOCKPIT_MCP_TOKEN       jeton exigé par /mcp (Authorization: Bearer …). Obligatoire si HOST n'est
 *                           pas local (sinon /mcp reste coupé) ; sans jeton, noms d'hôte locaux seulement
 *   SOCKPIT_MCP_HOSTS       noms d'hôte acceptés sans jeton en plus des noms locaux (séparés par des virgules)
 *   SOCKPIT_MCP_WRITE       1 : outils qui enregistrent ou déclenchent (2 min par enregistrement au plus,
 *                           20 enregistrements et 10 déclenchements par heure)
 *
 * node:sqlite est encore « expérimental » : lancer avec --disable-warning=ExperimentalWarning
 * (fait par npm start et l'image Docker) pour ne pas afficher l'avertissement.
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCollector, type CollectorOptions } from "./collector.js";

const env = process.env;
const port = Number(env.PORT ?? 4700);
const host = env.HOST ?? "127.0.0.1";
const webRoot = env.SOCKPIT_WEB_ROOT ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));

const dataPath = resolve(env.SOCKPIT_DATA ?? "data/sockpit.db");
mkdirSync(dirname(dataPath), { recursive: true });

const local = ["127.0.0.1", "localhost", "::1"].includes(host);
const mcpToken = env.SOCKPIT_MCP_TOKEN || undefined;
let mcpNote: string;
let mcp: CollectorOptions["mcp"];
if (env.SOCKPIT_MCP === "off") {
  mcp = false;
  mcpNote = "serveur MCP coupé (SOCKPIT_MCP=off)";
} else if (!local && !mcpToken) {
  mcp = false;
  mcpNote = `serveur MCP coupé : le collecteur écoute sur ${host}, il faut un jeton (SOCKPIT_MCP_TOKEN)`;
} else {
  const write = env.SOCKPIT_MCP_WRITE === "1";
  mcp = { token: mcpToken, write, allowedHosts: env.SOCKPIT_MCP_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean) };
  mcpNote = `serveur MCP pour les IA : /mcp${mcpToken ? " (jeton exigé)" : " (local seulement)"}${write ? ", outils d'enregistrement activés" : ", lecture seule"}`;
}

const collector = await createCollector({
  mcp,
  dataPath,
  retentionMs: env.SOCKPIT_RETENTION_DAYS ? Number(env.SOCKPIT_RETENTION_DAYS) * 24 * 3600_000 : undefined,
  maxSessions: env.SOCKPIT_MAX_SESSIONS ? Number(env.SOCKPIT_MAX_SESSIONS) : undefined,
  token: env.SOCKPIT_TOKEN || undefined,
  blackBoxMs: env.SOCKPIT_BLACKBOX_MS ? Number(env.SOCKPIT_BLACKBOX_MS) : undefined,
  webRoot,
});
await collector.app.listen({ port, host });
console.log(`[sockpit] sessions enregistrées dans ${dataPath}`);
console.log(`[sockpit] ${mcpNote}`);
console.log(`[sockpit] collecteur sur http://${host === "0.0.0.0" ? "localhost" : host}:${port} — module : SOCKPIT_URL=http://127.0.0.1:${port}/ingest${env.SOCKPIT_TOKEN ? " (jeton exigé)" : ""}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void collector.close().then(() => process.exit(0));
  });
}
