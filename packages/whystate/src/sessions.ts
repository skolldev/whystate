import { runInNewContext } from 'node:vm';
import {
  applyPatch,
  CONFIDENCE_LEVELS,
  diff,
  formatStatePath,
  parsePointer,
  parseStatePath,
  storeNameOf,
  type AppMessage,
  type Cause,
  type CauseLabel,
  type ChangeMessage,
  type JsonPatch,
  type JsonPatchOperation,
  type JsonValue,
  type Call,
  type EventDispatch,
  type HelloMessage,
  type MethodCall,
  type GuessedCause,
} from '@whystate/protocol';
import { fitList, fitValue, omittable, type Omittable } from './fit.ts';
import { WHYSTATE_VERSION } from './version.ts';

/** A query an agent made that can't be answered, e.g. an unknown session. Shown to the agent as is. */
export class QueryError extends Error {}

interface Session {
  id: string;
  url: string | undefined;
  firstSeenAt: number;
  lastActiveAt: number;
  /** When the daemon last heard that the app's tab got focus; undefined if it never did. Not exported. */
  lastFocusedAt: number | undefined;
  /** Open sockets bound to this session. A reloading tab briefly has two. */
  sockets: number;
  /** The page load the last `hello` came from, if the app sent one: another one means the tab reloaded. */
  pageId: string | undefined;
  /** The current instance for each store id. An instance with the same id replaces it. */
  stores: Map<string, StoreInstance>;
  /** Every instance the log may still need, including ones another instance with the same id replaced. */
  instances: StoreInstance[];
  /**
   * The event log, by id, oldest first. Over the cap, each source loses its
   * oldest entries first, so ids can have gaps.
   */
  log: Map<number, LogEntry>;
  /** The entries of each source (see {@link sourceOf}), oldest first; a source with none has no key. */
  sources: Map<string, LogEntry[]>;
  /** The id of the newest entry ever recorded; 0 before the first. */
  lastEntryId: number;
  /** Set for an imported session, which is read-only: no app connects to it. */
  imported: { exportedAt: number; order: number } | undefined;
}

interface StoreInstance {
  id: string;
  name: string;
  instance: number;
  /** The component that provides the store, for stores scoped to a component. */
  component: string | undefined;
  createdAt: number;
  destroyedAt: number | undefined;
  /** The id of the log entry that records its destruction. */
  destroyedEntry: number | undefined;
  state: JsonValue;
  /** The id of the log entry that records its creation: it exists from there on. */
  createdEntry: number;
  /** The newest entry id when an instance with the same id replaced it; undefined while it is current. */
  replacedAfter: number | undefined;
  /** Its state as of entry `baseEntry`, just before its oldest change still in the log. Advances as the cap drops changes. */
  base: JsonValue;
  /** The entry `base` is the state after: its creation, or its newest change the cap dropped. Its state is known from there on. */
  baseEntry: number;
  /** How many of its entries the log still holds. */
  kept: number;
}

/**
 * One entry of the event log. Changes, the creation and destruction of store
 * instances, navigations, NgRx events and reloads share one sequence of ids, so `at`
 * and `since` take any of them.
 */
type LogEntry = Change | Lifecycle | Navigation | EventEntry | Reload;

/** One recorded change: a `patchState` on a store instance. */
interface Change {
  kind: 'change';
  id: number;
  store: StoreInstance;
  time: number;
  patch: JsonPatch;
  /** The full state after the change, on the app's periodic snapshots. */
  state: JsonValue | undefined;
  stack: string;
  /** The app's route when the change happened. */
  route: string | undefined;
  cause: Cause;
  /** The array elements its patch moved to another index (see {@link movedElements}). Not exported: an import works it out again. */
  moved: MovedElements[];
}

/** An array's elements from `from` on, which a change moved to other indices by adding or removing an element before them. */
interface MovedElements {
  array: string[];
  from: number;
}

/** A store instance was created or destroyed. */
interface Lifecycle {
  kind: 'created' | 'destroyed';
  id: number;
  store: StoreInstance;
  time: number;
}

/** The app's router moved to `route`, a URL after redirects. */
interface Navigation {
  kind: 'navigation';
  id: number;
  time: number;
  route: string;
}

/**
 * The tab reloaded: a new page load of the session said hello. Its `destroyed`
 * entries for the instances that died with the old page follow it.
 */
interface Reload {
  kind: 'reload';
  id: number;
  time: number;
  /** The page the reloaded app runs on, if known. */
  url: string | undefined;
}

/** An NgRx event was dispatched. */
interface EventEntry {
  kind: 'event';
  id: number;
  time: number;
  /** The event's type, such as `[Cart] itemAdded`. */
  event: string;
  payload: JsonValue | undefined;
  /** Its guessed origin, for an event dispatched outside any method while async methods were in flight (ADR 16). */
  cause: GuessedCause | undefined;
}

/** How many entries a session's log keeps by default (ADR 6). */
export const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * Everything the daemon knows, per session (browser tab): its store instances,
 * their current state and their event log, kept in memory across
 * app reloads, plus the queries the MCP tools answer from it.
 */
