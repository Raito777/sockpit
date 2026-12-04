# Contributing to Sockpit

Thanks for your interest! Bug reports, questions, ideas, docs and code are all welcome. For anything bigger than a small fix, please open an issue first so we can agree on the approach.

## Setup

Node 22 or later (26 recommended).

```bash
npm install         # npm workspaces: installs every package
npm test            # format, agent and collector (node:test), web UI (Vitest)
npm run typecheck
npm run build       # format, agent (packages/agent/dist), collector, web UI
npm start           # build, then collector + UI on http://localhost:4700
npm run dev         # UI with hot reload on http://localhost:5173 (uses the collector if it runs, a fake game otherwise; ?fake forces it)
npm run dev:demo -w @sockpit/web    # the online demo, http://localhost:5173/sockpit/ (build: npm run build:demo -w @sockpit/web)
npm run collector   # collector without building (tsx)
```

## Layout

```
packages/protocol/    event format v1, described with TypeBox: TypeScript types and JSON schema (the contract)
packages/agent/       @sockpit/agent: runs inside the observed server, zero runtime dependencies
packages/collector/   Fastify: ingests batches, black box, SQLite sessions, live WebSocket, MCP server, serves the UI
packages/web/         Vue 3 UI: SVG timeline, virtualized console, Canvas 2D map, message detail
bench/                benchmark: fake game server, bots, mini collector, fake page, CPU profile reader
scripts/              docker-smoke.sh: quick checks of a built image
```

## Ground rules

- **The agent must never break or slow down the observed server.** Everything touching the server is in a `try/catch`, buffers are bounded, losses are counted, a missing collector raises no error, and listening to process errors must not change how the process exits.
- **Never capture payloads.** Event name, source, destination, estimated size: nothing else.
- **Format v1 is frozen**: it only evolves through optional fields. The single source of truth is `packages/protocol/src/index.ts`.
- The agent imports only *types* from the format (`import type`), never runtime code.
- UI: no `v-html`; anything coming from the observed server is rendered as text.
- Everything is in English: code identifiers, comments, UI strings, commit messages and docs.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `feat(agent): …`, `fix(collector): …`, `docs: …`.

## Benchmark

Three terminals:

```bash
npm run bench:collector     # 1. mini collector on port 4700: checks the format, prints stats
npm run bench:server        # 2. fake game server with the agent, port 3000
npm run bench:bots          # 3. 1,000 bots, 100 rooms, 1 message/s each (BOTS=20 ROOMS=4 for a small run)
```

Or point the bots at the real collector (`npm run collector`) and open the UI. Useful variables: `TEAMS=3` (shared team rooms), `FAULT=kick,exclude,slow,error` (planted bugs to find in a recording), `MODE=detail`, `CAUSE=0`, `WIRE=0`, `BUDGET=0`, `MAX_CPU=1`. `npm run bench:server:register` runs the fake game with the zero-code `--import` hook instead of `observe()`.

On Linux, `bash bench/run.sh 45` builds, runs everything for 45 s and reads the CPU profile.

## Measuring the agent's cost

Comparing CPU with and without the agent is misleading when bots and collector share the machine. Read a CPU profile instead:

```bash
npm run bench:collector              # terminal 1
npm run bench:server:profile         # terminal 2; Ctrl+C after ~30 s
npm run bench:bots                   # terminal 3
npm run bench:profile                # reads the profile saved in prof/
```

Only compare measurements taken in the same session on the same machine.

## How the agent observes Socket.IO

| What | How |
| --- | --- |
| client → server | `socket.onAny` |
| cause → effect | `socket.dispatch()` wrapped in `AsyncLocalStorage.run(id)` |
| server → one client | `socket.onAnyOutgoing`, ignored during a broadcast |
| server → rooms | wrapper around `adapter.broadcast` / `broadcastWithAck`, follows `io.adapter(...)` replacements |
| room joins and leaves | adapter `join-room` / `leave-room` events |
| written to the network | engine.io `packetCreate`, `flush` and transport `drain`; `wire` after 50 ms, `unsent` on disconnect |
| crashes | `uncaughtExceptionMonitor` only (unhandled rejections arrive there too), so the process exits exactly as before |
| zero-code hook | `Module._load` spots socket.io's exports; `Server.prototype.of` reports each new server |

## Releasing

See [RELEASING.md](RELEASING.md).
