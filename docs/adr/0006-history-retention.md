# 6. History is kept in memory, with export/import

Status: accepted (2026-12-12)

## Decision
- The daemon keeps each session's event log in memory, capped (e.g. the last 10k changes).
  - Revised in #162: the cap keeps history per source, a store name, an event type, or the app for navigations and reloads. Over it, the daemon drops the oldest entry of the source with the most entries, so a store on a timer evicts only its own history. Ids can have gaps.
  - Revised in #233: within the store with the most entries, the daemon drops the oldest change of the cause chain with the most, no longer the store's oldest entry. In the second Helm pilot the store the user acted on also got telemetry on every tick, so the user's changes were gone within 5 minutes. A store's history can now have gaps inside it (ADR 34).
    - The store is still picked first, by all its entries. Picking the largest chain of any store would let a store whose chains all differ, such as with an id in a `causedBy` label, push out a quiet store's history. Within such a store the oldest entry goes first, as before, and so do a user's repeated changes.
    - Changes count as one chain when their compact cause, confidence included, is the same, as in `summarize_entries`. A store's creations and destructions count as one more. An event type stays one source, since what dispatched an event is mostly unknown.
    - Collapsing runs of identical chains was not taken: two timers on one store alternate, so there are no runs to collapse.
- A session can be exported to a file and imported again, e.g. to attach to a bug report or for an agent to analyse later.
  - Revised in #82: the `whystate mcp` process and the `whystate import` command read and write export files, never the daemon, so the daemon stays memory-only. An import becomes a read-only imported session.
- Saving history to disk is out of scope for now.
