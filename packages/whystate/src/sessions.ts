import { runInNewContext } from 'node:vm';
import {
  applyPatch,
  CONFIDENCE_LEVELS,
  diff,
  formatStatePath,
  isArrayIndex,
  parsePointer,
  parseStatePath,
  storeNameOf,
  type AppMessage,
  type Cause,
  type ChangeMessage,
  type JsonPatch,
  type JsonPatchOperation,
  type JsonValue,
  type Call,
  type HelloMessage,
  type GuessedCause,
} from '@whystate/protocol';
import { errorMessage } from './daemon-api.ts';
import { fitList, fitValue, omittable, type Omittable } from './fit.ts';
import { WHYSTATE_VERSION } from './version.ts';

export class QueryError extends Error {}

interface Session {
  id: string;
  url: string | undefined;
  firstSeenAt: number;
  lastActiveAt: number;
  lastFocusedAt: number | undefined;
  sockets: number;
  pageId: string | undefined;
  appVersion: string | undefined;
  stores: Map<string, StoreInstance>;
  instances: StoreInstance[];
  log: Map<number, LogEntry>;
  sources: Map<string, Source>;
  lastEntryId: number;
  imported: { exportedAt: number; order: number } | undefined;
}

interface Source {
  size: number;
  chains: Map<string, LogEntry[]>;
}

interface StoreInstance {
  id: string;
  name: string;
  instance: number;
  component: string | undefined;
  createdAt: number;
  destroyedAt: number | undefined;
  destroyedEntry: number | undefined;
  state: JsonValue;
  createdEntry: number;
  replacedAfter: number | undefined;
  base: JsonValue;
  baseEntry: number;
  history: (Change | Gap)[];
  kept: number;
}

type LogEntry = Change | Lifecycle | Navigation | EventEntry | Reload;

interface Change {
  kind: 'change';
  id: number;
  store: StoreInstance;
  time: number;
  patch: JsonPatch;
  state: JsonValue | undefined;
  stack: string;
  route: string | undefined;
  cause: Cause;
  moved: MovedElements[];
}

interface Gap {
  kind: 'gap';
  firstDropped: number;
  id: number;
  dropped: number;
  time: number;
  state: JsonValue;
}

interface MovedElements {
  array: string[];
  from: number;
}

interface Lifecycle {
  kind: 'created' | 'destroyed';
  id: number;
  store: StoreInstance;
  time: number;
}

interface Navigation {
  kind: 'navigation';
  id: number;
  time: number;
  route: string;
}

interface Reload {
  kind: 'reload';
  id: number;
  time: number;
  url: string | undefined;
}

interface EventEntry {
  kind: 'event';
  id: number;
  time: number;
  event: string;
  payload: JsonValue | undefined;
  cause: GuessedCause | undefined;
}

export const DEFAULT_MAX_ENTRIES = 10_000;

