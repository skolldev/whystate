# 6. History is kept in memory, with export/import

Status: accepted (2026-12-12)

## Decision
- The daemon keeps each session's event log in memory, capped (e.g. the last 10k changes).
  - Revised in #162: the cap keeps history per source, a store name, an event type, or the app for navigations and reloads. Over it, the daemon drops the oldest entry of the source with the most entries, so a store on a timer evicts only its own history. Ids can have gaps.
- A session can be exported to a file and imported again, e.g. to attach to a bug report or for an agent to analyse later.
  - Revised in #82: the `whystate mcp` process and the `whystate import` command read and write export files, never the daemon, so the daemon stays memory-only. An import becomes a read-only imported session.
- Saving history to disk is out of scope for now.
