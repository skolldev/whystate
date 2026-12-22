# 35. How the CLI's processes start, stop and answer

Status: accepted (2026-12-15)

Decisions about `packages/whystate/src` that stood in code comments until ADR 31. ADR 21 covers how agents connect.

## Exiting and stopping
- A command that has called the daemon fails by setting `process.exitCode = 1`, never with `process.exit(1)`. `fetch`'s connection may still be closing, and exiting under it aborts Node on Windows (0xC0000409). Node exits by itself once the close is done.
- `POST /stop` calls `server.close()` before it answers, so the port is free once the answer arrives. The request that asked is among the ones `close()` waits for.
- `server.close()` closes only the connections idle at that moment. While closing, idle connections are closed again after each response, so a keep-alive connection such as an MCP process's can't keep the daemon alive.
- `whystate stop` stops a daemon of any protocol version, so one that no longer matches the MCP server can be replaced. A daemon that goes away between the health check and the stop counts as not running.

## Starting
- `whystate mcp` starts the daemon at once, not on the first tool call, so that apps can connect to it.
- The daemon is spawned with this process's `argv[1]` and `execArgv`, which carries flags such as `--conditions=source`.

## The daemon's HTTP API
- `GET /health` tells a whystate daemon apart from anything else on the port.
  - Built in #235: it also gives the daemon's package version, and each query names the front end asking and its version. The daemon compares those and the app's (`versionNotice` in `version.ts`) and says in the answer, or in the error, when they differ, with steps only for the older ones, since stopping the daemon loses its log. An app that is no longer connected isn't compared. It says so in every answer, not once, since it holds no state per front end. A daemon whose `/health` has no version is too old to compare, so the front end adds the notice itself; a query that names no front end comes from an older one.
- `POST` requests must have the content type `application/json`. A browser then sends a CORS preflight, which the daemon never answers, so a web page can't query or stop it.
- Built in #242: a query that fails for any reason but a refusal (`QueryError`) answers HTTP 500 with an error that says the fault is whystate's and names the tool (`internalError` in `daemon.ts`), so that an agent doesn't take it for a wrong input.

## Tools and their inputs
- The MCP server answers `tools/list` and checks inputs itself instead of through the SDK's `McpServer`. Agents then read the registry's own schemas, and `whystate mcp` and `whystate query` read inputs the same way.
- The schemas leave out `$schema` and the safe-integer bounds zod puts on every integer. Neither tells an agent anything.
- `null` or an empty list for an optional input counts as omitted, since some clients send one for every input they don't use. `find_first`'s `equals` keeps its `null`, which is a value to look for. An input the tool doesn't have is refused, so that a renamed one isn't silently ignored.
- A result is one block of compact JSON, always first. A notice from the daemon is a second block.
- In `whystate query`, a value that should be an integer and isn't stays a string, so that the schema names the mistake. Zod's messages name inputs by key, and the command rewrites them to the flags the person typed.
