# 3. Standalone daemon with sessions

Status: accepted (2026-12-12)

## Decision
- A standalone local daemon (`npx <tool>`). Apps connect over WebSocket; the MCP server and sidecar read from it.
- The daemon handles several connected app instances as separate sessions, keyed by tab. MCP tools default to the most recently active session.
  - Revised in #164: they default to the live session whose tab was focused most recently, since a tab with a timer is always the most recently active, and several such tabs tie. The app reports when its window gains focus or its document becomes visible. The most recently active session is the fallback when no live session has had focus. When the default was picked from several live sessions, the tool's result says which session answered in a second text block, after the JSON.
- A dev-server plugin that starts the daemon inside `ng serve` may come later as a convenience.

## Why
Works with any build setup, makes the MCP server easy to launch, and keeps history across app reloads. Sessions are cheap now and painful to retrofit.