export class Sessions {
  readonly #sessions = new Map<string, Session>();
  readonly #maxEntries: number;
  #imports = 0;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.#maxEntries = maxEntries;
  }

  isImported(sessionId: string): boolean {
    return this.#sessions.get(sessionId)?.imported !== undefined;
  }

  connect(sessionId: string, hello: Pick<HelloMessage, 'url' | 'pageId' | 'version' | 'time'>, now: number): void {
    const session = this.#sessions.get(sessionId) ?? this.#create(sessionId, now);
    const url = typeof hello.url === 'string' ? hello.url : undefined;
    session.sockets += 1;
    session.appVersion = hello.version;
    session.url = url ?? session.url;
    session.lastActiveAt = now;
    const reloaded = session.pageId !== undefined && session.pageId !== hello.pageId;
    session.pageId = hello.pageId;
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
        if (
          message.resumed === true &&
          replaced !== undefined &&
          replaced.destroyedAt === undefined &&
          diff(replaced.state, message.state).length === 0
        ) {
          break;
        }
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
          history: [],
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
    store.state = message.state ?? applyPatch(store.state, message.patch);
    const change: Change = {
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
    };
    store.history.push(change);
    this.#append(session, change);
  }

  #append(session: Session, entry: LogEntry): void {
    session.lastEntryId = entry.id;
    keep(session, entry);
    while (session.log.size > this.#maxEntries) drop(session, nextToDrop(session));
  }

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

  getState(sessionId: string | undefined, store: string, path: string | undefined, at: number | undefined): JsonValue {
    const session = this.#session(sessionId);
    if (at === undefined) {
      const target = this.#currentStore(session, store);
      return fitValue(valueAt(target.state, path, target.id));
    }
    const target = this.#storeAt(session, store, at);
    return fitValue(valueAt(stateAt(target, at), path, target.id));
  }

  diff(sessionId: string | undefined, store: string, from: number, to: number | undefined, path: string | undefined) {
    const session = this.#session(sessionId);
    const instance = this.#storeAt(session, store, from);
    const instanceAtTo = to === undefined ? this.#currentStore(session, store) : this.#storeAt(session, store, to);
    const segments = path === undefined ? [] : parseStatePath(path);
    const start = reach(stateAt(instance, from), segments);
    const end = reach(to === undefined ? instanceAtTo.state : stateAt(instanceAtTo, to), segments);
    const before = valueReached(start);
    const after = valueReached(end);
    const stores = instance === instanceAtTo ? { store: instance.id } : { fromStore: instance.id, toStore: instanceAtTo.id };
    if (before === undefined && after === undefined) {
      const label = instance === instanceAtTo ? instance.id : `${store} (${instance.id}, then ${instanceAtTo.id})`;
      const [fromPoint, toPoint] = [`at #${from}`, to === undefined ? 'now' : `at #${to}`];
      const furthest = moreTelling({ ...start, when: fromPoint }, { ...end, when: toPoint });
      throw new QueryError(`${label} has no value at ${path} ${fromPoint}, nor ${toPoint}. ${whereItStops(furthest)}`);
    }
    const changes: DiffItem[] =
      before === undefined ? [{ op: 'add', path: formatPath(segments), after: omittable(after!) }]
      : after === undefined ? [{ op: 'remove', path: formatPath(segments), before: omittable(before) }]
      : diff(before, after).map((operation) => diffItem(operation, before, segments));
    return { ...stores, diff: changes };
  }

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

  summarizeEntries(sessionId: string | undefined, match: EntryMatch) {
    const entries = after(matching(this.#session(sessionId), match), match.since);
    const kinds = new Map<EntryKind, number>();
    const confidence = new Map<Confidence, number>();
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
      chains: [...chains.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, TOP_CHAINS)
        .map(({ cause, count }) => ({ ...cause, count })),
    };
  }

  pathHistory(sessionId: string | undefined, store: string, path: string, paging: Paging) {
    const session = this.#session(sessionId);
    return page<HistoryItem>(
      mergeDropped(history(session, this.#followed(session, store), path)),
      paging,
      (item) => withIsoTime('value' in item ? { ...item, value: omittable(item.value) } : item),
      (total, items) => ({ total, items }),
    );
  }

  findFirst(sessionId: string | undefined, store: string, path: string, condition: Condition, since: number | string | undefined) {
    const session = this.#session(sessionId);
    const items = history(session, this.#followed(session, store), path);
    const startId = since === undefined ? 0 : this.#searchStart(session, since, items);

    const { kind, ...first } = items[0] as StartItem;
    let start: SearchStart = { ...first, from: kind };
    const before = items.findLast((item) => item.id <= startId);
    if (before !== undefined) {
      const entry = session.log.get(newestUpTo(session, startId));
      const { id, time } = entry !== undefined && entry.id > before.id ? entry : before;
      if (id > start.id) start = { id, from: 'since', time, ...valueOrAbsent(valueOf(before)) };
    }
    const tested = items.filter((item) => item.id > Math.max(start.id, startId));

    const index = firstMeeting(condition, [start, ...tested].map(valueOf));
    const asked = 'matches' in condition ? { matches: condition.matches } : { equals: omittable(condition.equals) };
    if (index === 0) {
      return { found: 'already true' as const, ...asked, id: start.id, from: start.from, time: iso(start.time), value: omittable(valueOf(start)!) };
    }
    if (index === -1) {
      return { found: 'none' as const, ...asked, searchedFrom: start.id, changesTested: tested.filter((item) => item.kind === 'change').length, ...untested(tested) };
    }
    const match = tested[index - 1]!;
    const found = { id: match.id, time: iso(match.time), value: omittable(valueOf(match)!) };
    const missed = untested(tested.slice(0, index));
    if (match.kind === 'dropped changes') {
      const { firstDropped, dropped } = match;
      return { found: 'among dropped changes' as const, ...asked, firstDropped, dropped, ...found, ...missed };
    }
    if (match.kind !== 'change') return { found: 'created' as const, ...asked, ...found, ...missed };
    return { found: 'change' as const, ...asked, ...found, cause: match.cause, ...missed };
  }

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
    const before = stateAt(entry.store, id - 1);
    return {
      ...summarize(entry),
      cause: causeInFull(entry.cause),
      diff: entry.patch.map((operation) => diffItem(operation, before, [])),
      ...(entry.stack === '' ? {} : { stack: entry.stack }),
    };
  }

  #retained(session: Session, id: number): LogEntry {
    if (id > session.lastEntryId) throw noEntry(session, id);
    const entry = session.log.get(id);
    if (entry) return entry;
    const oldest = session.log.keys().next().value;
    throw new QueryError(
      `#${id} was dropped from the log to keep it under its cap, and is gone. The oldest entry still in the log is #${oldest}: pass the id of an entry list_entries gives, #${oldest} or later.`,
    );
  }

  #searchStart(session: Session, since: number | string, items: HistoryItem[]): number {
    let start: number;
    if (typeof since === 'string') {
      const time = parseTime(since);
      const isBefore = (item: { time: number }) => item.time < time;
      start = Math.max([...session.log.values()].findLast(isBefore)?.id ?? 0, items.findLast(isBefore)?.id ?? 0);
    } else {
      if (since > session.lastEntryId) throw noEntry(session, since);
      start = since;
    }
    const gap = items.find((item) => item.kind === 'dropped changes' && item.firstDropped <= start && start < item.id) as DroppedItem | undefined;
    return gap === undefined ? start : gap.firstDropped - 1;
  }

  #storeAt(session: Session, ref: string, at: number): StoreInstance {
    if (at > session.lastEntryId) throw noEntry(session, at);
    const existing = session.instances.filter(
      (instance) => instance.createdEntry <= at && (instance.replacedAfter === undefined || at <= instance.replacedAfter),
    );
    const named = instancesNamed(session, ref);
    const next = named.findIndex((instance) => at < instance.createdEntry);
    if (next !== -1 && instancesDroppedBefore(session, named, next) > 0) {
      const [previous, following] = [named[next - 1], named[next]!];
      if (previous === undefined) throw stateUnknown(ref, following.baseEntry);
      const ended = previous.destroyedEntry ?? previous.replacedAfter ?? Infinity;
      if (at > ended && !named.some((instance) => isAliveAt(instance, at))) throw instancesDropped(ref, at, previous, ended, following);
    }
    const store = this.#store(session, ref, existing, {
      isAlive: (instance) => instance.destroyedEntry === undefined || at < instance.destroyedEntry,
      at,
    });
    if (at < store.baseEntry) throw stateUnknown(store.id, store.baseEntry);
    const following = store.history[countUpTo(store.history, at)];
    if (following?.kind === 'gap' && following.firstDropped <= at) throw stateDropped(store.id, at, following);
    return store;
  }

  #currentStore(session: Session, ref: string): StoreInstance {
    return this.#store(session, ref, [...session.stores.values()], {
      isAlive: (instance) => instance.destroyedAt === undefined,
    });
  }

  #followed(session: Session, ref: string): StoreInstance[] {
    const byId = session.stores.get(ref) ?? session.instances.find((instance) => instance.id === ref);
    if (byId) return [byId];
    const named = instancesNamed(session, ref);
    if (named.length === 0) throw noStore(session, ref);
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

  #store(
    session: Session,
    ref: string,
    candidates: StoreInstance[],
    { isAlive, at }: { isAlive: (store: StoreInstance) => boolean; at?: number },
  ): StoreInstance {
    const byId = candidates.find((store) => store.id === ref);
    if (byId) return byId;
    const named = candidates.filter((store) => store.name === ref);
    if (named.length === 0) throw noStore(session, ref, at);
    const alive = named.filter(isAlive);
    if (alive.length === 1) return alive[0]!;
    if (alive.length > 1) {
      throw new QueryError(
        `${ref} has ${alive.length} live instances${at === undefined ? '' : ` at #${at}`}: ${alive.map((store) => store.id).join(', ')}. Pass one of these ids as store.`,
      );
    }
    return named.reduce((last, store) => (store.createdEntry > last.createdEntry ? store : last));
  }

  defaultNotice(sessionId: string | undefined): string | undefined {
    if (sessionId !== undefined) return undefined;
    const live = [...this.#sessions.values()].filter((session) => session.imported === undefined);
    if (live.length < 2) return undefined;
    const chosen = this.#defaultLive()!;
    const connected = live.filter((session) => session.sockets > 0).length;
    const of = connected === live.length ? `${live.length} live sessions` : `${live.length} live sessions, ${connected} of them connected`;
    const how =
      chosen.lastFocusedAt === undefined
        ? `the most recently active of ${of}, none of which has had focus`
        : `the most recently focused of ${of}`;
    const state = chosen.sockets > 0 ? '' : ', not connected';
    return `Answered from session ${chosen.id} (${chosen.url ?? 'URL unknown'}${state}), ${how}. Pass session to choose another; list_sessions lists them.`;
  }

  connectedAppVersion(sessionId: unknown): string | undefined {
    const session = typeof sessionId === 'string' ? this.#sessions.get(sessionId) : this.#defaultLive();
    return session !== undefined && session.sockets > 0 ? session.appVersion : undefined;
  }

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
      appVersion: undefined,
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
        gaps: exportedGaps(store),
      })),
      stores: [...session.stores.values()].map((store) => index.get(store)!),
      entries: [...session.log.values()].map((entry) => {
        if (entry.kind !== 'change') return 'store' in entry ? { ...entry, store: index.get(entry.store)! } : entry;
        const { id, time, patch, state, stack, route, cause } = entry;
        return { kind: 'change', id, store: index.get(entry.store)!, time, patch, state, stack, route, cause };
      }),
    };
  }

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
      appVersion: undefined,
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

