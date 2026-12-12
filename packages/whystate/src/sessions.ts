import {
  applyPatch,
  formatStatePath,
  parsePointer,
  parseStatePath,
  type AppMessage,
  type ChangeMessage,
  type JsonPatch,
  type JsonValue,
} from '@whystate/protocol';

/** A query an agent made that can't be answered, e.g. an unknown session. Shown to the agent as is. */
export class QueryError extends Error {}

interface Session {
  id: string;
  url: string | undefined;
  firstSeenAt: number;
  lastActiveAt: number;
  /** Open sockets bound to this session. A reloading tab briefly has two. */
  sockets: number;
  /** The current instance for each store id. A reloaded tab replaces them. */
  stores: Map<string, StoreInstance>;
  /** Every instance the log may still need, including ones a reload replaced. */
  instances: StoreInstance[];
  /** The event log: the newest `maxChanges` changes, oldest first, with consecutive ids. */
  log: Change[];
  /** The id of the newest change ever recorded; 0 before the first. */
  lastChangeId: number;
}

interface StoreInstance {
  id: string;
  name: string;
  instance: number;
  createdAt: number;
  destroyedAt: number | undefined;
  /** The newest change id when the instance was destroyed. */
  destroyedAfter: number | undefined;
  state: JsonValue;
  /** The newest change id when the instance was created: it exists from the next change on. */
  createdAfter: number;
  /** The newest change id when a reload replaced the instance; undefined while it is current. */
  replacedAfter: number | undefined;
  /** Its state just before its oldest change still in the log. Advances as the cap drops changes. */
  base: JsonValue;
}

/** One recorded change: a `patchState` on a store instance. */
interface Change {
  id: number;
  store: StoreInstance;
  time: number;
  patch: JsonPatch;
  /** The full state after the change, on the app's periodic snapshots. */
  state: JsonValue | undefined;
  stack: string;
}

/** How many changes a session's log keeps by default (ADR 6). */
export const DEFAULT_MAX_CHANGES = 10_000;

/**
 * Everything the daemon knows, per session (browser tab): its store instances,
 * their current state and the event log of their changes, kept in memory across
 * app reloads, plus the queries the MCP tools answer from it.
 */
export class Sessions {
  readonly #sessions = new Map<string, Session>();
  readonly #maxChanges: number;

  constructor(maxChanges = DEFAULT_MAX_CHANGES) {
    this.#maxChanges = maxChanges;
  }

