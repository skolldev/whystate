import { DestroyRef, InjectionToken, inject } from '@angular/core';
import {
  APP_SOCKET_PATH,
  DAEMON_HOST,
  DEFAULT_PORT,
  DEFAULT_SNAPSHOT_EVERY,
  PROTOCOL_VERSION,
  applyPatch,
  type AppMessage,
  type GuessedCause,
  type ChangeMessage,
  type EventDispatch,
  type FocusMessage,
  type HelloMessage,
  type JsonValue,
  type StoreCreatedMessage,
  type StoreDestroyedMessage,
} from '@whystate/protocol';

export interface WhyStateOptions {
  /** The daemon's WebSocket address. Defaults to `ws://127.0.0.1:4747/app`, where `npx whystate` listens. */
  url?: string;
  /**
   * How many changes of a store instance go by between full state snapshots.
   * The changes in between are sent as JSON patches. Defaults to 50.
   */
  snapshotEvery?: number;
}

/**
 * Where `npx whystate` listens by default. A function rather than a constant:
 * esbuild keeps a top-level template string even when nothing uses it, and
 * production bundles must hold no whystate code.
 */
function defaultUrl(): string {
  return `ws://${DAEMON_HOST}:${DEFAULT_PORT}${APP_SOCKET_PATH}`;
}

export const WHYSTATE_OPTIONS = new InjectionToken<WhyStateOptions>('WHYSTATE_OPTIONS');

const SESSION_KEY = 'whystate.sessionId';
/** Where the tab keeps its per-name instance counters, so instance ids continue across reloads. */
const INSTANCES_KEY = 'whystate.instances';
/** How many messages wait for the daemon at most while disconnected (ADR 10). */
const MAX_BUFFERED = 1000;
const MAX_RETRY_DELAY = 10_000;

/** Messages a store sends; the connection adds the session's `hello` itself. */
type StoreMessage = Exclude<AppMessage, HelloMessage>;

/** A store instance that is alive in the app. */
interface LiveStore {
  created: StoreCreatedMessage;
  /** Its state as of the last message written to a socket; undefined until its `store-created` is. */
  sent: JsonValue | undefined;
  /** Its state as of the newest message, written or buffered. */
  latest: JsonValue;
}

/**
 * The app's link to the daemon: one WebSocket per app, bound to this tab's
 * session. Buffers messages while disconnected and reconnects with backoff, so
 * the app and the daemon can start in either order (ADR 10).
 *
 * After a dropped connection it announces every live store instance again
 * (`resumed`), so a daemon that restarted meanwhile can apply the changes made
 * while it was down.
 *
 * Created in an injection context by `provideWhyState()`.
 */
