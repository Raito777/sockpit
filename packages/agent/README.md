# @sockpit/agent

**The flight recorder for your WebSocket and Socket.IO traffic.**

The agent of [Sockpit](https://github.com/Raito777/sockpit): attach it to a Socket.IO 4 server **without changing its code**, and the Sockpit collector records every message so you can replay it, find out why a client didn't receive something, and let an AI analyze what happened. When your server crashes, the 30 seconds before the crash are already saved.

An open-source, self-hosted alternative to [Socket.IO Admin UI](https://socket.io/docs/v4/admin-ui/) for recording and replay.

![Sockpit: timeline, message console, network map and message detail](https://raw.githubusercontent.com/Raito777/sockpit/main/.github/assets/detail.webp)

- **Zero dependencies**, types included.
- **Never reads payloads**: only event names, sources, destinations and estimated sizes. Players and room names are anonymized by default.
- **Safe in production**: measures its own CPU cost and backs off above 3 % of a core.

Requires Node 22+ and Socket.IO 4.

## Quick start

Start the collector (web UI on http://localhost:4700):

```bash
docker run -d --name sockpit -p 127.0.0.1:4700:4700 -v sockpit-data:/data sockpit/sockpit
```

Attach the agent, no code changes:

```bash
npm install @sockpit/agent
SOCKPIT_URL=http://127.0.0.1:4700/ingest NODE_OPTIONS="--import @sockpit/agent/register" npm start
```

The agent hooks every `new Server()`, whether your server uses `import` or `require`. Without `SOCKPIT_URL` it does nothing.

## Or in code

```ts
import { Server } from "socket.io";
import { observe, trigger } from "@sockpit/agent";

const io = new Server(3000);
observe(io, {
  collectorUrl: "http://127.0.0.1:4700/ingest",
  label: (socket) => socket.data?.name, // optional readable player name
});

// Something looks wrong? Save the last 30 seconds and the next 30.
trigger("score mismatch in room 42");
```

Uncaught exceptions and unhandled rejections trigger a recording too, without changing how the process exits (at most 2 s later, to send the buffer).

## Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `SOCKPIT_URL` | collector address; unset = disabled | — |
| `SOCKPIT_TOKEN` | token sent to the collector (`Authorization: Bearer …`) | none |
| `SOCKPIT_LABEL` | path to a readable player name on the socket, e.g. `data.name` | anonymous |
| `SOCKPIT_GROUP_NAMES` | `clear` to send room names instead of hashes | anonymized |
| `SOCKPIT_NAMESPACES` | `*` or a comma-separated list | `*` |
| `SOCKPIT_MODE` | `detail` to send every event without waiting for a viewer | idle |
| `SOCKPIT_MAX_CPU` | CPU ceiling in % of one core; `off` to disable | `3` |
| `SOCKPIT_ID` | id of this server | `host:pid` |
| `SOCKPIT_QUIET` | `1` to skip the startup message | — |

## Overhead

Idle (nobody watching): one batch of counters per second, plus the last 30 seconds of detail kept in memory (a few MB). Watching or recording: every event, batched every 100 ms. Measured with 1,000 clients, 100 rooms and 1 message/s each: 2 to 4 % of one core depending on the machine, about 2 % once the ceiling kicks in (it first stops tracking network writes, then cause → effect links).

## License

MIT
