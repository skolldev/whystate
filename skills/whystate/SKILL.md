---
name: whystate
description: Find out why an NgRx SignalStore value changed, from whystate's recorded history of every state change and its cause. Use when asked why a store's state is wrong, when a value changed, or what made it change, in an Angular app that uses ngx-whystate.
---

# whystate

whystate records every state change of an Angular app's NgRx SignalStores in dev mode, with its cause: the store method calls, NgRx events and `causedBy` labels that led to it, their arguments, and the call stack. Ask it before reading code to guess at what changed a value.

## Reach the tools

- **With the whystate MCP tools** (`list_entries`, `find_first` and so on), use them.
- **Without them**, run the same tools from the shell. `npx whystate query --help` explains sessions, store names and causes, then lists the tools; `npx whystate query <tool> --help` prints one tool's description and inputs. Read both before the first call.

  ```sh
  npx whystate query summarize_entries
  npx whystate query find_first --store cart --path total --equals '{"$type":"Number","value":"NaN"}'
  ```

  Inputs are flags named as the inputs are. Repeat a flag for a list (`--kind change --kind event`), and pass `--equals` as JSON (`--equals null`, `--equals '"Rome"'`). The result is JSON on stdout; errors, a version mismatch, and which session answered when there was a choice, go to stderr.

## Check it is set up

- The app calls `provideWhyState()` and its stores have `withWhyState('name')`, and it runs in dev mode. Production builds record nothing.
- A daemon is running: `npx whystate`, or one the MCP server started. `whystate query` doesn't start one. If no store or session shows up, the app was opened before the daemon ran: reload it.

## Work from the summary down

1. `summarize_entries` for where the changes came from.
2. `find_first` for when a value first went wrong, or `path_history` for every value it had.
3. `get_entry` on that entry for its cause in full.
4. `get_state` with `at`, or `diff`, for the whole state around it.

Each tool's description says when to use it and how to call it; what came back is read from the result. Take entry ids from results, never guess them. An `unknown` cause means the change happened outside any store method whystate could see, such as in a store's own `onInit` hook, an effect or a timer; the README's "When the cause is unknown" section (https://github.com/skolldev/whystate#when-the-cause-is-unknown) lists the usual reasons and how to name such work with `causedBy`.
