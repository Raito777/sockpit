# Changelog

All notable changes to Sockpit are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/). Versions apply to both `@sockpit/agent` on npm and the `sockpit/sockpit` Docker image.

## [Unreleased]

## [0.1.2] - 2026-12-04

### Added

- Online demo of the web UI, published with each release on GitHub Pages: https://raito777.github.io/sockpit/. A simulated game runs in the browser, with recordings made by the real collector (a crash with the 30 seconds before it, a repeated error counted ×347, a recording frozen by hand). Nothing is sent anywhere.
- Selecting an error in a recording shows the last message the server received before it, its size against the usual size of that kind, and how long its sender had been connected: where to look first.
- Fake game (`?fake`): Live brings it back after replaying a recording.
- Fake game scenario with 200 players in 20 rooms and 4 teams across rooms; the online demo's live game starts with it, and its recordings play in several rooms.

### Changed

- Smaller message particles on the map, so players and rooms stay readable.

### Fixed

- The Markdown summary of a recording said "raison" instead of "reason".
- Map: players in a team spread over several rooms were drawn between their room and their team, outside any room. A group whose members all belong to another group too (a team) no longer hosts them: each player stays in their room, linked to the team.
- Map: clusters and players no longer jump while others come and go; each player keeps their place in their cluster.

## [0.1.1] - 2026-12-03

### Changed

- The `sockpit/sockpit` image now runs on Node 26 LTS (was Node 24). `@sockpit/agent` still supports Node 22 and later.

## [0.1.0] - 2026-12-03

First public release.

### Agent (`@sockpit/agent`)

- Zero-code setup with `node --import @sockpit/agent/register`, configured by `SOCKPIT_*` environment variables; `observe(io)` and `trigger(reason)` for those who prefer code.
- Works with `import` and `require`, every `new Server()` and every namespace; follows `io.adapter(...)` replacements.
- Zero runtime dependencies, types included. Node 22+, Socket.IO 4.
- Light standby mode when nobody is watching (counters only), full detail as soon as someone watches or records.
- Keeps the last 30 seconds of detail in memory and sends them when a recording is triggered: uncaught exceptions and unhandled rejections (without changing how the process exits), `trigger("reason")`, network anomalies.
- An error that keeps coming back is sent once, then counted.
- Cause → effect: each outgoing message is linked to the incoming message whose handler sent it.
- Tracks when a message is actually written to the network, and flags messages that were never sent.
- Never captures payloads; players and room names are anonymized by default.
- Measures its own CPU cost and backs off above 3 % of one core.

### Collector and web UI (`sockpit/sockpit` image)

- One Docker image (amd64 and arm64): collector, web UI, SQLite storage.
- Black box of the last 5 minutes, frozen or recorded on demand; sessions recorded automatically on errors, merged and grouped by error.
- Replay at ×0.25 to ×4 with a timeline driving the message console, the network map and the message detail.
- Network map: server in the center, rooms as clusters, players as dots, messages as particles; private and lobby-wide rooms recognized.
- Sessions can be kept, renamed, exported and deleted.
- MCP server on `/mcp` with read-only tools (`list_sessions`, `session_summary`, `query_events`, `trace`, `why_not_received`, `client_info`, `bandwidth`, `compare_sessions`), and optional, rate-limited recording tools (`SOCKPIT_MCP_WRITE=1`).
- Self-describing SQLite file (`sockpit_readme`, column descriptions, views) and one-click export of a session for any AI.
- Security: UI only on `localhost` without `SOCKPIT_PASSWORD`; password, `HttpOnly` cookie and rate-limited logins otherwise; cross-origin requests rejected; `SOCKPIT_TOKEN` for agents, `SOCKPIT_MCP_TOKEN` for MCP clients.

[Unreleased]: https://github.com/Raito777/sockpit/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/Raito777/sockpit/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Raito777/sockpit/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Raito777/sockpit/releases/tag/v0.1.0
