import { applyPatch, type AppMessage, type JsonValue } from '@whystate/protocol';

/** A query an agent made that can't be answered, e.g. an unknown session. Shown to the agent as is. */
export class QueryError extends Error {}

interface Session {
  id: string;
  url: string | undefined;
  firstSeenAt: number;
  lastActiveAt: number;
  /** Open sockets bound to this session. A reloading tab briefly has two. */
  sockets: number;
  stores: Map<string, StoreInstance>;
}

interface StoreInstance {
  id: string;
  name: string;
  instance: number;
  createdAt: number;
  destroyedAt: number | undefined;
  state: JsonValue;
}

/**
 * Everything the daemon knows, per session (browser tab): its store instances
 * and their current state, kept in memory across app reloads, plus the queries
 * the MCP tools answer from it. The event log itself comes with `list_changes`.
 */
export class Sessions {
  readonly #sessions = new Map<string, Session>();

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
      case 'store-created':
        // A reloaded tab reuses instance ids; the new instance replaces the old one.
        session.stores.set(message.storeId, {
          id: message.storeId,
          name: message.name,
          instance: message.instance,
          createdAt: message.time,
          destroyedAt: undefined,
          state: message.state,
        });
        break;
      case 'store-destroyed': {
        const store = session.stores.get(message.storeId);
        if (store) store.destroyedAt = message.time;
        break;
      }
      case 'change': {
        const store = session.stores.get(message.storeId);
        if (store) store.state = applyPatch(store.state, message.patch);
        break;
      }
    }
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

  /** The current state of a store instance, or the value at `path` in it. */
  getState(sessionId: string | undefined, store: string, path: string | undefined): JsonValue {
    const target = this.#store(this.#session(sessionId), store);
    if (path === undefined || path === '') return target.state;
    let value: JsonValue | undefined = target.state;
    for (const segment of parsePath(path)) {
      value =
        Array.isArray(value) ? value[Number(segment)]
        : value !== null && typeof value === 'object' && Object.hasOwn(value, segment) ? value[segment]
        : undefined;
      if (value === undefined) throw new QueryError(`${target.id} has no value at ${path}.`);
    }
    return value;
  }

  /**
   * A store instance by id (`cart#2`) or by name (`cart`). A name picks the one
   * live instance, or the newest instance if none is alive.
   */
  #store(session: Session, ref: string): StoreInstance {
    const byId = session.stores.get(ref);
    if (byId) return byId;
    const named = [...session.stores.values()].filter((store) => store.name === ref);
    if (named.length === 0) throw new QueryError(`No store ${ref} in session ${session.id}. list_stores shows the known ones.`);
    const alive = named.filter((store) => store.destroyedAt === undefined);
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

/** Splits `items[0].name` or `items.0.name` into `['items', '0', 'name']`. */
function parsePath(path: string): string[] {
  return path
    .replaceAll(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((segment) => segment !== '');
}
