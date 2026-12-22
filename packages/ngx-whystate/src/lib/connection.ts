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

function defaultUrl(): string {
  return `ws://${DAEMON_HOST}:${DEFAULT_PORT}${APP_SOCKET_PATH}`;
}

export const WHYSTATE_OPTIONS = new InjectionToken<WhyStateOptions>('WHYSTATE_OPTIONS');

const SESSION_KEY = 'whystate.sessionId';
const INSTANCES_KEY = 'whystate.instances';
const MAX_BUFFERED = 1000;
export const MAX_RETRY_DELAY = 10_000;

type StoreMessage = Exclude<AppMessage, HelloMessage>;

interface LiveStore {
  created: StoreCreatedMessage;
  sent: JsonValue | undefined;
  latest: JsonValue;
}

export class WhyStateConnection {
  readonly #options = inject(WHYSTATE_OPTIONS);
  readonly #url = this.#options.url ?? defaultUrl();
  readonly snapshotEvery = Math.max(1, Math.floor(this.#options.snapshotEvery ?? DEFAULT_SNAPSHOT_EVERY));
  readonly #sessionId = tabSessionId();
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

  nextInstance(name: string): number {
    const instance = (this.#instances.get(name) ?? 0) + 1;
    this.#instances.set(name, instance);
    try {
      globalThis.sessionStorage?.setItem(INSTANCES_KEY, JSON.stringify(Object.fromEntries(this.#instances)));
    } catch {
    }
    return instance;
  }

  get route(): string | undefined {
    return this.#route;
  }

  navigated(url: string, href?: string): void {
    this.#route = url;
    this.#send({ type: 'navigation', url, ...(href === undefined ? {} : { href }), time: Date.now() });
  }

  dispatched(event: EventDispatch, origin: GuessedCause | undefined): void {
    this.#send({ type: 'event', ...event, ...(origin === undefined ? {} : { cause: origin }), time: Date.now() });
  }

  storeCreated(message: StoreCreatedMessage): void {
    this.#live.set(message.storeId, { created: message, sent: undefined, latest: message.state });
    this.#send(message);
  }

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

  #markSent(store: LiveStore | undefined): void {
    if (store) store.sent = store.latest;
  }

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
      if (globalThis.document?.hasFocus()) socket.send(JSON.stringify(focusMessage()));
      for (const message of this.#buffer) socket.send(JSON.stringify(message));
      this.#buffer = [];
      for (const store of this.#live.values()) this.#markSent(store);
    });
    socket.addEventListener('error', () => undefined);
    socket.addEventListener('close', () => {
      if (this.#destroyed) return;
      if (opened) this.#resume();
      this.#warnUnreachable();
      this.#retryTimer = setTimeout(() => this.#connect(), this.#retryDelay);
      this.#retryDelay = Math.min(this.#retryDelay * 2, MAX_RETRY_DELAY);
    });
  }

  #resume(): void {
    const announcements: StoreMessage[] = [];
    for (const { created, sent } of this.#live.values()) {
      if (sent !== undefined) announcements.push({ ...created, state: sent, resumed: true });
    }
    const buffered = this.#buffer;
    this.#buffer = [];
    for (const message of [...announcements, ...buffered]) this.#enqueue(message);
  }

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

function tabSessionId(): string {
  let id: string | null = null;
  try {
    id = globalThis.sessionStorage?.getItem(SESSION_KEY) ?? null;
  } catch {
  }
  if (id) return id;
  id = randomId();
  try {
    globalThis.sessionStorage?.setItem(SESSION_KEY, id);
  } catch {
  }
  return id;
}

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
  }
  return counters;
}

function focusMessage(): FocusMessage {
  return { type: 'focus', time: Date.now() };
}

function randomId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