  /** An app socket said hello. Reconnecting with a known id continues that session. */
  connect(sessionId: string, url: string | undefined, now: number): void {
    const session = this.#sessions.get(sessionId) ?? this.#create(sessionId, now);
    session.sockets += 1;
    session.url = url ?? session.url;
    session.lastActiveAt = now;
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
        // A reloaded tab reuses instance ids; the new instance replaces the old
        // one, which the log keeps for `at` queries until its changes are dropped.
        const replaced = session.stores.get(message.storeId);
        if (replaced) replaced.replacedAfter = session.lastChangeId;
        const store: StoreInstance = {
          id: message.storeId,
          name: message.name,
          instance: message.instance,
          createdAt: message.time,
          destroyedAt: undefined,
          destroyedAfter: undefined,
          state: message.state,
          createdAfter: session.lastChangeId,
          replacedAfter: undefined,
          base: message.state,
        };
        session.stores.set(message.storeId, store);
        session.instances.push(store);
        this.#prune(session);
        break;
      }
      case 'store-destroyed': {
        const store = session.stores.get(message.storeId);
        if (store) {
          store.destroyedAt = message.time;
          store.destroyedAfter = session.lastChangeId;
        }
        break;
      }
      case 'change':
        this.#recordChange(session, message, now);
        break;
    }
  }

  #recordChange(session: Session, message: ChangeMessage, now: number): void {
    const store = session.stores.get(message.storeId);
    if (!store) throw new Error(`Change for unknown store ${message.storeId}`);
    if (!isPatch(message.patch)) throw new Error('A change must carry a JSON patch');
    // A snapshot also repairs the state if a patch was lost on the way.
    store.state = message.state ?? applyPatch(store.state, message.patch);
    session.lastChangeId += 1;
    session.log.push({
      id: session.lastChangeId,
      store,
      time: Number.isFinite(message.time) ? message.time : now,
      patch: message.patch,
      state: message.state,
      stack: typeof message.stack === 'string' ? message.stack : '',
    });
    while (session.log.length > this.#maxChanges) {
      const dropped = session.log.shift()!;
      dropped.store.base = dropped.state ?? applyPatch(dropped.store.base, dropped.patch);
    }
    this.#prune(session);
  }

  /** Forgets replaced instances that ended before the oldest change in the log. */
  #prune(session: Session): void {
    const oldest = firstRetainedId(session);
    session.instances = session.instances.filter(
      (store) => store.replacedAfter === undefined || store.replacedAfter >= oldest,
    );
  }

  listSessions() {
    const latest = this.#mostRecentlyActive();
    return [...this.#sessions.values()]
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .map((session) => ({
        id: session.id,
        url: session.url ?? null,
        connected: session.sockets > 0,
        mostRecentlyActive: session === latest,
        firstSeenAt: new Date(session.firstSeenAt).toISOString(),
        lastActiveAt: new Date(session.lastActiveAt).toISOString(),
      }));
  }

  /** The store instances of a session, in creation order. */
  listStores(sessionId: string | undefined) {
    return [...this.#session(sessionId).stores.values()].map((store) => ({
      store: store.id,
      name: store.name,
      instance: store.instance,
      alive: store.destroyedAt === undefined,
      createdAt: new Date(store.createdAt).toISOString(),
      destroyedAt: store.destroyedAt === undefined ? null : new Date(store.destroyedAt).toISOString(),
    }));
  }

  /**
   * The state of a store instance, or the value at `path` in it: the current
   * state, or the state as of change `at` (after it was applied).
   */
  getState(sessionId: string | undefined, store: string, path: string | undefined, at: number | undefined): JsonValue {
    const session = this.#session(sessionId);
    if (at === undefined) {
      const target = this.#store(session, store, [...session.stores.values()], {
        isAlive: (instance) => instance.destroyedAt === undefined,
        errorSuffix: '',
      });
      return valueAt(target.state, path, target.id);
    }
    this.#checkRetained(session, at);
    const existing = session.instances.filter(
      (instance) => instance.createdAfter < at && (instance.replacedAfter === undefined || at <= instance.replacedAfter),
    );
    const target = this.#store(session, store, existing, {
      isAlive: (instance) => instance.destroyedAfter === undefined || at <= instance.destroyedAfter,
      errorSuffix: ` at change #${at}`,
    });
    return valueAt(stateAt(session, target, at), path, target.id);
  }

  /**
   * The changes in a session's log, oldest first, filtered. With `since`, the
   * first `limit` changes after it; without, the newest `limit`.
   */
  listChanges(sessionId: string | undefined, filter: ChangeFilter) {
    const session = this.#session(sessionId);
    const path = filter.path === undefined ? undefined : parseStatePath(filter.path);
    const since = filter.since;
    const sinceTime = typeof since === 'string' ? parseTime(since) : undefined;
    const matches = session.log.filter(
      (change) =>
        (filter.store === undefined || change.store.id === filter.store || change.store.name === filter.store) &&
        (path === undefined || change.patch.some((operation) => overlaps(parsePointer(operation.path), path))) &&
        (since === undefined || (typeof since === 'number' ? change.id > since : change.time >= sinceTime!)),
    );
    const limit = filter.limit ?? DEFAULT_LIST_LIMIT;
    const page = since === undefined ? matches.slice(-limit) : matches.slice(0, limit);
    return page.map((change) => ({
      ...summarize(change),
      paths: change.patch.map((operation) => formatPath(parsePointer(operation.path))),
    }));
  }

  /** One change in full: what it changed (with the values before and after), its cause and its stack trace. */
  getChange(sessionId: string | undefined, id: number) {
    const session = this.#session(sessionId);
    this.#checkRetained(session, id);
    const change = session.log[id - firstRetainedId(session)]!;
    const before = stateAt(session, change.store, id - 1);
    return {
      ...summarize(change),
      diff: change.patch.map((operation) => {
        const segments = parsePointer(operation.path);
        return {
          op: operation.op,
          path: formatPath(segments),
          ...(operation.op === 'add' ? {} : { before: lookup(before, segments) ?? null }),
          ...(operation.op === 'remove' ? {} : { after: operation.value }),
        };
      }),
      stack: change.stack,
    };
  }

  /** Throws unless change `id` was recorded and is still in the log. */
  #checkRetained(session: Session, id: number): void {
    if (!Number.isInteger(id) || id < 1 || id > session.lastChangeId) {
      throw new QueryError(
        `No change #${id} in session ${session.id}. ${session.lastChangeId === 0 ? 'It has no changes yet.' : `The newest is #${session.lastChangeId}.`}`,
      );
    }
    const oldest = firstRetainedId(session);
    if (id < oldest) {
      throw new QueryError(
        `Change #${id} is no longer in the log, which keeps the last ${this.#maxChanges} changes. The oldest is #${oldest}.`,
      );
    }
  }

  /**
   * A store instance by id (`cart#2`) or by name (`cart`), among `candidates`.
   * A name picks the one live instance, or the newest instance if none is alive.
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
    if (named.length === 0) {
      throw new QueryError(`No store ${ref} in session ${session.id}${errorSuffix}. list_stores shows the known ones.`);
    }
    const alive = named.filter(isAlive);
    if (alive.length > 1) {
      throw new QueryError(`${ref} has ${alive.length} live instances: ${alive.map((store) => store.id).join(', ')}. Pass one of these ids.`);
    }
    return alive[0] ?? named.reduce((newest, store) => (store.createdAt >= newest.createdAt ? store : newest));
  }

  /** The session with the given id, or the most recently active one. */
  #session(sessionId: string | undefined): Session {
    if (sessionId !== undefined) {
      const session = this.#sessions.get(sessionId);
      if (!session) throw new QueryError(`No session ${sessionId}. list_sessions shows the known ones.`);
      return session;
    }
    const latest = this.#mostRecentlyActive();
    if (!latest) {
      throw new QueryError(
        'No app has connected yet. Is the app running in dev mode, with provideWhyState() in its config?',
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
      sockets: 0,
      stores: new Map(),
      instances: [],
      log: [],
      lastChangeId: 0,
    };
    this.#sessions.set(id, session);
    return session;
  }

  #mostRecentlyActive(): Session | undefined {
    let latest: Session | undefined;
    for (const session of this.#sessions.values()) {
      if (!latest || session.lastActiveAt >= latest.lastActiveAt) latest = session;
    }
    return latest;
  }
}