export class Sessions {
  readonly #sessions = new Map<string, Session>();
  readonly #maxEntries: number;
  /** How many sessions have been imported, to order them. */
  #imports = 0;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.#maxEntries = maxEntries;
  }

  /** Whether `sessionId` names an imported session, which no app may connect to. */
  isImported(sessionId: string): boolean {
    return this.#sessions.get(sessionId)?.imported !== undefined;
  }

  /**
   * An app socket said hello. Reconnecting with a known id continues that
   * session. A hello from another page load of it means the tab reloaded:
   * that is recorded, and its live instances, which died with the old page,
   * are destroyed. A hello without a page id, from an older app, never is.
   */
  connect(sessionId: string, hello: Pick<HelloMessage, 'url' | 'pageId' | 'time'>, now: number): void {
    const session = this.#sessions.get(sessionId) ?? this.#create(sessionId, now);
    const url = typeof hello.url === 'string' ? hello.url : undefined;
    const pageId = hello.pageId;
    session.sockets += 1;
    session.url = url ?? session.url;
    session.lastActiveAt = now;
    if (pageId === undefined) return;
    const reloaded = session.pageId !== undefined && session.pageId !== pageId;
    session.pageId = pageId;
    if (!reloaded) return;
    const time = timeOf(hello.time, now);
    this.#append(session, { kind: 'reload', id: session.lastEntryId + 1, time, url });
    for (const store of session.stores.values()) {
      if (store.destroyedAt === undefined) this.#destroy(session, store, time);
    }
  }

  disconnect(sessionId: string): void {
    const session = this.#sessions.get(sessionId);
    if (session) session.sockets -= 1;
  }

  record(sessionId: string, message: AppMessage, now: number): void {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session ${sessionId}`);
    session.lastActiveAt = now;
    switch (message.type) {
      case 'store-created': {
        const replaced = session.stores.get(message.storeId);
        // The app announces its live instances again after a reconnect. A daemon
        // that already has the instance in that state ignores it.
        if (
          message.resumed === true &&
          replaced !== undefined &&
          replaced.destroyedAt === undefined &&
          diff(replaced.state, message.state).length === 0
        ) {
          break;
        }
        // Otherwise the new instance replaces the old one, which the log keeps
        // for `at` queries until its changes are dropped. That happens when the
        // daemon restarted, when the app's buffer dropped changes while the
        // daemon was unreachable, and when an app too old to send a page id
        // reloaded and reused instance ids.
        if (replaced) replaced.replacedAfter = session.lastEntryId;
        const time = timeOf(message.time, now);
        const store: StoreInstance = {
          id: message.storeId,
          name: message.name,
          instance: message.instance,
          component: typeof message.component === 'string' ? message.component : undefined,
          createdAt: time,
          destroyedAt: undefined,
          destroyedEntry: undefined,
          state: message.state,
          createdEntry: session.lastEntryId + 1,
          replacedAfter: undefined,
          base: message.state,
          baseEntry: session.lastEntryId + 1,
          kept: 0,
        };
        session.stores.set(message.storeId, store);
        session.instances.push(store);
        this.#append(session, { kind: 'created', id: store.createdEntry, store, time });
        break;
      }
      case 'store-destroyed': {
        const store = session.stores.get(message.storeId);
        if (!store) throw new Error(`Destruction of unknown store ${message.storeId}`);
        if (store.destroyedAt !== undefined) break;
        this.#destroy(session, store, timeOf(message.time, now));
        break;
      }
      case 'change':
        this.#recordChange(session, message, now);
        break;
      case 'navigation':
        if (typeof message.url !== 'string') throw new Error('A navigation must carry a URL');
        if (message.href !== undefined && (typeof message.href !== 'string' || !URL.canParse(message.href))) {
          throw new Error('A navigation\'s href must be an absolute URL');
        }
        session.url = message.href ?? session.url;
        this.#append(session, { kind: 'navigation', id: session.lastEntryId + 1, time: timeOf(message.time, now), route: message.url });
        break;
      case 'focus':
        // The daemon's clock, like lastActiveAt's: an app's clock can't pin its session as the default.
        session.lastFocusedAt = now;
        break;
      case 'event':
        if (typeof message.event !== 'string') throw new Error('An event must carry its type');
        if (!isOptional(message.cause, isGuessedCause)) throw new Error('An event\'s cause must be likely or ambiguous, if any');
        this.#append(session, {
          kind: 'event',
          id: session.lastEntryId + 1,
          time: timeOf(message.time, now),
          event: message.event,
          payload: message.payload,
          cause: message.cause,
        });
        break;
    }
  }

  #destroy(session: Session, store: StoreInstance, time: number): void {
    store.destroyedAt = time;
    store.destroyedEntry = session.lastEntryId + 1;
    this.#append(session, { kind: 'destroyed', id: store.destroyedEntry, store, time });
  }

  #recordChange(session: Session, message: ChangeMessage, now: number): void {
    const store = session.stores.get(message.storeId);
    if (!store) throw new Error(`Change for unknown store ${message.storeId}`);
    if (!isPatch(message.patch)) throw new Error('A change must carry a JSON patch');
    if (!isCause(message.cause)) throw new Error('A change must carry a cause');
    const moved = movedElements(message.patch, store.state);
    // A snapshot also repairs the state if a patch was lost on the way.
    store.state = message.state ?? applyPatch(store.state, message.patch);
    this.#append(session, {
      kind: 'change',
      id: session.lastEntryId + 1,
      store,
      time: timeOf(message.time, now),
      patch: message.patch,
      state: message.state,
      stack: typeof message.stack === 'string' ? message.stack : '',
      route: typeof message.route === 'string' ? message.route : undefined,
      cause: message.cause,
      moved,
    });
  }

  /**
   * Adds an entry to the log. Beyond the cap, drops the oldest entry of the
   * source with the most entries, so a noisy store or event type only evicts
   * its own history (ADR 6). Costs one pass over the sources, not the log.
   */
  #append(session: Session, entry: LogEntry): void {
    session.lastEntryId = entry.id;
    keep(session, entry);
    while (session.log.size > this.#maxEntries) {
      let largest: LogEntry[] | undefined;
      for (const entries of session.sources.values()) {
        if (!largest || entries.length > largest.length || (entries.length === largest.length && entries[0]!.id < largest[0]!.id)) {
          largest = entries;
        }
      }
      drop(session, largest!);
    }
  }

  /** Live sessions, newest activity first, then imported ones, newest import first. Exactly one is the default, if any exists. */
  listSessions() {
    const chosen = this.#defaultLive() ?? this.#mostRecentlyImported();
    const all = [...this.#sessions.values()];
    const live = all.filter((session) => session.imported === undefined).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    const imported = all.filter((session) => session.imported !== undefined).sort((a, b) => b.imported!.order - a.imported!.order);
    return [...live, ...imported].map((session) => ({
      id: session.id,
      url: session.url ?? null,
      connected: session.sockets > 0,
      default: session === chosen,
      imported: session.imported !== undefined,
      ...(session.imported === undefined ? {} : { exportedAt: new Date(session.imported.exportedAt).toISOString() }),
      firstSeenAt: new Date(session.firstSeenAt).toISOString(),
      lastActiveAt: new Date(session.lastActiveAt).toISOString(),
      ...(session.imported === undefined
        ? { lastFocusedAt: session.lastFocusedAt === undefined ? null : new Date(session.lastFocusedAt).toISOString() }
        : {}),
    }));
  }

  /** The live store instances of a session, in creation order; with `includeDestroyed`, the destroyed ones too. */
  listStores(sessionId: string | undefined, includeDestroyed = false) {
    const stores = [...this.#session(sessionId).stores.values()];
    return stores.filter((store) => includeDestroyed || store.destroyedAt === undefined).map((store) => ({
      id: store.id,
      name: store.name,
      component: store.component ?? null,
      createdAt: new Date(store.createdAt).toISOString(),
      destroyedAt: store.destroyedAt === undefined ? null : new Date(store.destroyedAt).toISOString(),
    }));
  }

  /**
   * The state of a store instance, or the value at `path` in it: the current
   * state, or the state as of log entry `at` (after it). Within the response
   * cap: its largest values inside it are `Omitted` markers until it fits.
   */
  getState(sessionId: string | undefined, store: string, path: string | undefined, at: number | undefined): JsonValue {
    const session = this.#session(sessionId);
    if (at === undefined) {
      const target = this.#currentStore(session, store);
      return fitValue(valueAt(target.state, path, target.id));
    }
    const target = this.#storeAt(session, store, at);
    return fitValue(valueAt(stateAt(session, target, at), path, target.id));
  }

  /**
   * What changed in a store between entry `from` and entry `to` (after
   * each), or its current state if `to` is undefined: each changed path
   * with its value before (at `from`) and after (at `to`), as `getEntry`
   * gives a change's diff, limited to `path` and what is inside it. The
   * store resolves as in `getState` at each end; a name can resolve to a
   * different instance at each, such as across a reload, and the result
   * then names both.
   */
  diff(sessionId: string | undefined, store: string, from: number, to: number | undefined, path: string | undefined) {
    const session = this.#session(sessionId);
    const instance = this.#storeAt(session, store, from);
    const instanceAtTo = to === undefined ? this.#currentStore(session, store) : this.#storeAt(session, store, to);
    const segments = path === undefined ? [] : parseStatePath(path);
    const before = lookup(stateAt(session, instance, from), segments);
    const after = lookup(to === undefined ? instanceAtTo.state : stateAt(session, instanceAtTo, to), segments);
    const stores = instance === instanceAtTo ? { store: instance.id } : { fromStore: instance.id, toStore: instanceAtTo.id };
    if (before === undefined && after === undefined) {
      const label = instance === instanceAtTo ? instance.id : `${store} (${instance.id}, then ${instanceAtTo.id})`;
      throw new QueryError(`${label} has no value at ${path} at #${from}, nor ${to === undefined ? 'now' : `at #${to}`}.`);
    }
    const changes: DiffItem[] =
      before === undefined ? [{ op: 'add', path: formatPath(segments), after: omittable(after!) }]
      : after === undefined ? [{ op: 'remove', path: formatPath(segments), before: omittable(before) }]
      : diff(before, after).map((operation) => diffItem(operation, before, segments));
    return { ...stores, diff: changes };
  }

  /**
   * The entries in a session's log, oldest first, filtered: changes, the
   * creation and destruction of store instances, navigations, NgRx events and
   * reloads. With `since`, the first `limit` entries after it; without, the
   * newest `limit`; as many as fit in the response cap; and the `total` that
   * matched. A store filter leaves out navigations, events and reloads; a
   * path, cause or confidence filter keeps only changes.
   */
  listEntries(sessionId: string | undefined, filter: EntryFilter) {
    return page(
      matching(this.#session(sessionId), filter),
      filter,
      (entry) =>
        entry.kind === 'change' ?
          { ...summarize(entry), paths: entry.patch.map((operation) => formatPath(parsePointer(operation.path))) }
        : summarize(entry),
      (total, entries) => ({ total, entries }),
    );
  }

  /**
   * Counts over the entries `match` keeps, all of them, unpaged: their
   * number, the first and the last; how many of each kind; the changes by
   * confidence, overall and for each store name; and the `TOP_CHAINS` most
   * frequent causes of changes. Counts of zero are left out. One pass over
   * the log, whose cap bounds what it holds.
   */
  summarizeEntries(sessionId: string | undefined, match: EntryMatch) {
    const entries = after(matching(this.#session(sessionId), match), match.since);
    const kinds = new Map<EntryKind, number>();
    const confidence = new Map<Confidence, number>();
    // Keyed by store name and chain, which the app supplies, so Maps (see CODING_STANDARDS.md).
    const stores = new Map<string, { changes: number; confidence: Map<Confidence, number> }>();
    const chains = new Map<string, { cause: ReturnType<typeof causeSummary>; count: number }>();
    for (const entry of entries) {
      increment(kinds, entry.kind);
      if (entry.kind !== 'change') continue;
      const level = entry.cause.confidence;
      increment(confidence, level);
      let store = stores.get(entry.store.name);
      if (!store) stores.set(entry.store.name, (store = { changes: 0, confidence: new Map() }));
      store.changes += 1;
      increment(store.confidence, level);
      if (level === 'unknown') continue;
      const cause = causeSummary(entry.cause);
      const key = JSON.stringify(cause);
      const chain = chains.get(key);
      if (chain) chain.count += 1;
      else chains.set(key, { cause, count: 1 });
    }
    const first = entries[0];
    const last = entries.at(-1);
    return {
      total: entries.length,
      first: first === undefined ? null : { id: first.id, time: iso(first.time) },
      last: last === undefined ? null : { id: last.id, time: iso(last.time) },
      kinds: counts(ENTRY_KINDS, kinds),
      confidence: counts(CONFIDENCE_LEVELS, confidence),
      stores: [...stores]
        .sort(([a, x], [b, y]) => y.changes - x.changes || (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, { changes, confidence }]) => ({ name, changes, confidence: counts(CONFIDENCE_LEVELS, confidence) })),
      // A stable sort: chains with the same count stay oldest first.
      chains: [...chains.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, TOP_CHAINS)
        .map(({ cause, count }) => ({ ...cause, count })),
    };
  }

  /**
   * How the value at `path` in a store evolved: for each instance followed
   * (see {@link #followed}), its value when the instance was created, or at
   * the oldest entry its state is known at if its creation was dropped,
   * then its value after each change that touched the path (as
   * `list_entries`' path filter means it), with the change's cause.
   * `since` and `limit` page through the items as `listEntries` pages
   * through entries. A value over the item value cap is the first thing
   * left out when they don't fit.
   */
  pathHistory(sessionId: string | undefined, store: string, path: string, paging: Paging) {
    const session = this.#session(sessionId);
    return page<HistoryItem>(
      history(session, this.#followed(session, store), path),
      paging,
      (item) => withIsoTime('value' in item ? { ...item, value: omittable(item.value) } : item),
      (total, items) => ({ total, items }),
    );
  }

  /**
   * The first point at which the value at `path` meets `condition`, walking
   * `pathHistory`'s items from `since` (an entry id, or the newest entry
   * before an ISO time) or from its first item. A value that already meets
   * it there is `already true`; one that a later instance was created with
   * is `created`, with no cause; finding nothing is an answer, not an error.
   */
  findFirst(sessionId: string | undefined, store: string, path: string, condition: Condition, since: number | string | undefined) {
    const session = this.#session(sessionId);
    const items = history(session, this.#followed(session, store), path);
    // An id the cap dropped starts at the newest entry before it, which has the same value: the store's dropped changes are older than its start.
    const startId = since === undefined ? 0 : newestUpTo(session, this.#searchStart(session, since));

    // The first item is always a start item: an instance's creation, or the oldest entry its state is known at.
    const { kind, ...first } = items[0] as StartItem;
    let start: SearchStart = { ...first, from: kind };
    if (startId > start.id) {
      // The value at `since` is the value at the last item before it, since nothing else changed the value at the path.
      const before = items.findLast((item) => item.id <= startId)!;
      const time = session.log.get(startId)!.time;
      start = { id: startId, from: 'since', time, ...valueOrAbsent(valueOf(before)) };
    }
    const tested = items.filter((item) => item.id > start.id);

    const index = firstMeeting(condition, [start, ...tested].map(valueOf));
    // The condition as it was understood, echoed in every answer.
    const asked = 'matches' in condition ? { matches: condition.matches } : { equals: omittable(condition.equals) };
    if (index === 0) {
      return { found: 'already true' as const, ...asked, id: start.id, from: start.from, time: iso(start.time), value: omittable(valueOf(start)!) };
    }
    if (index === -1) {
      return { found: 'none' as const, ...asked, searchedFrom: start.id, changesTested: tested.filter((item) => item.kind === 'change').length };
    }
    const match = tested[index - 1]!;
    const found = { id: match.id, time: iso(match.time), value: omittable(valueOf(match)!) };
    // Nothing changed a value an instance was created with: the new page started that way.
    if (match.kind !== 'change') return { found: 'created' as const, ...asked, ...found };
    return { found: 'change' as const, ...asked, ...found, cause: match.cause };
  }

  /**
   * One log entry in full. For a change: what it changed (with the values
   * before and after), its cause, its route and its stack trace, left out
   * when the app captured no frame of its own. For an NgRx event: its type
   * and payload, and its guessed origin if it has one.
   */
  getEntry(sessionId: string | undefined, id: number) {
    const session = this.#session(sessionId);
    const entry = this.#retained(session, id);
    if (entry.kind === 'event') {
      return {
        ...summarize(entry),
        ...(entry.payload === undefined ? {} : { payload: omittable(entry.payload) }),
        ...(entry.cause === undefined ? {} : { origin: causeInFull(entry.cause) }),
      };
    }
    if (entry.kind !== 'change') return summarize(entry);
    const before = stateAt(session, entry.store, id - 1);
    return {
      ...summarize(entry),
      cause: causeInFull(entry.cause),
      diff: entry.patch.map((operation) => diffItem(operation, before, [])),
      ...(entry.stack === '' ? {} : { stack: entry.stack }),
    };
  }

  /**
   * Log entry `id`. Throws unless it was recorded and is still in the log;
   * the error names the oldest entry still kept of `source`, a store's
   * source, if given and in the log, or else of the whole log.
   */
  #retained(session: Session, id: number, source?: { name: string; entries: LogEntry[] }): LogEntry {
    if (!Number.isInteger(id) || id < 1 || id > session.lastEntryId) throw noEntry(session, id);
    const entry = session.log.get(id);
    if (entry) return entry;
    const oldest =
      source ? `The oldest entry of ${source.name} still in the log is #${source.entries[0]!.id}.`
      : `The oldest entry still in the log is #${session.log.keys().next().value}.`;
    throw new QueryError(
      session.imported === undefined ?
        `#${id} has been dropped from the log, which drops the oldest entries of the store or event type with the most. ${oldest}`
      : `#${id} had been dropped from the log before it was exported. ${oldest}`,
    );
  }

  /**
   * The entry a search from `since` starts at: the entry `since` names, or
   * for an ISO time the newest entry before it, 0 if there is none.
   */
  #searchStart(session: Session, since: number | string): number {
    if (typeof since === 'string') {
      const time = parseTime(since);
      return [...session.log.values()].findLast((entry) => entry.time < time)?.id ?? 0;
    }
    if (since > session.lastEntryId) throw noEntry(session, since);
    return since;
  }

  /**
   * A store instance by id or by name as `get_state` with `at` resolves it,
   * among the instances that existed at entry `at`. Throws unless `at` is
   * still in the log and the instance's state is known there.
   */
  #storeAt(session: Session, ref: string, at: number): StoreInstance {
    const name = session.instances.find((instance) => instance.id === ref)?.name ?? ref;
    const entries = storeEntries(session, name);
    this.#retained(session, at, entries.length > 0 ? { name, entries } : undefined);
    const existing = session.instances.filter(
      (instance) => instance.createdEntry <= at && (instance.replacedAfter === undefined || at <= instance.replacedAfter),
    );
    const store = this.#store(session, ref, existing, {
      isAlive: (instance) => instance.destroyedEntry === undefined || at < instance.destroyedEntry,
      errorSuffix: ` at #${at}`,
    });
    if (at < store.baseEntry) {
      throw new QueryError(
        `${store.id}'s changes up to #${store.baseEntry} have been dropped from the log, so its state is known only from #${firstKnown(session, store).id}.`,
      );
    }
    return store;
  }

  /** A current store instance by id or by name, as `get_state` without `at` resolves it. */
  #currentStore(session: Session, ref: string): StoreInstance {
    return this.#store(session, ref, [...session.stores.values()], {
      isAlive: (instance) => instance.destroyedAt === undefined,
      errorSuffix: '',
    });
  }

  /**
   * The store instances `path_history` and `find_first` follow, oldest
   * first: for an instance id, that instance alone; for a name, all of the
   * store's instances still in the log, one after another across reloads,
   * when no two were alive at once. Otherwise the error lists them.
   */
  #followed(session: Session, ref: string): StoreInstance[] {
    const byId = session.stores.get(ref) ?? session.instances.find((instance) => instance.id === ref);
    if (byId) return [byId];
    const named = session.instances.filter((instance) => instance.name === ref).sort((a, b) => a.createdEntry - b.createdEntry);
    if (named.length === 0) throw noStore(session, ref, '');
    let ended = 0;
    for (const instance of named) {
      if (instance.createdEntry < ended) {
        throw new QueryError(
          `${ref} had instances alive at the same time: ${named.map((store) => store.id).join(', ')}. Pass one of these ids as store.`,
        );
      }
      ended = Math.max(ended, instance.destroyedEntry ?? instance.replacedAfter ?? Infinity);
    }
    return named;
  }

  /**
   * A store instance by id (`cart#2`) or by name (`cart`), among `candidates`.
   * A name picks the one live instance, or if none is alive the one created
   * last; if several are alive, the error lists them to choose from.
   * `errorSuffix` says when, in the error for an unknown store.
   */
  #store(
    session: Session,
    ref: string,
    candidates: StoreInstance[],
    { isAlive, errorSuffix }: { isAlive: (store: StoreInstance) => boolean; errorSuffix: string },
  ): StoreInstance {
    const byId = candidates.find((store) => store.id === ref);
    if (byId) return byId;
    const named = candidates.filter((store) => store.name === ref);
    if (named.length === 0) throw noStore(session, ref, errorSuffix);
    const alive = named.filter(isAlive);
    if (alive.length === 1) return alive[0]!;
    if (alive.length > 1) {
      throw new QueryError(
        `${ref} has ${alive.length} live instances${errorSuffix}: ${alive.map((store) => store.id).join(', ')}. Pass one of these ids as store.`,
      );
    }
    return named.reduce((last, store) => (store.createdEntry > last.createdEntry ? store : last));
  }

  /**
   * When a query named no session and several live sessions could have
   * answered it, says which one did, so that an agent can tell a wrong guess.
   */
  defaultNotice(sessionId: string | undefined): string | undefined {
    if (sessionId !== undefined) return undefined;
    const live = [...this.#sessions.values()].filter((session) => session.imported === undefined);
    if (live.length < 2) return undefined;
    const chosen = this.#defaultLive()!;
    // A live session whose tab has closed still counts, since it could reconnect; say so, or "2 live sessions" reads as two open tabs.
    const connected = live.filter((session) => session.sockets > 0).length;
    const of = connected === live.length ? `${live.length} live sessions` : `${live.length} live sessions, ${connected} of them connected`;
    const how =
      chosen.lastFocusedAt === undefined
        ? `the most recently active of ${of}, none of which has had focus`
        : `the most recently focused of ${of}`;
    const state = chosen.sockets > 0 ? '' : ', not connected';
    return `Answered from session ${chosen.id} (${chosen.url ?? 'URL unknown'}${state}), ${how}. Pass session to choose another; list_sessions lists them.`;
  }

  /** The session with the given id, or the default one (see {@link #defaultLive}). */
  #session(sessionId: string | undefined): Session {
    if (sessionId !== undefined) {
      const session = this.#sessions.get(sessionId);
      if (!session) throw new QueryError(`No session ${sessionId}. list_sessions shows the known ones.`);
      return session;
    }
    const latest = this.#defaultLive() ?? this.#mostRecentlyImported();
    if (!latest) {
      throw new QueryError(
        'No app has connected yet. Is the app running in dev mode, with provideWhyState() in its config? To analyse an export instead, load it with import_session.',
      );
    }
    return latest;
  }

  #create(id: string, now: number): Session {
    const session: Session = {
      id,
      url: undefined,
      firstSeenAt: now,
      lastActiveAt: now,
      lastFocusedAt: undefined,
      sockets: 0,
      pageId: undefined,
      stores: new Map(),
      instances: [],
      log: new Map(),
      sources: new Map(),
      lastEntryId: 0,
      imported: undefined,
    };
    this.#sessions.set(id, session);
    return session;
  }

  /**
   * The live session queries default to: the one focused most recently, the
   * tab the person is using; if none ever was, the one with the newest
   * activity. Imported sessions never are.
   */
  #defaultLive(): Session | undefined {
    let latest: Session | undefined;
    for (const session of this.#sessions.values()) {
      if (session.imported !== undefined) continue;
      if (!latest || compareRecency(session, latest) >= 0) latest = session;
    }
    return latest;
  }

  #mostRecentlyImported(): Session | undefined {
    let latest: Session | undefined;
    for (const session of this.#sessions.values()) {
      if (session.imported !== undefined && (!latest || session.imported.order > latest.imported!.order)) latest = session;
    }
    return latest;
  }

  /**
   * A copy of a session's log as it stands now, as an export: the entries
   * still in the log, with their snapshots, and each store instance's state
   * before its oldest change in the log, which is enough to rebuild the state
   * at every entry. The app keeps recording into the live session.
   */
  exportSession(sessionId: string | undefined, now: number): SessionExport {
    const session = this.#session(sessionId);
    const index = new Map(session.instances.map((store, position) => [store, position]));
    return {
      format: EXPORT_FORMAT,
      formatVersion: EXPORT_FORMAT_VERSION,
      whystateVersion: WHYSTATE_VERSION,
      exportedAt: new Date(now).toISOString(),
      session: {
        id: session.id,
        url: session.url,
        firstSeenAt: session.firstSeenAt,
        lastActiveAt: session.lastActiveAt,
        lastEntryId: session.lastEntryId,
      },
      instances: session.instances.map((store) => ({
        id: store.id,
        name: store.name,
        instance: store.instance,
        component: store.component,
        createdAt: store.createdAt,
        destroyedAt: store.destroyedAt,
        destroyedEntry: store.destroyedEntry,
        createdEntry: store.createdEntry,
        replacedAfter: store.replacedAfter,
        base: store.base,
        baseEntry: store.baseEntry,
      })),
      stores: [...session.stores.values()].map((store) => index.get(store)!),
      entries: [...session.log.values()].map((entry) => {
        if (entry.kind !== 'change') return 'store' in entry ? { ...entry, store: index.get(entry.store)! } : entry;
        const { id, time, patch, state, stack, route, cause } = entry;
        return { kind: 'change', id, store: index.get(entry.store)!, time, patch, state, stack, route, cause };
      }),
    };
  }

  /**
   * Loads an export as a new imported session with a new id, keeping its entry
   * ids. Refuses anything that isn't an export in this format version, before
   * storing any of it, so that every later query on it can be answered.
   */
  importSession(document: unknown): ImportedSession {
    const parsed = parseExport(document);
    const id = crypto.randomUUID();
    const session: Session = {
      id,
      url: parsed.session.url,
      firstSeenAt: parsed.session.firstSeenAt,
      lastActiveAt: parsed.session.lastActiveAt,
      lastFocusedAt: undefined,
      sockets: 0,
      pageId: undefined,
      stores: new Map(parsed.stores.map((store) => [store.id, store])),
      instances: parsed.instances,
      log: new Map(),
      sources: new Map(),
      lastEntryId: parsed.session.lastEntryId,
      imported: { exportedAt: parsed.exportedAt, order: (this.#imports += 1) },
    };
    for (const entry of parsed.log) keep(session, entry);
    this.#sessions.set(id, session);
    return { session: id, entryCount: session.log.size, exportedAt: new Date(parsed.exportedAt).toISOString() };
  }
}

/** What `list_entries` and `summarize_entries` keep of a log, before paging. */
export interface EntryMatch {
  /** A store instance id (`cart#2`) or a store name (`cart`, all its instances). */
  store?: string;
  /**
   * Changes with this link anywhere in their cause's chain: a call of this
   * method (`checkout`, any store's, or `cart.checkout`, only that store's),
   * an event of this type, or a `causedBy` label with this text.
   */
  cause?: string;
  /** Changes that touched this path, a parent of it or a child of it. */
  path?: string;
  /** Changes whose cause has one of these confidence levels. */
  confidence?: readonly Confidence[];
  /** Entries of one of these kinds. */
  kind?: readonly EntryKind[];
  /** Store instance ids or store names whose entries are left out; entries without a store are kept. */
  excludeStore?: readonly string[];
  /** Only entries after this entry id (0 for all), or at or after this ISO time. */
  since?: number | string;
}

export interface EntryFilter extends EntryMatch, Paging {}

type Confidence = Cause['confidence'];
type EntryKind = LogEntry['kind'];

/** Every kind of log entry. */
export const ENTRY_KINDS = ['change', 'created', 'destroyed', 'navigation', 'event', 'reload'] as const satisfies readonly EntryKind[];
// Fails to compile if a kind of `LogEntry` is missing from the list.
true satisfies Exclude<EntryKind, (typeof ENTRY_KINDS)[number]> extends never ? true : false;

/**
 * The entries of a session's log that `match` keeps, oldest first, before
 * `since` and `limit` page them. Linear in the log: each test is a lookup
 * in a set, apart from the cause and path filters, which walk one change.
 */
function matching(session: Session, match: EntryMatch): LogEntry[] {
  const path = match.path === undefined ? undefined : parseStatePath(match.path);
  const confidence = match.confidence === undefined ? undefined : new Set(match.confidence);
  const kind = match.kind === undefined ? undefined : new Set(match.kind);
  const excluded = new Set(match.excludeStore);
  return [...session.log.values()].filter(
    (entry) =>
      (match.store === undefined || ('store' in entry && (entry.store.id === match.store || entry.store.name === match.store))) &&
      !('store' in entry && (excluded.has(entry.store.id) || excluded.has(entry.store.name))) &&
      (kind === undefined || kind.has(entry.kind)) &&
      // Only changes have paths and causes; a path, cause or confidence filter leaves out every other kind.
      (confidence === undefined || (entry.kind === 'change' && confidence.has(entry.cause.confidence))) &&
      (match.cause === undefined || (entry.kind === 'change' && callsOf(entry.cause).some((call) => matchesLink(call, match.cause!)))) &&
      (path === undefined || (entry.kind === 'change' && touches(entry, path))),
  );
}

/** A page of a list ordered by entry id: as `list_entries` pages its entries. */
export interface Paging {
  /** Only items after this entry id, or at or after this ISO time. */
  since?: number | string;
  limit?: number;
}

/**
 * A page of `items` as `frame` lays it out: with `since`, the first `limit`
 * items after it; without, the newest `limit`; in both, only as many as fit
 * in the response cap, each item as `render` shows it. `total` counts every
 * item after `since`, not only the page.
 */
function page<Item extends { id: number; time: number }>(
  items: Item[],
  { since, limit = DEFAULT_LIST_LIMIT }: Paging,
  render: (item: Item) => unknown,
  frame: (total: number, items: JsonValue[]) => Record<string, unknown>,
): Record<string, unknown> {
  const matched = after(items, since);
  return fitList(matched, { newest: since === undefined, limit }, render, (fitted) => frame(matched.length, fitted));
}

/** The items after entry id `since` (all of them for 0), or at or after ISO time `since`; all of them without `since`. */
function after<Item extends { id: number; time: number }>(items: Item[], since: number | string | undefined): Item[] {
  if (since === undefined) return items;
  if (typeof since === 'number') return items.filter((item) => item.id > since);
  const time = parseTime(since);
  return items.filter((item) => item.time >= time);
}

/** How many chains `summarize_entries` gives, the most frequent first. */
const TOP_CHAINS = 20;

function increment<Key>(counts: Map<Key, number>, key: Key): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** The counts of `keys`, a fixed list, as an object in its order, leaving out counts of zero. */
function counts<Key extends string>(keys: readonly Key[], of: Map<Key, number>): Partial<Record<Key, number>> {
  return Object.fromEntries(keys.filter((key) => of.has(key)).map((key) => [key, of.get(key)!])) as Partial<Record<Key, number>>;
}

/**
 * Whether a change set, replaced or removed the value at `path`, a parent of
 * it or something inside it, or moved an array element to or from it.
 */
function touches(change: Change, path: string[]): boolean {
  return (
    change.patch.some((operation) => overlaps(parsePointer(operation.path), path)) ||
    change.moved.some(({ array, from }) => {
      const index = path[array.length];
      return (
        index !== undefined &&
        isArrayIndex(index) &&
        Number(index) >= from &&
        array.every((segment, at) => path[at] === segment)
      );
    })
  );
}

/**
 * For each operation of `patch` that adds or removes an element of an array,
 * rather than a key of an object, the elements it moves: those after it, whose
 * index goes up or down by one. `before` is the state the patch applies to.
 * Removes and adds name the array, which `diff` never adds in the same patch,
 * so it is looked up in `before`.
 */
function movedElements(patch: JsonPatch, before: JsonValue): MovedElements[] {
  const moved: MovedElements[] = [];
  for (const operation of patch) {
    // `diff` adds and removes array elements, but replaces only whole values, never an element on its own.
    const array = parsePointer(operation.path);
    const index = array.pop();
    if (index === undefined || !isArrayIndex(index) || !Array.isArray(lookup(before, array))) continue;
    moved.push({ array, from: Number(index) });
  }
  return moved;
}

/** How many entries or items a list gives when no `limit` is passed. */
export const DEFAULT_LIST_LIMIT = 50;

/** The value at a path at one point, or that the path has no value there (below a missing key or a `null`). */
type ValueOrAbsent = { value: JsonValue } | { absent: true };

/**
 * An item of `pathHistory` that starts an instance: the value when it was
 * created, or, if the cap dropped its creation, at the oldest entry the log still holds.
 */
type StartItem = { id: number; time: number; kind: 'created' | 'log start' } & ValueOrAbsent;
/** Where `findFirst` starts: `pathHistory`'s first item, or the entry `since` names. */
type SearchStart = { id: number; time: number; from: StartItem['kind'] | 'since' } & ValueOrAbsent;
/** An item of `pathHistory` after an instance's start: the value after a change that touched the path, with its cause. */
type ChangeItem = { id: number; time: number; kind: 'change'; cause: ReturnType<typeof causeSummary> } & ValueOrAbsent;
type HistoryItem = StartItem | ChangeItem;

/**
 * For each of `targets`, instances that followed one another, the value at
 * `path` when it was created, or, if the cap dropped its creation, at the
 * oldest entry in the log its state is known at, then after each change of
 * it that touched the path. Throws if the path has no value at any of them.
 */
function history(session: Session, targets: StoreInstance[], path: string): HistoryItem[] {
  const segments = parseStatePath(path);
  const items: HistoryItem[] = [];
  for (const target of targets) {
    const first = firstKnown(session, target);
    let state = stateAt(session, target, first.id);
    items.push({
      id: first.id,
      kind: first.id === target.createdEntry ? 'created' : 'log start',
      time: first.time,
      ...valueOrAbsent(lookup(state, segments)),
    });
    for (const entry of storeEntries(session, target.name)) {
      if (entry.id <= first.id || entry.kind !== 'change' || entry.store !== target) continue;
      state = entry.state ?? applyPatch(state, entry.patch);
      if (!touches(entry, segments)) continue;
      items.push({ id: entry.id, kind: 'change', time: entry.time, ...valueOrAbsent(lookup(state, segments)), cause: causeSummary(entry.cause) });
    }
  }
  if (items.every((item) => !('value' in item))) {
    const label = targets.length === 1 ? targets[0]!.id : targets[0]!.name;
    throw new QueryError(`${label} has no value at ${path}, and no change in the log gave it one.`);
  }
  return items;
}

/** A path below a missing key or a `null` has no value: an item says so rather than pass off `null` as one. */
function valueOrAbsent(value: JsonValue | undefined): ValueOrAbsent {
  return value === undefined ? { absent: true } : { value };
}

function valueOf(item: ValueOrAbsent): JsonValue | undefined {
  return 'value' in item ? item.value : undefined;
}

/** A time as tools give it: an ISO string. */
function iso(time: number): string {
  return new Date(time).toISOString();
}

/** An item with its time as an ISO string. */
function withIsoTime<Item extends { time: number }>(item: Item): Omit<Item, 'time'> & { time: string } {
  return { ...item, time: iso(item.time) };
}

/**
 * What `find_first` tests a value with: a value it must equal (`null` and the
 * tagged NaN included), or a regular expression a string must match. Only data
 * comes in, so no code an agent sends runs in the daemon (ADR 11).
 */
export type Condition = { equals: JsonValue } | { matches: string };

/** How long `matches` may run its pattern over one search before it is refused, so a slow pattern can't hang the daemon. */
const MATCHES_TIME_LIMIT_MS = 1000;

/**
 * The index of the first of `values` that meets `condition`, or -1. An
 * `undefined` value, a path with no value, meets none. Throws if a
 * `matches` pattern is invalid, or runs longer than its time limit.
 */
function firstMeeting(condition: Condition, values: (JsonValue | undefined)[]): number {
  if (!('matches' in condition)) return values.findIndex((value) => value !== undefined && jsonEqual(value, condition.equals));
  const pattern = condition.matches;
  try {
    new RegExp(pattern);
  } catch (error) {
    throw new QueryError(`The pattern is not a valid regular expression: ${(error as Error).message}`);
  }
  // The script is fixed: the pattern and values go in as data, so no code an agent sends runs (ADR 11).
  // Only a timeout set on a script stops a regular expression that backtracks without end, so the search runs as one.
  const strings = values.map((value) => (typeof value === 'string' ? value : null));
  try {
    return runInNewContext(
      'const regex = new RegExp(pattern); strings.findIndex((value) => value !== null && value.search(regex) !== -1)',
      { strings, pattern },
      { timeout: MATCHES_TIME_LIMIT_MS },
    ) as number;
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
    throw new QueryError(
      `The pattern ran for over ${MATCHES_TIME_LIMIT_MS / 1000} s without finishing, so the search was stopped. Simplify it, such as by removing nested repetition like \`(a+)+\`.`,
    );
  }
}

/** Deep equality of JSON values; the order of an object's keys doesn't count, an array's order does. */
function jsonEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => jsonEqual(item, b[index]!));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key]!, b[key]!));
}

