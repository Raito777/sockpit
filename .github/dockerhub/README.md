# Sockpit

**The flight recorder for your WebSocket and Socket.IO traffic.** Record what your real-time server did, replay it message by message, and let an AI explain what went wrong. An open-source, self-hosted alternative to [Socket.IO Admin UI](https://socket.io/docs/v4/admin-ui/) for recording and replay.

![Sockpit replaying an error: recordings, timeline, message console, network map and message detail](https://raw.githubusercontent.com/Raito777/sockpit/main/.github/assets/detail.webp)

This image contains the Sockpit **collector** and its **web UI**: it receives traffic from the [`@sockpit/agent`](https://www.npmjs.com/package/@sockpit/agent) package running in your Node.js server, keeps the last minutes in memory, records sessions in SQLite, and serves an MCP server for AI agents.

- **Record and replay** every message: who sent it, which room it went to, who received it, which incoming message caused it, and whether it was actually written to the network.
- **Crash capture**: the 30 seconds before an uncaught exception or unhandled rejection are saved automatically.
- **Built for AI debugging**: MCP tools (`why_not_received`, `trace`, `compare_sessions`…) and a self-describing SQLite file.
- **Never reads payloads.** Self-hosted, no account, no API key.

Source, docs and issues: **https://github.com/Raito777/sockpit** · Live demo, in your browser: **https://raito777.github.io/sockpit/**

## Quick start

```bash
docker run -d --name sockpit -p 127.0.0.1:4700:4700 -v sockpit-data:/data sockpit/sockpit
```

Open http://localhost:4700, then attach the agent to your Socket.IO server (Node 22+, Socket.IO 4), without code changes:

```bash
npm install @sockpit/agent
SOCKPIT_URL=http://127.0.0.1:4700/ingest NODE_OPTIONS="--import @sockpit/agent/register" npm start
```

## Ask an AI

```bash
docker run -d --name sockpit -p 127.0.0.1:4700:4700 -v sockpit-data:/data -e SOCKPIT_MCP_TOKEN=change-me sockpit/sockpit
claude mcp add --transport http sockpit http://127.0.0.1:4700/mcp --header "Authorization: Bearer change-me"
```

## Configuration

| Variable                                          | Purpose                                                                 | Default     |
| ------------------------------------------------- | ----------------------------------------------------------------------- | ----------- |
| `SOCKPIT_PASSWORD`                                | password for the web UI; without it, the UI only answers on `localhost` | none        |
| `SOCKPIT_TOKEN`                                   | token required from agents                                              | none        |
| `SOCKPIT_MCP_TOKEN`                               | token required on `/mcp`; the MCP server is off without it in Docker    | none        |
| `SOCKPIT_MCP_WRITE`                               | `1` to let AIs start recordings and triggers (rate limited)             | read-only   |
| `SOCKPIT_TRUST_PROXY`                             | `1` behind an HTTPS reverse proxy                                       | —           |
| `SOCKPIT_HOSTS`                                   | extra host names allowed without a password                             | —           |
| `SOCKPIT_MAX_SESSIONS` · `SOCKPIT_RETENTION_DAYS` | sessions kept                                                           | `10` · `30` |
| `SOCKPIT_REGROUP_HOURS`                           | an error already recorded that comes back is only counted               | `24`        |
| `SOCKPIT_BLACKBOX_MS`                             | how much live traffic is kept in memory                                 | 5 min       |

Data lives in `/data` (one SQLite file). The image runs as the non-root `node` user, listens on port `4700` and has a health check.

**On a server**: set `SOCKPIT_PASSWORD`, put the collector behind an HTTPS reverse proxy with `SOCKPIT_TRUST_PROXY=1`, and use the same `SOCKPIT_TOKEN` on the agent and the collector.

## Tags

`latest`, `<major>.<minor>` and `<version>` (for example `0.1.0`), for `linux/amd64` and `linux/arm64`, with SBOM and provenance attestations.

## License

[MIT](https://github.com/Raito777/sockpit/blob/main/LICENSE). The Sockpit name and logo are not covered by the MIT license.
