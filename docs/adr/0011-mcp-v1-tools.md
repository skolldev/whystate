# 11. MCP v1 tool list

Status: accepted (2026-12-12)

## Tools
- `list_sessions`
- `list_stores` (with instances)
- `get_state(store, path?, at?)`
- `list_changes(store?, method?, path?, since?, limit)`
- `get_change(id)`: diff, cause, stack trace
- `diff(at1, at2)`
- `path_history(store, path)`
- `find_first(store, path, condition)`
- `get_computed(store)` (live)
- `export_session`
- Revised in #82: `import_session` is added, so an agent can load an export someone attached to a bug report.

## Decision
`find_first` takes only a fixed set of conditions: `equals`, `is null`, `is NaN`, `changed`, `matches`. No arbitrary JavaScript runs in the daemon.
- Revised in #82: `changed` is dropped. `list_changes` with `path` and `limit: 1` already answers it.