export interface EntryMatch {
  store?: string;
  cause?: string;
  path?: string;
  confidence?: readonly Confidence[];
  kind?: readonly EntryKind[];
  excludeStore?: readonly string[];
  since?: number | string;
}

export interface EntryFilter extends EntryMatch, Paging {}

type Confidence = Cause['confidence'];
type EntryKind = LogEntry['kind'];

export const ENTRY_KINDS = ['change', 'created', 'destroyed', 'navigation', 'event', 'reload'] as const satisfies readonly EntryKind[];
true satisfies Exclude<EntryKind, (typeof ENTRY_KINDS)[number]> extends never ? true : false;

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
      (confidence === undefined || (entry.kind === 'change' && confidence.has(entry.cause.confidence))) &&
      (match.cause === undefined || (entry.kind === 'change' && callsOf(entry.cause).some((call) => matchesLink(call, match.cause!)))) &&
      (path === undefined || (entry.kind === 'change' && touches(entry, path))),
  );
}

export interface Paging {
  since?: number | string;
  limit?: number;
}

function page<Item extends { id: number; time: number }>(
  items: Item[],
  { since, limit = DEFAULT_LIST_LIMIT }: Paging,
  render: (item: Item) => unknown,
  frame: (total: number, items: JsonValue[]) => Record<string, unknown>,
): Record<string, unknown> {
  const matched = after(items, since);
  return fitList(matched, { newest: since === undefined, limit }, render, (fitted) => frame(matched.length, fitted));
}

function after<Item extends { id: number; time: number }>(items: Item[], since: number | string | undefined): Item[] {
  if (since === undefined) return items;
  if (typeof since === 'number') return items.filter((item) => item.id > since);
  const time = parseTime(since);
  return items.filter((item) => item.time >= time);
}

const TOP_CHAINS = 20;

function increment<Key>(counts: Map<Key, number>, key: Key): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function counts<Key extends string>(keys: readonly Key[], of: Map<Key, number>): Partial<Record<Key, number>> {
  return Object.fromEntries(keys.filter((key) => of.has(key)).map((key) => [key, of.get(key)!])) as Partial<Record<Key, number>>;
}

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