/** What marks a JSON document as a whystate export. */
const EXPORT_FORMAT = 'whystate-export';

/**
 * The version of the export format. Bump it on any change to {@link SessionExport}:
 * an export in any other version is refused, with no migration during 0.x (ADR 29).
 */
export const EXPORT_FORMAT_VERSION = 5;

/** What `import_session` answers: the new imported session's id, its entry count and its ISO export time. */
export interface ImportedSession {
  session: string;
  entryCount: number;
  exportedAt: string;
}

/**
 * An export: one session's event log as `JSON.stringify` writes it to a file.
 * Store instances are referred to by their index in `instances`. The format is
 * internal and may change in any 0.x release.
 */
export interface SessionExport {
  format: typeof EXPORT_FORMAT;
  formatVersion: number;
  whystateVersion: string;
  /** ISO time. */
  exportedAt: string;
  session: { id: string; url: string | undefined; firstSeenAt: number; lastActiveAt: number; lastEntryId: number };
  instances: ExportedInstance[];
  /** The current instance of each store id, in `list_stores` order. */
  stores: number[];
  entries: ExportedEntry[];
}

type ExportedInstance = Omit<StoreInstance, 'state' | 'kept'>;

type ExportedEntry =
  | (Omit<Change, 'store' | 'moved'> & { store: number })
  | (Omit<Lifecycle, 'store'> & { store: number })
  | Navigation
  | EventEntry
  | Reload;

