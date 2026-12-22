# 34. How the daemon keeps its log and answers from it

Status: accepted (2026-12-15)

Decisions about `packages/whystate/src/sessions.ts` and `fit.ts` that stood in code comments until ADR 31. ADR 5 covers store names, ADR 6 retention and ADR 30 the response cap.

## The log
- Changes, creations, destructions, navigations, events and reloads share one sequence of ids, so `at` and `since` take any of them.
- Each instance has a `base`: its state as of entry `baseEntry`, just before its oldest change still in the log. Dropping a change folds it into the base, so the state stays known from there on.
  - Built in #233: a change dropped from after one still kept leaves a **gap** in its instance's `history`, which holds the state after it and merges with the gaps next to it (`leaveGap`). So there is at most one gap per kept change, and the state is known everywhere but inside a gap. The base moves only when the instance's oldest change is dropped, and then takes in the gap after it.
  - Built in #233: an instance's creation is dropped before its oldest change is (`nextToDrop`), though the rest of its entries no longer go oldest first. A creation left in front of a gap would add only the initial state, and the base would have to stay behind for it.
  - Built in #233: a gap holds a state rather than a patch, so that dropping the next change is one patch on it and not a replay. `reuseParts` makes that state reuse the parts that equal the previous gap's, or a large state would be held once per gap. An export holds the patch instead.
- A change that carries a snapshot sets the state to the snapshot, which also repairs it if a patch was lost on the way.
- A malformed patch or cause is refused when it arrives, so that it can't break a later query.
- An announcement of an instance the daemon already has in that state is ignored. Any other replaces the instance, and the log keeps the old one for `at` queries until its changes are dropped.

## The default session
- It is the live session focused most recently, since that is the tab the person is using. If none ever was, it is the one active most recently. An imported session is the default only when there is no live one.
- Focus and activity are timed by the daemon's clock. An app's clock can't pin its session as the default.
- When several live sessions could have answered, the result says which one did, so an agent can tell a wrong guess. A session whose tab has closed still counts, since it could reconnect, so the notice also says how many are connected.

## Queries
- A path with no value, below a missing key or a `null`, gives `absent`, never `null`.
- A path reads an array only by an index as patches write it (`1`, not `01` or `-0`), so the value read and the changes listed agree.
  - Built in #251: `isArrayIndex` in `@whystate/protocol` is the one rule, for applying a patch, reading a path and printing one. A path segment it refuses is printed as a key, `customer.007`. An object key it accepts, such as `7`, is printed as an index, `customer[7]`, since a path reads that key too. It also refuses digits past the largest safe integer, since a long numeric id would be printed as a rounded number that names nothing.
- `find_first` from a `since` the cap dropped starts at the newest entry before it. The value there is the same, because the dropped changes are older than the start.
  - Revised in #233: the start is the state as of `since` itself, which may be the last change of a gap. A `since` inside a gap, where the state is unknown, starts just before the gap, so the search covers more than asked and never less.
- Built in #233: `at`, `from` and `to` inside a gap are refused, naming the ids just before and at the end of it (`stateDropped`). The id before an entry still gives the state before it, since a gap's state is known from its last id on.
- Built in #233: a store's history starts at its base (`baseEntry`, `baseTime`), not at the oldest entry left. That entry can be a user's change that stays for a long time, and as the `log start` it would be shown without its cause.
- Built in #233: `path_history` lists a gap as an item of kind `dropped changes`, with the first id, the number dropped and the value after them. Without it, the next change would seem to have made the whole difference. It is listed even where the value is the same, since the path may have changed and changed back, but gaps in a row with one value are one item (`mergeDropped`).
- Built in #233: `find_first` tests the value after a gap, and answers `among dropped changes`, without a cause, when that is the first to meet the condition. `untestedDroppedChanges` counts the changes it could not test up to its answer, the ones in the answer's own gap included.
- Built in #233: an instance can be dropped whole while an older one of its store keeps a rare change. The numbers of the instances left show it (`instancesDroppedBefore`): a point between them is refused by name, `path_history` marks the next instance's first item, and `find_first` counts them in `untestedDroppedInstances`.
- Built in #242: an id with no entry in `at`, `from` or `to` means the newest entry before it, so `N-1` is the state before entry N. An instance's state is known from its `baseEntry` on, although that entry itself has been dropped, so `baseEntry` is the oldest id that works and the one the error names (`#storeAt`). A name whose earlier instances were dropped with all their entries gets the same error: the oldest instance left has a number above 1, and the log holds fewer entries than the newest id, so it did drop some. The second check keeps out a daemon started after the app, which never saw the earlier instances.
- Built in #242: the error for a path with no value says where the path stops. Where several states were read, as in `path_history`, `find_first` and `diff`, it is the one the path gets furthest in, a value other than `null` before a `null`, then the latest (`moreTelling`), since a misspelt key shows only where its parent has a value.
- Built in #245: that error quotes each key a path has to quote, `["ada@example.com"]`, so an agent that left out the quotes sees the form to use.
- A match on an instance's first item is `created` and has no cause: the new page started with that value.
- An event's guessed `cause` is shown as its `origin`, since nothing is known to have dispatched it.
- A `since` made only of digits is an entry id, never a year.
- `matches` runs in a fixed `vm` script with the pattern and values passed in as data. Only a timeout on a script stops a regular expression that backtracks without end.

## Fitting the response cap
- List items are rendered one at a time, so a large `limit` costs only what fits.
- `fitValue` never replaces the value asked for with a marker, only values inside it. Asking for a marker's path therefore always shows more than the marker did. If nothing inside is worth replacing, the value is cut and its start is shown.
- A cut string never ends on half of a surrogate pair.
- An error message leaves 500 bytes for what a front end adds around it.

## Exports and imports
- An export holds each instance's base and the entries still in the log, which is enough to rebuild the state at every entry. What can be worked out again, such as moved array elements, isn't exported. Neither is focus.
- Built in #234: `export_session` writes the file as compact JSON. In the Helm pilot a 10,000-entry export was 23.9 MB indented, while its entries alone were 16.3 MB as compact JSON. The seam 3 fixtures stay indented, since they are read and diffed in the repo.
- An import is checked in full before any of it is stored, so that every later query can be answered. The checks that aren't obvious from the types:
  - a log with instances holds the newest entry, because the cap never drops it and queries rely on that;
  - a change's id is above its instance's base entry, since earlier changes are already in the base;
  - a `created` entry is gone once the base has moved on, because the cap drops an instance's entries oldest first;
  - a gap follows a change of its instance and covers no change of it (built in #233). It may cover its destruction, since a change can still arrive after that;
  - an entry at a base that has moved on is absent, since it was the dropped change;
  - instances with the same id follow one another, each replaced before the next was created;
  - a snapshot is never `null`, which queries would read as a snapshot and the replay as none;
  - a patch must apply even when the change carries a snapshot, since queries still read the patch.