function movedElements(patch: JsonPatch, before: JsonValue): MovedElements[] {
  const moved: MovedElements[] = [];
  for (const operation of patch) {
    const array = parsePointer(operation.path);
    const index = array.pop();
    if (index === undefined || !isArrayIndex(index) || !Array.isArray(lookup(before, array))) continue;
    moved.push({ array, from: Number(index) });
  }
  return moved;
}

export const DEFAULT_LIST_LIMIT = 50;

type ValueOrAbsent = { value: JsonValue } | { absent: true };

type StartItem = { id: number; time: number; kind: 'created' | 'log start'; instancesDroppedBefore?: number } & ValueOrAbsent;
type SearchStart = { id: number; time: number; from: StartItem['kind'] | 'since' } & ValueOrAbsent;
type ChangeItem = { id: number; time: number; kind: 'change'; cause: ReturnType<typeof causeSummary> } & ValueOrAbsent;
type DroppedItem = { id: number; time: number; kind: 'dropped changes'; firstDropped: number; dropped: number } & ValueOrAbsent;
type HistoryItem = StartItem | ChangeItem | DroppedItem;

function history(session: Session, targets: StoreInstance[], path: string): HistoryItem[] {
  const segments = parseStatePath(path);
  const items: HistoryItem[] = [];
  let furthest: Reached | undefined;
  const valueIn = (state: JsonValue, id: number): ValueOrAbsent => {
    const reached = reach(state, segments);
    furthest = moreTelling(furthest, { ...reached, when: `at #${id}` });
    return valueOrAbsent(valueReached(reached));
  };
  for (const [index, target] of targets.entries()) {
    const missing = index === 0 ? 0 : instancesDroppedBefore(session, targets, index);
    const first = firstKnown(session, target);
    let state = stateAt(target, first.id);
    items.push({
      id: first.id,
      kind: first.id === target.createdEntry ? 'created' : 'log start',
      time: first.time,
      ...(missing === 0 ? {} : { instancesDroppedBefore: missing }),
      ...valueIn(state, first.id),
    });
    for (const entry of target.history) {
      if (entry.id <= first.id) continue;
      if (entry.kind === 'gap') {
        const { id, time, firstDropped, dropped } = entry;
        state = entry.state;
        items.push({ id, kind: 'dropped changes', time, firstDropped, dropped, ...valueIn(state, id) });
        continue;
      }
      state = entry.state ?? applyPatch(state, entry.patch);
      const value = valueIn(state, entry.id);
      if (!touches(entry, segments)) continue;
      items.push({ id: entry.id, kind: 'change', time: entry.time, ...value, cause: causeSummary(entry.cause) });
    }
  }
  if (items.every((item) => !('value' in item))) {
    const label = targets.length === 1 ? targets[0]!.id : targets[0]!.name;
    throw new QueryError(`${label} has no value at ${path}, and no change in the log gave it one. ${whereItStops(furthest!)}`);
  }
  return items;
}

function mergeDropped(items: HistoryItem[]): HistoryItem[] {
  const merged: HistoryItem[] = [];
  for (const item of items) {
    const last = merged.at(-1);
    if (item.kind === 'dropped changes' && last?.kind === 'dropped changes' && sameValue(valueOf(last), valueOf(item))) {
      merged[merged.length - 1] = { ...item, firstDropped: last.firstDropped, dropped: last.dropped + item.dropped };
    } else {
      merged.push(item);
    }
  }
  return merged;
}

function sameValue(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  return a === undefined || b === undefined ? a === b : jsonEqual(a, b);
}

function untested(items: HistoryItem[]) {
  let changes = 0;
  let instances = 0;
  for (const item of items) {
    if (item.kind === 'dropped changes') changes += item.dropped - 1;
    else if (item.kind !== 'change') instances += item.instancesDroppedBefore ?? 0;
  }
  return {
    ...(changes === 0 ? {} : { untestedDroppedChanges: changes }),
    ...(instances === 0 ? {} : { untestedDroppedInstances: instances }),
  };
}

function valueOrAbsent(value: JsonValue | undefined): ValueOrAbsent {
  return value === undefined ? { absent: true } : { value };
}

function valueOf(item: ValueOrAbsent): JsonValue | undefined {
  return 'value' in item ? item.value : undefined;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

function withIsoTime<Item extends { time: number }>(item: Item): Omit<Item, 'time'> & { time: string } {
  return { ...item, time: iso(item.time) };
}

export type Condition = { equals: JsonValue } | { matches: string };

const MATCHES_TIME_LIMIT_MS = 1000;

function firstMeeting(condition: Condition, values: (JsonValue | undefined)[]): number {
  if (!('matches' in condition)) return values.findIndex((value) => value !== undefined && jsonEqual(value, condition.equals));
  const pattern = condition.matches;
  try {
    new RegExp(pattern);
  } catch (error) {
    throw new QueryError(`The pattern is not a valid regular expression: ${(error as Error).message}`);
  }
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

function jsonEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => jsonEqual(item, b[index]!));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key]!, b[key]!));
}

const EXPORT_FORMAT = 'whystate-export';

export const EXPORT_FORMAT_VERSION = 7;

export interface ImportedSession {
  session: string;
  entryCount: number;
  exportedAt: string;
}

export interface SessionExport {
  format: typeof EXPORT_FORMAT;
  formatVersion: number;
  whystateVersion: string;
  exportedAt: string;
  session: { id: string; url: string | undefined; firstSeenAt: number; lastActiveAt: number; lastEntryId: number };
  instances: ExportedInstance[];
  stores: number[];
  entries: ExportedEntry[];
}

