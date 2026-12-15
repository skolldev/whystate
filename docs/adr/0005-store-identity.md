# 5. Store identity

Status: accepted (2026-12-12)

## Decision
- Every store passes a required name: `withWhyState('cart')`.
- Each instance gets an id (`cart#2`).
  - Revised in #161: ids are unique within a session, continuing across reloads of the tab: the app keeps its per-name counters in `sessionStorage` next to the session id, so after a reload the root `cart` store is `cart#2`. The daemon tells a reload from a reconnect by a page id in `hello`, records a `reload` entry and destroys the instances that died with the old page.
  - Revised in #232: a tool given a store's name rather than an instance id follows the store's instances in order, as one history, so "the settings" means what it means to the person debugging. `path_history` and `find_first` walk every instance's items and refuse a name two of whose instances were alive at once, listing the ids; `get_state` and `diff` take the instance alive at each point, or the last one if none was. `list_stores` lists live instances unless asked for destroyed ones too.
- For stores scoped to a component, the providing component's name is recorded too.
- Instance creation and destruction are recorded in the log.

## Why
Inferred names don't survive minification. Component-scoped stores can have many instances at once.
