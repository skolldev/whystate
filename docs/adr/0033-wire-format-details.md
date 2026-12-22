# 33. Wire format details: messages, values and patches

Status: accepted (2026-12-15)

Decisions about `@whystate/protocol` that stood in code comments until ADR 31. ADR 7 covers serialization and ADR 14 covers patches.

## Messages (`messages.ts`)
- `PROTOCOL_VERSION` is bumped on every breaking change to a message. The daemon refuses an app that speaks another version.
  - Built in #235: the app reads the daemon's protocol version out of the refusal's text (`daemonProtocolIn`), to say which side is older. Daemons since 0.1.1 send that text and nothing else, so changing it in `protocolMismatch` would silence the advice in older apps.
  - Built in #235: within one protocol version, the package versions are exchanged too. The app sends its own in `hello`, and the daemon answers with a `welcome` holding its own, the one message it sends to apps. Both are additions an older side ignores, so the protocol version stays. A side that sends no version is not compared.
  - Built in #234: `withoutPatchState` on an `unknown` cause is such an addition too. An older daemon or import ignores it and shows a bare `unknown`, so neither the protocol version nor the export format version changes.
  - Built in #252: `pageId` is required in `hello`, since every app that speaks protocol 5 sends one. The version stays, because no message changed. `href` stays optional in `navigation`, only because there is none to send when the page has no `location`, or when no absolute URL can be made (`absoluteUrl` in `record-navigations.ts`).
  - Built in #259: each link of a cause chain (`Call`) names its `kind`, `method`, `event` or `label`. In `sessions.ts` the check on arrival (`isCall`), a link's name in a chain (`linkName`) and its details (`callInFull`) switch on it, and so does `isMethodOrEvent` in the app's `cause-stack.ts`, so a new kind of link fails to compile until all four handle it. Before, a link was told apart by which fields it had, so every reader and check had to look for them in the same order. The daemon can't read links without a `kind`, so the protocol version and the export format version both went to 6. `get_entry` shows links without the `kind`, since their fields already tell an agent what they are.
- The daemon listens on loopback only.
- `resumed` marks a `store-created` sent again after a dropped connection. A daemon that still has the instance in that state ignores it. Otherwise the announcement replaces the instance, as when the daemon restarted or the app's buffer dropped changes.
- The line `true satisfies Exclude<…> extends never ? true : false` after a list such as `CONFIDENCE_LEVELS` or `ENTRY_KINDS` fails to compile when the list misses a member of its union.

## Values (`serialize.ts`)
- Serializing never throws. A value that can't be read becomes an `Unserializable` marker on its own, and the rest of the state is kept.
- Only a reference back to an enclosing value is `Circular`. A value reached twice by different routes is written twice.
- `-0` is written as `0`, as JSON does. Keeping it would log a change from `0` that shows as no change.
- Fields that are `undefined` are left out, as JSON leaves them.
- Paths follow the serialized shape, so a `Map`'s values are at `entries[*][1]`.
- Built in #243: the guides that spelled out every tag for agents are gone, since a tag names its type and an agent reads the rest from the value (ADR 30). `tagExamples` gives the three that tool texts show, made by the code that writes them. What a value doesn't say by itself:
  - a `Circular` marker's `path` is that of the enclosing value it refers back to, empty for the root;
  - an `Omitted` value in a list or diff item is fetched by `get_state` with its path and the entry's id as `at` (`N-1` for a `before`), since without `at` it gives the current value. An omitted payload or argument can't be fetched, because `get_state` reads state only;
  - a class instance has its class name in `$class`, and an `Error` its `name` and `message` too, which aren't enumerable;
  - a path takes an array index in brackets or after a dot, so `items.0.price` is `items[0].price` (`parseStatePath`).
- Built in #245: a path quotes a key that a bare one can't name, `users["ada@example.com"].name`, in every tool's `path` and in `exclude`.
  - `formatStatePath` quotes a key that is empty, is `*`, or contains a dot or a bracket, so a printed path can be passed back. Inside the quotes a backslash makes the next character literal, and only `"` and `\` need one. These are not JSON escapes: `\n` reads as `n`, and a newline stands for itself.
  - Agents write what JavaScript takes, so single quotes and spaces around a quoted key are read too, and an unquoted key in brackets runs to the next `]`, dots included: `users[ada@example.com]`.
  - `parseStatePath` never throws. A malformed path is read as the keys it seems to name, since the error for a path with no value then says where it stops, and since `serialize` would turn a throw into the loss of the whole state. In `exclude` nothing reports a path that matches nothing, malformed or misspelt.
  - In `exclude`, `["*"]` is the key `*`, while an unquoted `*` still matches any key.
- Objects are built with `Object.create(null)`, so an own `__proto__` key is kept like any other.

## Patches (`json-patch.ts`)
- Every key in a patch is an own property, `__proto__` included. `applyPatch` uses `Object.defineProperty`, because assigning `__proto__` would call the prototype's setter. `clone` goes through `JSON.parse`, which also makes own keys, and means a later patch never mutates an earlier message.
- A patch that names an array element that isn't there is refused, not applied at another index.
  - Revised in #225: a `remove` or `replace` of an object key that isn't there is refused too, as RFC 6902 says. `applyPatch` ignored such a `remove` and took such a `replace` for an `add`, so an import was accepted whose changes named paths that never changed. `diff` only removes and replaces keys the state it starts from has, so the app's patches apply as long as the daemon has received every change before them. A live change that doesn't apply is logged and dropped. An `add` of a key that is there still replaces its value.
- **Arrays:** removes come first, highest index first, then adds, lowest first. Each remove then names the index its element had before the change, and each add the index it has after.
- An array is replaced whole when the run of elements it keeps is shorter than what is removed or what is added. One replace is then about as small, and lists one path instead of one per element.