/** The parts of an export an imported session is built from, checked. */
interface ParsedExport {
  exportedAt: number;
  session: SessionExport['session'];
  instances: StoreInstance[];
  stores: StoreInstance[];
  log: LogEntry[];
}

/**
 * Checks that `document` is an export in this format version that every query
 * can answer from, and rebuilds the instances and log from it, copying only
 * the fields queries read. Each instance's current state is replayed from its
 * base, which also checks every patch applies.
 */
function parseExport(document: unknown): ParsedExport {
  if (!isRecord(document) || document['format'] !== EXPORT_FORMAT) {
    throw new QueryError('This file is not a whystate export.');
  }
  const version = document['formatVersion'];
  if (typeof version !== 'number') throw new QueryError('This file is not a whystate export: it names no export format version.');
  if (version !== EXPORT_FORMAT_VERSION) {
    const writer = typeof document['whystateVersion'] === 'string' ? `whystate ${document['whystateVersion']}` : 'an unknown whystate';
    throw new QueryError(
      `This export is in export format version ${version}, written by ${writer}; ` +
        `this whystate (${WHYSTATE_VERSION}) reads only export format version ${EXPORT_FORMAT_VERSION}. Import it with a whystate version that reads version ${version}.`,
    );
  }
  const invalid = (reason: string) => new QueryError(`This file is not a valid whystate export: ${reason}.`);

  const exportedAt = typeof document['exportedAt'] === 'string' ? Date.parse(document['exportedAt']) : NaN;
  if (Number.isNaN(exportedAt)) throw invalid('exportedAt must be an ISO time');

  const session = document['session'];
  if (
    !isRecord(session) ||
    typeof session['id'] !== 'string' ||
    !isOptional(session['url'], isString) ||
    !isTime(session['firstSeenAt']) ||
    !isTime(session['lastActiveAt']) ||
    !isEntryId(session['lastEntryId'], 0)
  ) {
    throw invalid('its session must have an id, times and the newest entry id');
  }
  const lastEntryId = session['lastEntryId'];
  const metadata = {
    id: session['id'],
    url: session['url'] as string | undefined,
    firstSeenAt: session['firstSeenAt'],
    lastActiveAt: session['lastActiveAt'],
    lastEntryId,
  };
  const isRecorded = (id: unknown, min = 1) => isEntryId(id, min) && id <= lastEntryId;

  if (!Array.isArray(document['instances'])) throw invalid('instances must be a list');
  const instances = document['instances'].map((value: unknown, index): StoreInstance => {
    if (
      !isRecord(value) ||
      typeof value['id'] !== 'string' ||
      typeof value['name'] !== 'string' ||
      !Number.isInteger(value['instance']) ||
      !isOptional(value['component'], isString) ||
      !isTime(value['createdAt']) ||
      !isRecorded(value['createdEntry']) ||
      // Destroyed after it was created, with the time and the entry of its destruction both or neither.
      !isOptional(value['destroyedAt'], isTime) ||
      !isOptional(value['destroyedEntry'], (id) => isRecorded(id, (value['createdEntry'] as number) + 1)) ||
      (value['destroyedAt'] === undefined) !== (value['destroyedEntry'] === undefined) ||
      // Replaced after its creation and any destruction.
      !isOptional(value['replacedAfter'], (id) =>
        isRecorded(id, (value['destroyedEntry'] as number | undefined) ?? (value['createdEntry'] as number)),
      ) ||
      value['base'] === undefined ||
      // Its base is the state as of its creation or a later entry of its lifetime.
      !isRecorded(value['baseEntry'], value['createdEntry'] as number) ||
      (value['baseEntry'] as number) > ((value['destroyedEntry'] ?? value['replacedAfter'] ?? lastEntryId) as number)
    ) {
      throw invalid(`instance ${index} is malformed`);
    }
    return {
      id: value['id'],
      name: value['name'],
      instance: value['instance'] as number,
      component: value['component'] as string | undefined,
      createdAt: value['createdAt'],
      destroyedAt: value['destroyedAt'] as number | undefined,
      destroyedEntry: value['destroyedEntry'] as number | undefined,
      createdEntry: value['createdEntry'] as number,
      replacedAfter: value['replacedAfter'] as number | undefined,
      base: value['base'] as JsonValue,
      baseEntry: value['baseEntry'] as number,
      state: value['base'] as JsonValue,
      kept: 0,
    };
  });
  // Instances with the same id follow one another: each one before the last was replaced before the next was created.
  const byId = new Map<string, StoreInstance[]>();
  for (const store of instances) byId.set(store.id, [...(byId.get(store.id) ?? []), store]);
  for (const [id, sameId] of byId) {
    sameId.sort((a, b) => a.createdEntry - b.createdEntry);
    for (let index = 1; index < sameId.length; index += 1) {
      const replaced = sameId[index - 1]!.replacedAfter;
      if (replaced === undefined || replaced >= sameId[index]!.createdEntry) {
        throw invalid(`the instances of ${id} overlap`);
      }
    }
  }
  const instanceAt = (index: unknown, where: string): StoreInstance => {
    if (!Number.isInteger(index) || instances[index as number] === undefined) throw invalid(`${where} names no instance`);
    return instances[index as number]!;
  };

  // The current instances: exactly those no other instance replaced.
  if (!Array.isArray(document['stores'])) throw invalid('stores must be a list');
  const stores = document['stores'].map((index: unknown) => instanceAt(index, 'stores'));
  const current = instances.filter((store) => store.replacedAfter === undefined);
  if (new Set(stores).size !== stores.length || stores.length !== current.length || !current.every((store) => stores.includes(store))) {
    throw invalid('stores must list each instance that was not replaced, once');
  }

  if (!Array.isArray(document['entries'])) throw invalid('entries must be a list');
  const entries: unknown[] = document['entries'];
  // A live log that has an instance always holds the newest entry, which the cap never drops; queries rely on that.
  if (entries.length === 0 && instances.length > 0) throw invalid('it lists store instances but holds no entries');
  if (entries.length === 0 && lastEntryId > 0) throw invalid(`its newest entry must be #${lastEntryId}`);
  // Ids can have gaps where the cap dropped entries, but go up.
  let previous = 0;
  const log = entries.map((value, index): LogEntry => {
    if (!isRecord(value) || !isRecorded(value['id'], previous + 1) || !isTime(value['time'])) {
      throw invalid(`entry ${index} must have a time and an id above #${previous}, up to the newest entry id`);
    }
    const id = value['id'] as number;
    previous = id;
    if (index === entries.length - 1 && id !== lastEntryId) throw invalid(`its newest entry must be #${lastEntryId}`);
    const time = value['time'];
    switch (value['kind']) {
      case 'change': {
        const store = instanceAt(value['store'], `change #${id}`);
        const { patch, cause, stack, route, state } = value;
        if (
          !isPatch(patch) ||
          // Refused since before applyPatch kept to own keys, when a patch into `__proto__` reached Object.prototype.
          patch.some((operation) => parsePointer(operation.path).includes('__proto__')) ||
          !isCause(cause) ||
          typeof stack !== 'string' ||
          !isOptional(route, isString) ||
          // A snapshot is a state; null would read as a snapshot to queries but as none to the replay below.
          state === null ||
          // Its changes up to its base entry are in its base.
          id <= store.baseEntry ||
          id > (store.replacedAfter ?? Infinity)
        ) {
          throw invalid(`change #${id} is malformed, or its instance did not exist then`);
        }
        const moved = movedElements(patch, store.state);
        try {
          // Applied even when the change carries a snapshot, since queries still read the patch.
          const patched = applyPatch(store.state, patch);
          store.state = (state as JsonValue | undefined) ?? patched;
        } catch (error) {
          throw invalid(`the patch of change #${id} does not apply: ${error instanceof Error ? error.message : String(error)}`);
        }
        return { kind: 'change', id, store, time, patch, state: state as JsonValue | undefined, stack, route: route as string | undefined, cause, moved };
      }
      case 'created':
      case 'destroyed': {
        const kind = value['kind'];
        const store = instanceAt(value['store'], `entry #${id}`);
        if ((kind === 'created' ? store.createdEntry : store.destroyedEntry) !== id) {
          throw invalid(`entry #${id} is not the ${kind} entry of its instance`);
        }
        // The cap drops an instance's entries oldest first, so its creation is gone once its base has moved on.
        if (kind === 'created' && store.baseEntry !== id) throw invalid(`entry #${id} is older than its instance's base`);
        return { kind, id, store, time };
      }
      case 'navigation':
        if (typeof value['route'] !== 'string') throw invalid(`navigation #${id} must have a route`);
        return { kind: 'navigation', id, time, route: value['route'] };
      case 'event':
        if (typeof value['event'] !== 'string') throw invalid(`event #${id} must have its type`);
        if (!isOptional(value['cause'], isGuessedCause)) throw invalid(`event #${id} must have a likely or ambiguous cause, or none`);
        return {
          kind: 'event',
          id,
          time,
          event: value['event'],
          payload: value['payload'] as JsonValue | undefined,
          cause: value['cause'] as GuessedCause | undefined,
        };
      case 'reload':
        if (!isOptional(value['url'], isString)) throw invalid(`reload #${id} must have a URL or none`);
        return { kind: 'reload', id, time, url: value['url'] as string | undefined };
      default:
        throw invalid(`entry #${id} is of no known kind`);
    }
  });

  // A base that moved on is the state after a change the cap dropped, so that change is not in the log.
  const ids = new Set(log.map((entry) => entry.id));
  for (const store of instances) {
    if (store.baseEntry !== store.createdEntry && ids.has(store.baseEntry)) throw invalid(`the base of ${store.id} is after an entry still in the log`);
  }
  return { exportedAt, session: metadata, instances, stores, log };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/** A time a Date can hold, in milliseconds. */
function isTime(value: unknown): value is number {
  return typeof value === 'number' && Math.abs(value) <= 8.64e15;
}

function isEntryId(value: unknown, min = 1): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min;
}

