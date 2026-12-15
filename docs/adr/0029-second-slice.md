# 29. Second slice

Status: accepted (2026-12-13)

## Goal
Answer one question: can an agent find when a value went wrong without paging through the log?

## In scope
- MCP tools `path_history`, `find_first` and `diff`.
  - Built in #92: `path_history` returns a `start` item, then one `change` item per change of the instance that touched the path. Where the path doesn't exist at an item, such as below a `null`, the item says `absent: true` instead of giving a value. `since` and `limit` page through the items, the start item included.
    - Revised in #240: the result is `{ total, items }`, `total` counting every item that matched rather than the page. The first item says where it starts in its `kind`: `created`, or `log start` when the cap dropped the creation; `from` is gone. Compact causes give an `ambiguous` cause's chains as `chains`.
  - `find_first` tests the value at the path after each change, from `since` or the oldest entry. Its conditions: `equals`, `is null`, `is NaN`, `matches` (strings only).
    - Built in #93: `find_first` walks `path_history`'s items, unpaged, and answers `found: "already true"` (with `from`: `created`, `oldest` or `since`), `found: "change"` or `found: "none"`. A condition is `{ type, ... }`; `equals` compares the tagged form ignoring object key order, and a path with no value meets no condition.
      - Revised in #240: the condition is `equals` or `matches` (ADR 11), echoed in every answer. `from: "oldest"` is `from: "log start"`, and `found: "none"` names where it searched from in `searchedFrom` rather than `start`.
  - `diff` covers one store instance, with an optional path.
    - Built in #94: `diff` returns `{ store, diff }`, its items shaped as `get_change`'s diff, computed from the states at the two points with the same `diff` the app records patches with, so a differing array is one `replace`. The store resolves as `get_state` resolves it at each point, and a name that picks a different instance at each one is refused. `at2` before `at1` is allowed: `before` is always at `at1`. A path with no value at one point gives one `add` or `remove`; with no value at either, an error.
      - Revised in #240: `at1` and `at2` are `from` and `to`, and `get_change` is `get_entry`.
- Session export and import: `export_session`, `import_session` and `whystate import <file>`. An import is a read-only imported session. A file in any other export format version is refused; there are no migrations during 0.x.
  - Revised in #240: both answer with `entryCount`, not `entries`, for the number of entries. The export format is unchanged: the renames of #240 are made where answers are built.
- Seam 3: a recorded session file in, MCP answers out. Its fixtures are checked-in exports, made by a checked-in generator script. Built in #90: the generator drives seam 1's stores under `ng test` (`pnpm fixtures`), and rewrites the session id, the times and the stacks so that rerunning it with no format change leaves no diff. The harness, `useSeamThree()`, and the fixtures live in `packages/whystate/test/`, run by Vitest without Angular.

## Order
1. Publishing to npm (#81) goes first, so that the pilot can start.
2. This slice (#82) is built while the pilot runs.
3. Slice 3, "live", comes after: `get_computed` and stack traces mapped to source, both needing the live channel (ADR 8).

## Pilot
- The pilot is a customer project that uses SignalStore. It installs the published packages on a local branch that is never pushed to the customer's main branch.
- A pilot journal in `docs/` records every `likely` and `ambiguous` cause checked by hand. It names no customer and holds none of their code.
- If more than 1 in 10 `likely` causes turn out wrong, ADR 16 is revisited before slice 3.

## Why
- The query tools stay MCP-first (ADR 1), and none of them depends on how accurate async causes are, so they don't have to wait for the pilot.
- Export brings the recorded logs that ADR 20's contract tests need, which makes the query tools' edge cases cheap to test.
- The live channel is new infrastructure with risks of its own, so it gets its own slice.