type ExportedInstance = Omit<StoreInstance, 'state' | 'history' | 'kept'> & { gaps: ExportedGap[] };

type ExportedGap = Omit<Gap, 'kind' | 'state'> & { patch: JsonPatch };

type ExportedEntry =
  | (Omit<Change, 'store' | 'moved'> & { store: number })
  | (Omit<Lifecycle, 'store'> & { store: number })
  | Navigation
  | EventEntry
  | Reload;

interface ParsedExport {
  exportedAt: number;
  session: SessionExport['session'];
  instances: StoreInstance[];
  stores: StoreInstance[];
  log: LogEntry[];
}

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
  const isGap = (gap: unknown): gap is ExportedGap =>
    isRecord(gap) &&
    isEntryId(gap['firstDropped']) &&
    isEntryId(gap['id'], gap['firstDropped']) &&
    isEntryId(gap['dropped']) &&
    gap['dropped'] <= gap['id'] - gap['firstDropped'] + 1 &&
    (gap['dropped'] === 1) === (gap['id'] === gap['firstDropped']) &&
    isTime(gap['time']) &&
    isPatch(gap['patch']);
  const gapsOf = new Map<StoreInstance, ExportedGap[]>();
  const instances = document['instances'].map((value: unknown, index): StoreInstance => {
    if (
      !isRecord(value) ||
      typeof value['id'] !== 'string' ||
      typeof value['name'] !== 'string' ||
      !Number.isInteger(value['instance']) ||
      !isOptional(value['component'], isString) ||
      !isTime(value['createdAt']) ||
      !isRecorded(value['createdEntry']) ||
      !isOptional(value['destroyedAt'], isTime) ||
      !isOptional(value['destroyedEntry'], (id) => isRecorded(id, (value['createdEntry'] as number) + 1)) ||
      (value['destroyedAt'] === undefined) !== (value['destroyedEntry'] === undefined) ||
      !isOptional(value['replacedAfter'], (id) =>
        isRecorded(id, (value['destroyedEntry'] as number | undefined) ?? (value['createdEntry'] as number)),
      ) ||
      value['base'] === undefined ||
      !isRecorded(value['baseEntry'], value['createdEntry'] as number) ||
      (value['baseEntry'] as number) > ((value['destroyedEntry'] ?? value['replacedAfter'] ?? lastEntryId) as number) ||
      !Array.isArray(value['gaps']) ||
      !value['gaps'].every(isGap)
    ) {
      throw invalid(`instance ${index} is malformed`);
    }
    const store: StoreInstance = {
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
      history: [],
      kept: 0,
    };
    gapsOf.set(store, [...value['gaps']]);
    return store;
  });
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

  if (!Array.isArray(document['stores'])) throw invalid('stores must be a list');
  const stores = document['stores'].map((index: unknown) => instanceAt(index, 'stores'));
  const current = instances.filter((store) => store.replacedAfter === undefined);
  if (new Set(stores).size !== stores.length || stores.length !== current.length || !current.every((store) => stores.includes(store))) {
    throw invalid('stores must list each instance that was not replaced, once');
  }

  const replayGaps = (store: StoreInstance, before: number) => {
    const gaps = gapsOf.get(store)!;
    while (gaps[0] !== undefined && gaps[0].firstDropped < before) {
      const { patch, ...gap } = gaps.shift()!;
      const last = store.history.at(-1);
      if (last?.kind !== 'change' || gap.firstDropped <= last.id || gap.id >= before) {
        throw invalid(`the gap of ${store.id} that ends at #${gap.id} is not between two of its changes, or after the last`);
      }
      try {
        store.state = share(store.state, applyPatch(store.state, patch));
      } catch (error) {
        throw invalid(`the patch of the gap of ${store.id} that ends at #${gap.id} does not apply: ${errorMessage(error)}`);
      }
      const { firstDropped, id, dropped, time } = gap;
      store.history.push({ kind: 'gap', firstDropped, id, dropped, time, state: store.state });
    }
  };

  if (!Array.isArray(document['entries'])) throw invalid('entries must be a list');
  const entries: unknown[] = document['entries'];
  if (entries.length === 0 && instances.length > 0) throw invalid('it lists store instances but holds no entries');
  if (entries.length === 0 && lastEntryId > 0) throw invalid(`its newest entry must be #${lastEntryId}`);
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
          !isCause(cause) ||
          typeof stack !== 'string' ||
          !isOptional(route, isString) ||
          state === null ||
          id <= store.baseEntry ||
          id > (store.replacedAfter ?? Infinity)
        ) {
          throw invalid(`change #${id} is malformed, or its instance did not exist then`);
        }
        replayGaps(store, id);
        const moved = movedElements(patch, store.state);
        try {
          const patched = applyPatch(store.state, patch);
          store.state = (state as JsonValue | undefined) ?? patched;
        } catch (error) {
          throw invalid(`the patch of change #${id} does not apply: ${errorMessage(error)}`);
        }
        const change: Change = {
          kind: 'change',
          id,
          store,
          time,
          patch,
          state: state as JsonValue | undefined,
          stack,
          route: route as string | undefined,
          cause,
          moved,
        };
        store.history.push(change);
        return change;
      }
      case 'created':
      case 'destroyed': {
        const kind = value['kind'];
        const store = instanceAt(value['store'], `entry #${id}`);
        if ((kind === 'created' ? store.createdEntry : store.destroyedEntry) !== id) {
          throw invalid(`entry #${id} is not the ${kind} entry of its instance`);
        }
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

  const ids = new Set(log.map((entry) => entry.id));
  for (const store of instances) {
    replayGaps(store, (store.replacedAfter ?? lastEntryId) + 1);
    if (gapsOf.get(store)!.length > 0) throw invalid(`a gap of ${store.id} is after its instance was replaced`);
    if (store.history.some((item) => item.kind === 'gap' && (ids.has(item.firstDropped) || ids.has(item.id)))) {
      throw invalid(`a gap of ${store.id} starts or ends at an entry still in the log`);
    }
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

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Math.abs(value) <= 8.64e15;
}

function isEntryId(value: unknown, min = 1): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min;
}