function isOptional(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

/** What `list_entries` and `get_entry` both say about a log entry. */
function summarize(entry: LogEntry) {
  const time = new Date(entry.time).toISOString();
  if (entry.kind === 'navigation') return { id: entry.id, kind: entry.kind, time, route: entry.route };
  if (entry.kind === 'event') {
    const summary = { id: entry.id, kind: entry.kind, time, event: entry.event };
    // An event's guessed origin, not a cause: nothing is known to have dispatched it.
    return entry.cause === undefined ? summary : { ...summary, origin: causeSummary(entry.cause) };
  }
  if (entry.kind === 'reload') return { id: entry.id, kind: entry.kind, time, url: entry.url ?? null };
  const summary = { id: entry.id, kind: entry.kind, store: entry.store.id, time };
  // A change's route is null without the router or before its first navigation.
  if (entry.kind === 'change') return { ...summary, route: entry.route ?? null, cause: causeSummary(entry.cause) };
  return entry.store.component === undefined ? summary : { ...summary, component: entry.store.component };
}

/**
 * A cause as `list_entries` shows it: its confidence and the chain of method
 * calls and event types (`cart.checkout > [Order] placed`), or for an ambiguous
 * cause each candidate's, as `chains`.
 */
function causeSummary(cause: Cause) {
  switch (cause.confidence) {
    case 'unknown':
      return { confidence: cause.confidence };
    case 'ambiguous':
      return { confidence: cause.confidence, chains: cause.candidates.map(chainOf) };
    case 'exact':
    case 'likely':
      return { confidence: cause.confidence, chain: chainOf(cause.calls) };
  }
}

/** A cause as `get_entry` shows it: with each call's store and arguments, for its chain or each candidate's. */
function causeInFull(cause: Cause) {
  switch (cause.confidence) {
    case 'unknown':
      return { confidence: cause.confidence };
    case 'ambiguous':
      return {
        confidence: cause.confidence,
        candidates: cause.candidates.map((calls) => ({ chain: chainOf(calls), calls: callsInFull(calls) })),
      };
    case 'exact':
    case 'likely':
      return { ...causeSummary(cause), calls: callsInFull(cause.calls) };
  }
}

/** A chain as an agent reads it: `cart.checkout > [Order] placed`, each method call qualified by its store's name. */
function chainOf(calls: Call[]): string {
  return calls.map((call) => ('method' in call ? qualifiedMethod(call) : 'event' in call ? call.event : call.label)).join(' > ');
}

/** A method call's link in a chain: its store's name, not its instance id, then the method (`cart.checkout`). */
function qualifiedMethod(call: { storeId: string; method: string }): string {
  return `${storeNameOf(call.storeId)}.${call.method}`;
}

/**
 * Whether a link matches `list_entries`' cause filter: a method call by its
 * bare name (`checkout`, any store's) or qualified (`cart.checkout`, only that
 * store's), an event by its exact type, or a `causedBy` label by its exact text.
 */
function matchesLink(call: Call, filter: string): boolean {
  if ('method' in call) return call.method === filter || qualifiedMethod(call) === filter;
  return 'event' in call ? call.event === filter : call.label === filter;
}

/** Each call as `get_entry` shows it: a method call's store, method and arguments, a `causedBy` label, or an event's type and payload. */
function callsInFull(calls: Call[]) {
  return calls.map((call) =>
    'method' in call ? { store: call.storeId, method: call.method, args: omittable(call.args) }
    : 'event' in call ?
      call.payload === undefined ? { event: call.event }
      : { event: call.event, payload: omittable(call.payload) }
    : { label: call.label },
  );
}

/** The calls in a cause's chain, or in any of its candidates' chains; none for an unknown cause. */
function callsOf(cause: Cause): Call[] {
  switch (cause.confidence) {
    case 'unknown':
      return [];
    case 'ambiguous':
      return cause.candidates.flat();
    case 'exact':
    case 'likely':
      return cause.calls;
  }
}

/** One item of a diff, as `get_entry` and `diff` give it: a changed path with its value before and after. */
type DiffItem = { op: JsonPatchOperation['op']; path: string; before?: Omittable; after?: Omittable };

/**
 * The diff item for a patch operation applied to `before`, the value at
 * `prefix`: its path is `prefix` followed by the operation's.
 */
function diffItem(operation: JsonPatchOperation, before: JsonValue, prefix: string[]): DiffItem {
  const inner = parsePointer(operation.path);
  return {
    op: operation.op,
    path: formatPath([...prefix, ...inner]),
    ...(operation.op === 'add' ? {} : { before: omittable(lookup(before, inner) ?? null) }),
    ...(operation.op === 'remove' ? {} : { after: omittable(operation.value) }),
  };
}

/** The error for a store reference that names no instance; `when` says at which entry, if any. */
function noStore(session: Session, ref: string, when: string): QueryError {
  return new QueryError(`No store ${ref} in session ${session.id}${when}. list_stores shows the known ones.`);
}

/** The error for an entry id that was never recorded. */
function noEntry(session: Session, id: number): QueryError {
  return new QueryError(
    `No entry #${id} in session ${session.id}. ${session.lastEntryId === 0 ? 'Its log is empty.' : `The newest is #${session.lastEntryId}.`}`,
  );
}

/**
 * The source an entry belongs to, whose oldest entries the cap drops first:
 * a store's name for its changes, creations and destructions (all its
 * instances share it), an event's type, or the app for navigations and reloads.
 */
function sourceOf(entry: LogEntry): string {
  switch (entry.kind) {
    case 'change':
    case 'created':
    case 'destroyed':
      return storeSource(entry.store.name);
    case 'event':
      return `event ${entry.event}`;
    case 'navigation':
    case 'reload':
      return 'app';
  }
}

function storeSource(name: string): string {
  return `store ${name}`;
}

/** Adds an entry to the log and to its source. */
function keep(session: Session, entry: LogEntry): void {
  session.log.set(entry.id, entry);
  const source = sourceOf(entry);
  const entries = session.sources.get(source);
  if (entries) entries.push(entry);
  else session.sources.set(source, [entry]);
  if ('store' in entry) entry.store.kept += 1;
}

/**
 * Drops the oldest of a source's `entries` from the log. A dropped change is
 * folded into its instance's base; an instance replaced or destroyed with
 * nothing left in the log is forgotten, so components that come and go don't
 * grow the session without bound (ADR 6).
 */
function drop(session: Session, entries: LogEntry[]): void {
  const entry = entries.shift()!;
  if (entries.length === 0) session.sources.delete(sourceOf(entry));
  session.log.delete(entry.id);
  if (!('store' in entry)) return;
  const store = entry.store;
  store.kept -= 1;
  if (entry.kind === 'change') {
    store.base = entry.state ?? applyPatch(store.base, entry.patch);
    store.baseEntry = entry.id;
  }
  if (store.kept === 0 && (store.destroyedEntry !== undefined || store.replacedAfter !== undefined)) {
    session.instances = session.instances.filter((instance) => instance !== store);
    if (session.stores.get(store.id) === store) session.stores.delete(store.id);
  }
}

/** The entries of the store `name`'s source, all its instances', oldest first. */
function storeEntries(session: Session, name: string): LogEntry[] {
  return session.sources.get(storeSource(name)) ?? [];
}

/** The id of the newest entry in the log up to `id`, 0 if there is none. */
function newestUpTo(session: Session, id: number): number {
  let newest = 0;
  for (const entry of session.log.keys()) {
    if (entry > id) break;
    newest = entry;
  }
  return newest;
}

/**
 * The oldest entry in the log at which `store`'s state is known: its
 * creation, or the first entry after its newest dropped change. There is
 * one, since the cap never drops the newest entry.
 */
function firstKnown(session: Session, store: StoreInstance): LogEntry {
  for (const entry of session.log.values()) if (entry.id >= store.baseEntry) return entry;
  throw new Error(`No entry in the log after #${store.baseEntry}`);
}

/**
 * The state of `store` as of entry `at` (after it): from its newest snapshot
 * at or before `at` still in the log, or from its base, with its patches since
 * applied. `at` must be no older than its `baseEntry`.
 */
function stateAt(session: Session, store: StoreInstance, at: number): JsonValue {
  const entries = storeEntries(session, store.name);
  // The number of the source's entries up to `at`.
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (entries[middle]!.id <= at) low = middle + 1;
    else high = middle;
  }
  const end = low;
  let start = end - 1;
  let snapshot: JsonValue | undefined;
  for (; start >= 0; start -= 1) {
    const entry = entries[start]!;
    if (entry.kind === 'change' && entry.store === store && entry.state !== undefined) {
      snapshot = entry.state;
      break;
    }
  }
  let state = snapshot ?? store.base;
  for (let index = start + 1; index < end; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === 'change' && entry.store === store) state = applyPatch(state, entry.patch);
  }
  return state;
}