export class WhyStateConnection {
  readonly #options = inject(WHYSTATE_OPTIONS);
  readonly #url = this.#options.url ?? defaultUrl();
  /** See `WhyStateOptions.snapshotEvery`. */
  readonly snapshotEvery = Math.max(1, Math.floor(this.#options.snapshotEvery ?? DEFAULT_SNAPSHOT_EVERY));
  readonly #sessionId = tabSessionId();
  /** One id per page load, which tells the daemon a reload from a reconnect. */
  readonly #pageId = randomId();
  readonly #instances = tabInstanceCounters();
  readonly #live = new Map<string, LiveStore>();
  #buffer: StoreMessage[] = [];
  #socket: WebSocket | undefined;
  #retryDelay = 500;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #route: string | undefined;
  readonly #warnedKeys = new Set<string>();
  #destroyed = false;

  constructor() {
    const stopListening = this.#listenForFocus();
    inject(DestroyRef).onDestroy(() => {
      this.#destroyed = true;
      stopListening();
      clearTimeout(this.#retryTimer);
      this.#socket?.close();
    });
    this.#connect();
  }

  /**
   * Tells the daemon each time the person brings this tab forward: its window
   * gains focus, or its document becomes visible. Returns what stops it.
   * Focus while disconnected isn't buffered: a late one would be stale, and
   * the connection reports focus itself when it opens.
   */
  #listenForFocus(): () => void {
    const window = globalThis.window as Window | undefined;
    const document = globalThis.document as Document | undefined;
    if (!window || !document) return () => undefined;
    const focused = () => {
      if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(focusMessage()));
    };
    const visibilityChanged = () => {
      if (document.visibilityState === 'visible') focused();
    };
    window.addEventListener('focus', focused);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      window.removeEventListener('focus', focused);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }

  /** The next instance number for a store name in this tab: 1, 2, 3…, continuing across reloads. */
  nextInstance(name: string): number {
    const instance = (this.#instances.get(name) ?? 0) + 1;
    this.#instances.set(name, instance);
    try {
      globalThis.sessionStorage?.setItem(INSTANCES_KEY, JSON.stringify(Object.fromEntries(this.#instances)));
    } catch {
      // Storage can be disabled; the session id is then one per page load too, so ids don't collide.
    }
    return instance;
  }

  /** The URL of the app's current route, after redirects. Undefined without the router or before its first navigation. */
  get route(): string | undefined {
    return this.#route;
  }

  /**
   * The router moved to `url`: records the navigation, and the route of every
   * change from now on. `href` is the page's absolute URL after it, if known.
   */
  navigated(url: string, href?: string): void {
    this.#route = url;
    this.#send({ type: 'navigation', url, ...(href === undefined ? {} : { href }), time: Date.now() });
  }

  /** An NgRx event was dispatched: records it, with its guessed origin if any, ahead of the changes its reducers make. */
  dispatched(event: EventDispatch, origin: GuessedCause | undefined): void {
    this.#send({ type: 'event', ...event, ...(origin === undefined ? {} : { cause: origin }), time: Date.now() });
  }

  storeCreated(message: StoreCreatedMessage): void {
    this.#live.set(message.storeId, { created: message, sent: undefined, latest: message.state });
    this.#send(message);
  }

  /** `state` is the store's full state after the change. */
  changed(message: ChangeMessage, state: JsonValue): void {
    const store = this.#live.get(message.storeId);
    if (store) store.latest = state;
    this.#send(message);
  }

  storeDestroyed(message: StoreDestroyedMessage): void {
    this.#live.delete(message.storeId);
    this.#send(message);
  }

  #send(message: StoreMessage): void {
    const socket = this.#socket;
    if (socket?.readyState === WebSocket.OPEN && this.#buffer.length === 0) {
      socket.send(JSON.stringify(message));
      if ('storeId' in message) this.#markSent(this.#live.get(message.storeId));
      return;
    }
    this.#enqueue(message);
  }

  /** Everything reported about `store` has been written to a socket. */
  #markSent(store: LiveStore | undefined): void {
    if (store) store.sent = store.latest;
  }

  /**
   * Buffers a message. When the buffer is full, drops its oldest change and
   * folds it into the buffered announcement of that store, so the changes kept
   * still apply on top of the right state.
   */
  #enqueue(message: StoreMessage): void {
    if (this.#buffer.length >= MAX_BUFFERED) {
      const index = this.#buffer.findIndex((buffered) => buffered.type === 'change');
      const [dropped] = this.#buffer.splice(Math.max(index, 0), 1);
      if (dropped?.type === 'change') {
        const createdAt = this.#buffer.findIndex(
          (buffered) => buffered.type === 'store-created' && buffered.storeId === dropped.storeId,
        );
        const created = this.#buffer[createdAt] as StoreCreatedMessage | undefined;
        if (created && createdAt < index) {
          this.#buffer[createdAt] = { ...created, state: dropped.state ?? applyPatch(created.state, dropped.patch) };
        }
      }
      // With no change buffered, the oldest message went: a buffer full of
      // nothing but store instances created and destroyed loses the oldest.
    }
    this.#buffer.push(message);
  }

  #connect(): void {
    const socket = new WebSocket(this.#url);
    let opened = false;
    this.#socket = socket;
    socket.addEventListener('open', () => {
      opened = true;
      this.#retryDelay = 500;
      const hello: HelloMessage = {
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.#sessionId,
        pageId: this.#pageId,
        url: globalThis.location?.href,
        time: Date.now(),
      };
      socket.send(JSON.stringify(hello));
      // A tab that has focus as it connects is the one the person is using.
      if (globalThis.document?.hasFocus()) socket.send(JSON.stringify(focusMessage()));
      for (const message of this.#buffer) socket.send(JSON.stringify(message));
      this.#buffer = [];
      for (const store of this.#live.values()) this.#markSent(store);
    });
    // A failed connection fires `error` and then `close`; `close` handles both.
    socket.addEventListener('error', () => undefined);
    socket.addEventListener('close', () => {
      if (this.#destroyed) return;
      if (opened) this.#resume();
      this.#warnUnreachable();
      this.#retryTimer = setTimeout(() => this.#connect(), this.#retryDelay);
      this.#retryDelay = Math.min(this.#retryDelay * 2, MAX_RETRY_DELAY);
    });
  }

  /**
   * Puts an announcement of every store instance the daemon heard of in front
   * of the buffer, with the state the daemon last heard, so that the buffered
   * changes still apply if the daemon restarts.
   */
  #resume(): void {
    const announcements: StoreMessage[] = [];
    for (const { created, sent } of this.#live.values()) {
      if (sent !== undefined) announcements.push({ ...created, state: sent, resumed: true });
    }
    const buffered = this.#buffer;
    this.#buffer = [];
    for (const message of [...announcements, ...buffered]) this.#enqueue(message);
  }

  /** Logs `message` as a console warning, once per app for each `key`. */
  warnOnce(key: string, message: string): void {
    if (this.#warnedKeys.has(key)) return;
    this.#warnedKeys.add(key);
    console.warn(message);
  }

  #warnUnreachable(): void {
    this.warnOnce(
      'unreachable',
      `whystate: can't reach the daemon at ${this.#url}. Start it with \`npx whystate\`. Changes are buffered until it connects.`,
    );
  }
}

/** One id per browser tab, kept across reloads in sessionStorage. */
function tabSessionId(): string {
  let id: string | null = null;
  try {
    id = globalThis.sessionStorage?.getItem(SESSION_KEY) ?? null;
  } catch {
    // Storage can be disabled; fall back to an id for this page load.
  }
  if (id) return id;
  id = randomId();
  try {
    globalThis.sessionStorage?.setItem(SESSION_KEY, id);
  } catch {
    // See above.
  }
  return id;
}

/**
 * The tab's instance counters per store name, as the previous page load left
 * them in sessionStorage. Empty for a new tab, or where storage is disabled.
 */
function tabInstanceCounters(): Map<string, number> {
  const counters = new Map<string, number>();
  try {
    const stored: unknown = JSON.parse(globalThis.sessionStorage?.getItem(INSTANCES_KEY) ?? '{}');
    if (typeof stored === 'object' && stored !== null) {
      for (const [name, count] of Object.entries(stored)) {
        if (Number.isSafeInteger(count) && (count as number) > 0) counters.set(name, count as number);
      }
    }
  } catch {
    // Disabled storage, or a value that isn't ours: count from 1.
  }
  return counters;
}

function focusMessage(): FocusMessage {
  return { type: 'focus', time: Date.now() };
}

function randomId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
