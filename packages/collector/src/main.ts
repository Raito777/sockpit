#!/usr/bin/env node
/**
 * Starts the collector.
 *
 *   node packages/collector/dist/main.js        (or npm run collector at the root, without building)
 *
 * Environment variables:
 *   PORT                    port (default 4700); the module sends to http://127.0.0.1:4700/ingest
 *   HOST                    listen address (default 127.0.0.1: local only; 0.0.0.0 in the Docker image)
 *   SOCKPIT_PASSWORD        page password. Unset: the page and its API only answer on local host
 *                           names (localhost, 127.0.0.1, [::1]); required to open it from elsewhere
 *   SOCKPIT_HOSTS           host names accepted without a password in addition to local names (comma-separated)
 *   SOCKPIT_TRUST_PROXY     1: behind an HTTPS reverse proxy (X-Forwarded-Proto, X-Forwarded-For)
 *   SOCKPIT_TOKEN           token expected from the module (Authorization: Bearer …); unset = no check
 *   SOCKPIT_BLACKBOX_MS     duration kept in memory (default 300,000 = 5 minutes)
 *   SOCKPIT_WEB_ROOT        folder of the built page (default: packages/web/dist)
 *   SOCKPIT_DATA            SQLite file of recorded sessions (default: data/sockpit.db
 *                           in the current folder; /data/sockpit.db in the Docker image)
 *   SOCKPIT_RETENTION_DAYS  session retention (default 30 days)
 *   SOCKPIT_MAX_SESSIONS    number of sessions kept (default 10; beyond it, the oldest go first)
 *   SOCKPIT_REGROUP_HOURS   an error already recorded that comes back within this delay is only counted,
 *                           not recorded again (default 24; 0 = record every time)
 *   SOCKPIT_MCP             off: no MCP server (/mcp) for AIs
 *   SOCKPIT_MCP_TOKEN       token required by /mcp (Authorization: Bearer …). Required if HOST is
 *                           not local (otherwise /mcp stays off); without a token, local host names only
 *   SOCKPIT_MCP_HOSTS       host names accepted without a token in addition to local names (comma-separated)
 *   SOCKPIT_MCP_WRITE       1: tools that record or trigger (2 min per recording at most,
 *                           20 recordings and 10 triggers per hour)
 *
 * node:sqlite is still "experimental": start with --disable-warning=ExperimentalWarning
 * (done by npm start and the Docker image) to hide the warning.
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
  mcpNote = "MCP server off (SOCKPIT_MCP=off)";
} else if (!local && !mcpToken) {
  mcp = false;
  mcpNote = `MCP server off: the collector listens on ${host}, a token is required (SOCKPIT_MCP_TOKEN)`;
} else {
  const write = env.SOCKPIT_MCP_WRITE === "1";
  mcp = { token: mcpToken, write, allowedHosts: env.SOCKPIT_MCP_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean) };
  mcpNote = `MCP server for AIs: /mcp${mcpToken ? " (token required)" : " (local only)"}${write ? ", recording tools enabled" : ", read-only"}`;
}

const password = env.SOCKPIT_PASSWORD || undefined;
const pageNote = password
  ? "page protected by a password (SOCKPIT_PASSWORD)"
  : `page without a password: only reachable via localhost${env.SOCKPIT_HOSTS ? ` and ${env.SOCKPIT_HOSTS}` : ""}`;

const collector = await createCollector({
  auth: { password, allowedHosts: env.SOCKPIT_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean) },
  trustProxy: env.SOCKPIT_TRUST_PROXY === "1",
  mcp,
  dataPath,
  retentionMs: env.SOCKPIT_RETENTION_DAYS ? Number(env.SOCKPIT_RETENTION_DAYS) * 24 * 3600_000 : undefined,
  maxSessions: env.SOCKPIT_MAX_SESSIONS ? Number(env.SOCKPIT_MAX_SESSIONS) : undefined,
  regroupMs: env.SOCKPIT_REGROUP_HOURS ? Number(env.SOCKPIT_REGROUP_HOURS) * 3600_000 : undefined,
  token: env.SOCKPIT_TOKEN || undefined,
  blackBoxMs: env.SOCKPIT_BLACKBOX_MS ? Number(env.SOCKPIT_BLACKBOX_MS) : undefined,
  webRoot,
});
await collector.app.listen({ port, host });
console.log(`[sockpit] sessions recorded in ${dataPath}`);
console.log(`[sockpit] ${pageNote}`);
console.log(`[sockpit] ${mcpNote}`);
if (!local && !env.SOCKPIT_TOKEN) {
  console.warn(`[sockpit] warning: the collector listens on ${host} without SOCKPIT_TOKEN, any machine that reaches it can send it batches`);
}
console.log(`[sockpit] collector on http://${host === "0.0.0.0" ? "localhost" : host}:${port} — module: SOCKPIT_URL=http://127.0.0.1:${port}/ingest${env.SOCKPIT_TOKEN ? " (token required)" : ""}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void collector.close().then(() => process.exit(0));
  });
}