function valueAt(state: JsonValue, path: string | undefined, storeId: string): JsonValue {
  if (path === undefined || path === '') return state;
  const value = lookup(state, parseStatePath(path));
  if (value === undefined) throw new QueryError(`${storeId} has no value at ${path}.`);
  return value;
}

function lookup(state: JsonValue, segments: string[]): JsonValue | undefined {
  let value: JsonValue | undefined = state;
  for (const segment of segments) {
    value =
      // Only a plain index reads an array, as patches name it (`1`, not `01` or `-0`), so a path reads the same value the changes to it set.
      Array.isArray(value) ? (isArrayIndex(segment) ? value[Number(segment)] : undefined)
      : value !== null && typeof value === 'object' && Object.hasOwn(value, segment) ? value[segment]
      : undefined;
    if (value === undefined) return undefined;
  }
  return value;
}

/**
 * Whether `value` looks like a JSON patch. Checked on arrival so that a
 * malformed change is dropped then, rather than breaking later queries.
 * (Changes without a snapshot are also checked by applying them.)
 */
function isPatch(value: unknown): value is JsonPatch {
  return (
    Array.isArray(value) &&
    value.every(
      (operation: unknown) =>
        typeof operation === 'object' &&
        operation !== null &&
        ['add', 'replace', 'remove'].includes((operation as { op?: unknown }).op as string) &&
        typeof (operation as { path?: unknown }).path === 'string',
    )
  );
}