function isOptional(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

function summarize(entry: LogEntry) {
  const time = new Date(entry.time).toISOString();
  if (entry.kind === 'navigation') return { id: entry.id, kind: entry.kind, time, route: entry.route };
  if (entry.kind === 'event') {
    const summary = { id: entry.id, kind: entry.kind, time, event: entry.event };
    return entry.cause === undefined ? summary : { ...summary, origin: causeSummary(entry.cause) };
  }
  if (entry.kind === 'reload') return { id: entry.id, kind: entry.kind, time, url: entry.url ?? null };
  const summary = { id: entry.id, kind: entry.kind, store: entry.store.id, time };
  if (entry.kind === 'change') return { ...summary, route: entry.route ?? null, cause: causeSummary(entry.cause) };
  return entry.store.component === undefined ? summary : { ...summary, component: entry.store.component };
}

const WITHOUT_PATCH_STATE = 'state changed without a patchState, for example linked state following another store';

function causeSummary(cause: Cause) {
  switch (cause.confidence) {
    case 'unknown':
      return { confidence: cause.confidence, ...(cause.withoutPatchState ? { reason: WITHOUT_PATCH_STATE } : {}) };
    case 'ambiguous':
      return { confidence: cause.confidence, chains: cause.candidates.map(chainOf) };
    case 'exact':
    case 'likely':
      return { confidence: cause.confidence, chain: chainOf(cause.calls) };
  }
}

function causeInFull(cause: Cause) {
  switch (cause.confidence) {
    case 'unknown':
      return causeSummary(cause);
    case 'ambiguous':
      return {
        confidence: cause.confidence,
        candidates: cause.candidates.map((calls) => ({ chain: chainOf(calls), calls: calls.map(callInFull) })),
      };
    case 'exact':
    case 'likely':
      return { ...causeSummary(cause), calls: cause.calls.map(callInFull) };
  }
}

function chainOf(calls: Call[]): string {
  return calls.map(linkName).join(' > ');
}

function linkName(call: Call): string {
  switch (call.kind) {
    case 'method':
      return `${storeNameOf(call.storeId)}.${call.method}`;
    case 'event':
      return call.event;
    case 'label':
      return call.label;
  }
}

function matchesLink(call: Call, filter: string): boolean {
  return linkName(call) === filter || (call.kind === 'method' && call.method === filter);
}

function callInFull(call: Call): object {
  switch (call.kind) {
    case 'method':
      return { store: call.storeId, method: call.method, args: omittable(call.args) };
    case 'event':
      return { event: call.event, ...(call.payload === undefined ? {} : { payload: omittable(call.payload) }) };
    case 'label':
      return { label: call.label };
  }
}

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

type DiffItem = { op: JsonPatchOperation['op']; path: string; before?: Omittable; after?: Omittable };

function diffItem(operation: JsonPatchOperation, before: JsonValue, prefix: string[]): DiffItem {
  const inner = parsePointer(operation.path);
  return {
    op: operation.op,
    path: formatPath([...prefix, ...inner]),
    ...(operation.op === 'add' ? {} : { before: omittable(lookup(before, inner) ?? null) }),
    ...(operation.op === 'remove' ? {} : { after: omittable(operation.value) }),
  };
}

function noStore(session: Session, ref: string, at?: number): QueryError {
  const [when, lister] = at === undefined ? ['', 'list_stores'] : [` at #${at}`, 'list_stores with includeDestroyed'];
  return new QueryError(
    `No store ${ref} in session ${session.id}${when}. Only stores with withWhyState() are recorded; ${lister} shows the known ones.`,
  );
}

function stateUnknown(store: string, knownFrom: number): QueryError {
  return new QueryError(
    `Older entries were dropped from the log to keep it under its cap and are gone, so the state of ${store} is known only from #${knownFrom}. Pass #${knownFrom} or later.`,
  );
}

function stateDropped(store: string, at: number, { firstDropped, id }: Gap): QueryError {
  return new QueryError(
    `The state of ${store} at #${at} is gone: its changes from #${firstDropped} to #${id} were dropped from the log to keep it under its cap. ` +
      `Pass #${firstDropped - 1} for the state before them, or #${id} for the state after.`,
  );
}

function instancesDropped(name: string, at: number, previous: StoreInstance, ended: number, next: StoreInstance): QueryError {
  return new QueryError(
    `The state of ${name} at #${at} is gone: its instances between ${previous.id} and ${next.id} were dropped from the log to keep it under its cap. ` +
      `Pass #${ended} for the last state of ${previous.id}, or #${next.baseEntry} for ${next.id}.`,
  );
}

function noEntry(session: Session, id: number): QueryError {
  return new QueryError(
    `No entry #${id} in session ${session.id}. ${session.lastEntryId === 0 ? 'Its log is empty.' : `The newest is #${session.lastEntryId}.`}`,
  );
}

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

function chainKey(entry: LogEntry): string {
  return entry.kind === 'change' ? JSON.stringify(causeSummary(entry.cause)) : '';
}

function keep(session: Session, entry: LogEntry): void {
  session.log.set(entry.id, entry);
  const name = sourceOf(entry);
  let source = session.sources.get(name);
  if (!source) session.sources.set(name, (source = { size: 0, chains: new Map() }));
  source.size += 1;
  const chain = chainKey(entry);
  const entries = source.chains.get(chain);
  if (entries) entries.push(entry);
  else source.chains.set(chain, [entry]);
  if ('store' in entry) entry.store.kept += 1;
}

function nextToDrop(session: Session): LogEntry {
  const source = largest(session.sources.values(), ({ size }) => size, oldestId);
  const entry = largest(source.chains.values(), ({ length }) => length, (entries) => entries[0]!.id)[0]!;
  if (entry.kind !== 'change' || entry.store.history[0] !== entry) return entry;
  return session.log.get(entry.store.createdEntry) ?? entry;
}

function oldestId(source: Source): number {
  let oldest = Infinity;
  for (const entries of source.chains.values()) oldest = Math.min(oldest, entries[0]!.id);
  return oldest;
}

function largest<Item>(items: Iterable<Item>, sizeOf: (item: Item) => number, idOf: (item: Item) => number): Item {
  let found: Item | undefined;
  for (const item of items) {
    const more = found === undefined ? 1 : sizeOf(item) - sizeOf(found);
    if (more > 0 || (more === 0 && idOf(item) < idOf(found!))) found = item;
  }
  return found!;
}

function drop(session: Session, entry: LogEntry): void {
  session.log.delete(entry.id);
  const name = sourceOf(entry);
  const source = session.sources.get(name)!;
  const chain = chainKey(entry);
  const entries = source.chains.get(chain)!;
  entries.splice(countUpTo(entries, entry.id) - 1, 1);
  if (entries.length === 0) source.chains.delete(chain);
  source.size -= 1;
  if (source.size === 0) session.sources.delete(name);
  if (!('store' in entry)) return;
  const store = entry.store;
  store.kept -= 1;
  if (entry.kind === 'change') leaveGap(store, entry);
  if (store.kept === 0 && (store.destroyedEntry !== undefined || store.replacedAfter !== undefined)) {
    session.instances = session.instances.filter((instance) => instance !== store);
    if (session.stores.get(store.id) === store) session.stores.delete(store.id);
  }
}

function leaveGap(store: StoreInstance, change: Change): void {
  const { history } = store;
  const index = countUpTo(history, change.id) - 1;
  const [before, after] = [history[index - 1], history[index + 1]];
  const gap: Gap =
    after?.kind === 'gap' ?
      { ...after, firstDropped: change.id, dropped: after.dropped + 1 }
    : { kind: 'gap', firstDropped: change.id, id: change.id, dropped: 1, time: change.time, state: stateAfterDropping(store, index) };
  if (before?.kind === 'gap') {
    gap.firstDropped = before.firstDropped;
    gap.dropped += before.dropped;
  }
  const start = before?.kind === 'gap' ? index - 1 : index;
  const end = after?.kind === 'gap' ? index + 1 : index;
  history.splice(start, end - start + 1, gap);
  if (start > 0) return;
  history.shift();
  store.base = gap.state;
  store.baseEntry = gap.id;
}

function stateAfterDropping(store: StoreInstance, index: number): JsonValue {
  const { history } = store;
  let previous = index - 1;
  while (previous >= 0 && history[previous]!.kind !== 'gap') previous -= 1;
  return share(previous < 0 ? store.base : (history[previous] as Gap).state, stateAfter(store, index + 1));
}

function share(before: JsonValue, after: JsonValue): JsonValue {
  if (before === null || after === null || typeof before !== 'object' || typeof after !== 'object') return after;
  if (Array.isArray(before) || Array.isArray(after)) {
    if (!Array.isArray(before) || !Array.isArray(after)) return after;
    const items = after.map((item, index) => (index < before.length ? share(before[index]!, item) : item));
    return items.length === before.length && items.every((item, index) => item === before[index]) ? before : items;
  }
  const entries = Object.entries(after).map(([key, value]): [string, JsonValue] => [
    key,
    Object.hasOwn(before, key) ? share(before[key]!, value) : value,
  ]);
  const isSame = entries.length === Object.keys(before).length && entries.every(([key, value]) => Object.hasOwn(before, key) && value === before[key]);
  return isSame ? before : Object.fromEntries(entries);
}

function exportedGaps(store: StoreInstance): ExportedGap[] {
  const gaps: ExportedGap[] = [];
  for (const [index, item] of store.history.entries()) {
    if (item.kind !== 'gap') continue;
    const { firstDropped, id, dropped, time, state } = item;
    gaps.push({ firstDropped, id, dropped, time, patch: diff(stateAfter(store, index), state) });
  }
  return gaps;
}

function instancesNamed(session: Session, name: string): StoreInstance[] {
  return session.instances.filter((instance) => instance.name === name).sort((a, b) => a.createdEntry - b.createdEntry);
}

function instancesDroppedBefore(session: Session, named: StoreInstance[], index: number): number {
  if (session.log.size === session.lastEntryId) return 0;
  return Math.max(0, named[index]!.instance - (named[index - 1]?.instance ?? 0) - 1);
}

function isAliveAt(store: StoreInstance, at: number): boolean {
  return store.createdEntry <= at && at < (store.destroyedEntry ?? Infinity) && at <= (store.replacedAfter ?? Infinity);
}

function countUpTo(items: { id: number }[], id: number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle]!.id <= id) low = middle + 1;
    else high = middle;
  }
  return low;
}

