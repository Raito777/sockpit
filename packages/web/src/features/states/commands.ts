/**
 * Commands that start a game server with the Sockpit agent loaded (no change in the game's code).
 * The ingest address is the collector the page talks to.
 */

export function ingestUrl(): string {
  if (typeof location === "undefined") return "http://127.0.0.1:4700/ingest";
  const port = location.port || (location.protocol === "https:" ? "443" : "80");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  // Vite's dev server (5173) relays to the collector on 4700.
  const p = port === "5173" ? "4700" : port;
  return `${location.protocol}//${local ? "127.0.0.1" : location.hostname}:${p}/ingest`;
}

export const INSTALL = "npm i @sockpit/agent";

export function unixCommand(url = ingestUrl()): string {
  return `SOCKPIT_URL=${url} NODE_OPTIONS="--import @sockpit/agent/register" npm start`;
}

export function powershellCommand(url = ingestUrl()): string {
  return [`$env:SOCKPIT_URL = "${url}"`, `$env:NODE_OPTIONS = "--import @sockpit/agent/register"`, "npm start"].join("\n");
}

/** Address of the collector as shown to the user ("localhost:4700"). */
export const collectorAddress = () => (typeof location === "undefined" ? "localhost:4700" : location.host);
