# 34. How the daemon keeps its log and answers from it

Status: accepted (2026-12-15)

Decisions about `packages/whystate/src/sessions.ts` and `fit.ts` that stood in code comments until ADR 31. ADR 5 covers store names, ADR 6 retention and ADR 30 the response cap.

## The log
- Changes, creations, destructions, navigations, events and reloads share one sequence of ids, so `at` and `since` take any of them.
- Each instance has a `base`: its state as of entry `baseEntry`, just before its oldest change still in the log. Dropping a change folds it into the base, so the state stays known from there on.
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
- Built in #242: an id with no entry in `at`, `from` or `to` means the newest entry before it, so `N-1` is the state before entry N. An instance's state is known from its `baseEntry` on, although that entry itself has been dropped, so `baseEntry` is the oldest id that works and the one the error names (`#storeAt`). A name whose earlier instances were dropped with all their entries gets the same error: the oldest instance left has a number above 1, and the log holds fewer entries than the newest id, so it did drop some. The second check keeps out a daemon started after the app, which never saw the earlier instances.
- Built in #242: the error for a path with no value says where the path stops. Where several states were read, as in `path_history`, `find_first` and `diff`, it is the one the path gets furthest in, a value other than `null` before a `null`, then the latest (`moreTelling`), since a misspelt key shows only where its parent has a value.
- Built in #245: that error lists the keys as a path writes them, `["ada@example.com"]`, so an agent that left out the quotes sees the form to use.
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
  - an entry at a base that has moved on is absent, since it was the dropped change;
  - instances with the same id follow one another, each replaced before the next was created;
  - a snapshot is never `null`, which queries would read as a snapshot and the replay as none;
  - a patch must apply even when the change carries a snapshot, since queries still read the patch.
