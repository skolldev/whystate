import { DestroyRef, InjectionToken, inject } from '@angular/core';
import {
  APP_SOCKET_PATH,
  DAEMON_HOST,
  DEFAULT_PORT,
  DEFAULT_SNAPSHOT_EVERY,
  PROTOCOL_VERSION,
  type AppMessage,
  type HelloMessage,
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

/** Where `npx whystate` listens by default. */
export const DEFAULT_URL = `ws://${DAEMON_HOST}:${DEFAULT_PORT}${APP_SOCKET_PATH}`;

export const WHYSTATE_OPTIONS = new InjectionToken<WhyStateOptions>('WHYSTATE_OPTIONS');

const SESSION_KEY = 'whystate.sessionId';
const MAX_BUFFERED = 1000;
const MAX_RETRY_DELAY = 10_000;

/** Messages a store sends; the connection adds the session's `hello` itself. */
export type StoreMessage = Exclude<AppMessage, HelloMessage>;

/**
 * The app's link to the daemon: one WebSocket per app, bound to this tab's
 * session. Buffers messages while disconnected and reconnects with backoff, so
 * the app and the daemon can start in either order (ADR 10).
 *
 * Created in an injection context by `provideWhyState()`.
 */
export class WhyStateConnection {
  readonly #options = inject(WHYSTATE_OPTIONS);
  readonly #url = this.#options.url ?? DEFAULT_URL;
  /** See `WhyStateOptions.snapshotEvery`. */
  readonly snapshotEvery = Math.max(1, Math.floor(this.#options.snapshotEvery ?? DEFAULT_SNAPSHOT_EVERY));
  readonly #sessionId = tabSessionId();
  readonly #instances = new Map<string, number>();
  readonly #buffer: StoreMessage[] = [];
  #socket: WebSocket | undefined;
  #retryDelay = 500;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #route: string | undefined;
  #warned = false;
  readonly #warnedKeys = new Set<string>();
  #destroyed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.#destroyed = true;
      clearTimeout(this.#retryTimer);
      this.#socket?.close();
    });
    this.#connect();
  }

  /** The next instance number for a store name: 1, 2, 3… */
  nextInstance(name: string): number {
    const instance = (this.#instances.get(name) ?? 0) + 1;
    this.#instances.set(name, instance);
    return instance;
  }

  /** The URL of the app's current route, after redirects. Undefined without the router or before its first navigation. */
  get route(): string | undefined {
    return this.#route;
  }

  /** The router moved to `url`: records the navigation, and the route of every change from now on. */
  navigated(url: string): void {
    this.#route = url;
    this.send({ type: 'navigation', url, time: Date.now() });
  }

  send(message: StoreMessage): void {
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(JSON.stringify(message));
      return;
    }
    if (this.#buffer.length >= MAX_BUFFERED) this.#buffer.shift();
    this.#buffer.push(message);
  }

  #connect(): void {
    const socket = new WebSocket(this.#url);
    this.#socket = socket;
    socket.addEventListener('open', () => {
      this.#retryDelay = 500;
      const hello: HelloMessage = {
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.#sessionId,
        url: globalThis.location?.href,
        time: Date.now(),
      };
      socket.send(JSON.stringify(hello));
      for (const message of this.#buffer.splice(0)) socket.send(JSON.stringify(message));
    });
    // A failed connection fires `error` and then `close`; `close` handles both.
    socket.addEventListener('error', () => undefined);
    socket.addEventListener('close', () => {
      if (this.#destroyed) return;
      this.#warnUnreachable();
      this.#retryTimer = setTimeout(() => this.#connect(), this.#retryDelay);
      this.#retryDelay = Math.min(this.#retryDelay * 2, MAX_RETRY_DELAY);
    });
  }

  /** Logs `message` as a console warning, once per app for each `key`. */
  warnOnce(key: string, message: string): void {
    if (this.#warnedKeys.has(key)) return;
    this.#warnedKeys.add(key);
    console.warn(message);
  }

  #warnUnreachable(): void {
    if (this.#warned) return;
    this.#warned = true;
    console.warn(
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
  id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  try {
    globalThis.sessionStorage?.setItem(SESSION_KEY, id);
  } catch {
    // See above.
  }
  return id;
}