/** Whether `value` looks like a cause. Checked on arrival, like patches. */
function isCause(value: unknown): value is Cause {
  if (typeof value !== 'object' || value === null) return false;
  const cause = value as { confidence?: unknown; calls?: unknown; candidates?: unknown };
  switch (cause.confidence) {
    case 'unknown':
      return true;
    case 'exact':
    case 'likely':
      return isChain(cause.calls);
    case 'ambiguous':
      return Array.isArray(cause.candidates) && cause.candidates.length >= 2 && cause.candidates.every(isChain);
    default:
      return false;
  }
}

/** Whether `value` is a cause guessed from the async methods in flight, as an event's origin is. */
function isGuessedCause(value: unknown): value is GuessedCause {
  return isCause(value) && (value.confidence === 'likely' || value.confidence === 'ambiguous');
}

/** Whether `value` is a non-empty chain of method calls, event dispatches and `causedBy` labels. */
function isChain(value: unknown): value is Call[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((call: unknown) => isMethodCall(call) || isEventDispatch(call) || isCauseLabel(call))
  );
}

/** A label alone: a link that also has a `method` or an `event` must be a valid method call or event, which the links' readers check first. */
function isCauseLabel(value: unknown): value is CauseLabel {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { label?: unknown }).label === 'string' &&
    !('method' in value) &&
    !('event' in value)
  );
}

