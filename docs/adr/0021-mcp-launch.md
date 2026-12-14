# 21. How agents connect

Status: accepted (2026-12-12)

## Decision
- The agent's MCP config runs `npx <tool> mcp`. That process is the MCP server; it holds no data and forwards queries to the daemon.
- If no daemon is running, it starts one in the background.
  - Revised in #173: that daemon runs until it is stopped or the machine restarts, even when an MCP health check started it. `npx <tool> stop` asks it to exit, through the daemon's local HTTP API; it isn't an MCP tool, since those are read-only (ADR 4).
- `npx <tool>` on its own starts just the daemon and the sidecar.

## Why
The MCP process lives and dies with the agent session. The daemon has to outlive it, or closing the agent would wipe the history, and two agent sessions would conflict on the port.