export interface ChangeFilter {
  /** A store instance id (`cart#2`) or a store name (`cart`, all its instances). */
  store?: string;
  /** Changes that touched this path, a parent of it or a child of it. */
  path?: string;
  /** Changes after this change id, or at or after this ISO time. */
  since?: number | string;
  limit?: number;
}

const DEFAULT_LIST_LIMIT = 50;

/** Causes come with method wrapping; until then every change's cause is unknown. */
const UNKNOWN_CAUSE = { confidence: 'unknown' } as const;

/** What `list_changes` and `get_change` both say about a change. */
function summarize(change: Change) {
  return {
    id: change.id,
    store: change.store.id,
    time: new Date(change.time).toISOString(),
    cause: UNKNOWN_CAUSE,
  };
}

/** The id of the oldest change in the log, or of the next one if the log is empty. */
function firstRetainedId(session: Session): number {
  return session.log[0]?.id ?? session.lastChangeId + 1;
}

/**
 * The state of `store` as of change `at` (after it): from the newest snapshot
 * of that store at or before `at` still in the log, or from its base, with the
 * patches since applied. `at` must be no older than the change before the
 * oldest one in the log.
 */
function stateAt(session: Session, store: StoreInstance, at: number): JsonValue {
  const end = at - firstRetainedId(session);
  let start = end;
  while (start >= 0 && !(session.log[start]!.store === store && session.log[start]!.state !== undefined)) start -= 1;
  let state = start >= 0 ? session.log[start]!.state! : store.base;
  for (let index = start + 1; index <= end; index += 1) {
    const change = session.log[index]!;
    if (change.store === store) state = applyPatch(state, change.patch);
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
      Array.isArray(value) ? value[Number(segment)]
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

/** Whether one path is the other or contains it. */
function overlaps(a: string[], b: string[]): boolean {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

function parseTime(time: string): number {
  const parsed = Date.parse(time);
  if (Number.isNaN(parsed)) throw new QueryError(`since must be a change id or an ISO time, not ${time}.`);
  return parsed;
}

/** Writes `['items', '0', 'name']` as `items[0].name`, the form `get_state` takes. */
function formatPath(segments: string[]): string {
  return formatStatePath(segments.map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment)));
}