function newestUpTo(session: Session, id: number): number {
  let newest = 0;
  for (const entry of session.log.keys()) {
    if (entry > id) break;
    newest = entry;
  }
  return newest;
}

function firstKnown(session: Session, store: StoreInstance): LogEntry {
  for (const entry of session.log.values()) if (entry.id >= store.baseEntry) return entry;
  throw new Error(`No entry in the log after #${store.baseEntry}`);
}

function stateAt(store: StoreInstance, at: number): JsonValue {
  return stateAfter(store, countUpTo(store.history, at));
}

function stateAfter({ base, history }: StoreInstance, count: number): JsonValue {
  let start = count - 1;
  while (start >= 0 && history[start]!.state === undefined) start -= 1;
  let state = start < 0 ? base : history[start]!.state!;
  for (const item of history.slice(start + 1, count)) state = applyPatch(state, (item as Change).patch);
  return state;
}

function valueAt(state: JsonValue, path: string | undefined, storeId: string): JsonValue {
  if (path === undefined || path === '') return state;
  const reached = reach(state, parseStatePath(path));
  const value = valueReached(reached);
  if (value === undefined) throw new QueryError(`${storeId} has no value at ${path}. ${whereItStops(reached)}`);
  return value;
}

function lookup(state: JsonValue, segments: string[]): JsonValue | undefined {
  return valueReached(reach(state, segments));
}