function isMethodCall(value: unknown): value is MethodCall {
  const call = value as { storeId?: unknown; method?: unknown; args?: unknown } | null;
  return (
    typeof call === 'object' &&
    call !== null &&
    typeof call.storeId === 'string' &&
    typeof call.method === 'string' &&
    Array.isArray(call.args)
  );
}

/** An event alone: a link that also has a `method` must be a valid method call, which the links' readers check first. */
function isEventDispatch(value: unknown): value is EventDispatch {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { event?: unknown }).event === 'string' &&
    !('method' in value)
  );
}

/** Whether a path segment is an array index as patches name it: a whole number without leading zeros (`1`, not `01` or `-0`). */
function isArrayIndex(segment: string): boolean {
  return /^(0|[1-9]\d*)$/.test(segment);
}

/** Whether one path is the other or contains it. */
function overlaps(a: string[], b: string[]): boolean {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

/** Positive when `a` was focused more recently than `b`, or, with equal focus or none, active more recently. */
function compareRecency(a: Session, b: Session): number {
  // Times are positive, so 0 stands for never focused.
  return (a.lastFocusedAt ?? 0) - (b.lastFocusedAt ?? 0) || a.lastActiveAt - b.lastActiveAt;
}

/** The app's time for a message, or the daemon's if the app sent none. */
function timeOf(time: unknown, now: number): number {
  return typeof time === 'number' && Number.isFinite(time) ? time : now;
}

function parseTime(time: string): number {
  const parsed = Date.parse(time);
  if (Number.isNaN(parsed)) throw new QueryError(`since must be an entry id or an ISO time, not ${time}.`);
  return parsed;
}

/** Writes `['items', '0', 'name']` as `items[0].name`, the form `get_state` takes. */
function formatPath(segments: string[]): string {
  return formatStatePath(segments.map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment)));
}
