# Security policy

## Supported versions

Sockpit is young: only the latest release receives security fixes.

| Version | Supported |
| ------- | --------- |
| 0.1.x   | ✓         |
| < 0.1   | —         |

## Reporting a vulnerability

**Please do not open a public issue.** Report it privately through GitHub instead:
[**Report a vulnerability**](https://github.com/Raito777/sockpit/security/advisories/new) (Security tab → *Report a vulnerability*).

Please include what you can of:

- the affected part (`@sockpit/agent`, the collector or web UI in the `sockpit/sockpit` image, the MCP server) and its version;
- how Sockpit is exposed (local only, password, reverse proxy, `SOCKPIT_TOKEN`, `SOCKPIT_MCP_TOKEN`, `SOCKPIT_MCP_WRITE`);
- steps to reproduce, and what an attacker gains.

What to expect: an acknowledgement within 7 days, an assessment within 14 days, and a fix released as soon as possible for confirmed issues. You will be credited in the advisory unless you prefer otherwise. Sockpit is maintained by one person on their free time; thanks for your patience.

## Scope

Especially welcome:

- reaching the web UI, its API (`/api`, `/live`) or `/mcp` without the password or token, from another host, through DNS rebinding or from another origin;
- an MCP client doing more than the documented read-only tools (or more than the documented limits with `SOCKPIT_MCP_WRITE=1`), or running arbitrary SQL;
- the agent changing the behavior of the observed server (crash, exit code, swallowed errors) or capturing message payloads;
- script injection in the web UI from event, room or player names sent by an observed server.

Out of scope: a collector deliberately exposed without `SOCKPIT_PASSWORD` behind a hostname added to `SOCKPIT_HOSTS`, `/ingest` exposed without `SOCKPIT_TOKEN` (the collector warns about it), and denial of service by an agent that holds a valid token.