interface Reached {
  path: string[];
  found: boolean;
  value: JsonValue;
  when?: string;
}

function reach(state: JsonValue, segments: string[]): Reached {
  let value = state;
  for (const [depth, segment] of segments.entries()) {
    const next: JsonValue | undefined =
      Array.isArray(value) ? (isArrayIndex(segment) ? value[Number(segment)] : undefined)
      : value !== null && typeof value === 'object' && Object.hasOwn(value, segment) ? value[segment]
      : undefined;
    if (next === undefined) return { path: segments.slice(0, depth), found: false, value };
    value = next;
  }
  return { path: segments, found: true, value };
}

function valueReached({ found, value }: Reached): JsonValue | undefined {
  return found ? value : undefined;
}

function moreTelling(a: Reached | undefined, b: Reached): Reached {
  if (a === undefined || b.path.length > a.path.length) return b;
  return b.path.length === a.path.length && (a.value === null || b.value !== null) ? b : a;
}

function whereItStops({ path, value, when }: Reached): string {
  const place = path.length === 0 ? 'the state' : `the path stops at ${formatPath(path)}, which`;
  return capitalize(`${when === undefined ? '' : `${when}, `}${place} ${contentsOf(value)}.`);
}

const MAX_KEYS_NAMED = 50;

function contentsOf(value: JsonValue): string {
  if (value === null) return 'is null';
  if (Array.isArray(value)) return `is an array of ${value.length} ${value.length === 1 ? 'element' : 'elements'}`;
  if (typeof value !== 'object') return `is a ${typeof value}`;
  const keys = Object.keys(value);
  if (keys.length === 0) return 'is an empty object';
  const more = keys.length > MAX_KEYS_NAMED ? ` and ${keys.length - MAX_KEYS_NAMED} more` : '';
  return `has the ${keys.length === 1 ? 'key' : 'keys'} ${keys.slice(0, MAX_KEYS_NAMED).map((key) => formatStatePath([key])).join(', ')}${more}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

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

function isCause(value: unknown): value is Cause {
  if (typeof value !== 'object' || value === null) return false;
  const cause = value as { confidence?: unknown; calls?: unknown; candidates?: unknown; withoutPatchState?: unknown };
  switch (cause.confidence) {
    case 'unknown':
      return cause.withoutPatchState === undefined || cause.withoutPatchState === true;
    case 'exact':
    case 'likely':
      return isChain(cause.calls);
    case 'ambiguous':
      return Array.isArray(cause.candidates) && cause.candidates.length >= 2 && cause.candidates.every(isChain);
    default:
      return false;
  }
}

function isGuessedCause(value: unknown): value is GuessedCause {
  return isCause(value) && (value.confidence === 'likely' || value.confidence === 'ambiguous');
}

function isChain(value: unknown): value is Call[] {
  return Array.isArray(value) && value.length > 0 && value.every(isCall);
}

function isCall(value: unknown): value is Call {
  if (!isRecord(value)) return false;
  const kind = value['kind'] as Call['kind'];
  switch (kind) {
    case 'method':
      return isString(value['storeId']) && isString(value['method']) && Array.isArray(value['args']);
    case 'event':
      return isString(value['event']);
    case 'label':
      return isString(value['label']);
    default:
      kind satisfies never;
      return false;
  }
}

function overlaps(a: string[], b: string[]): boolean {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

function compareRecency(a: Session, b: Session): number {
  return (a.lastFocusedAt ?? 0) - (b.lastFocusedAt ?? 0) || a.lastActiveAt - b.lastActiveAt;
}

function timeOf(time: unknown, now: number): number {
  return typeof time === 'number' && Number.isFinite(time) ? time : now;
}

function parseTime(time: string): number {
  const parsed = Date.parse(time);
  if (Number.isNaN(parsed)) throw new QueryError(`since must be an entry id or an ISO time, not ${time}.`);
  return parsed;
}

function formatPath(segments: string[]): string {
  return formatStatePath(segments.map((segment) => (isArrayIndex(segment) ? Number(segment) : segment)));
}
