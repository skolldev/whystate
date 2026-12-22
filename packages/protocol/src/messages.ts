import type { JsonPatch, JsonValue } from './json-patch.ts';

export const PROTOCOL_VERSION = 5;

export const DAEMON_HOST = '127.0.0.1';

export const DEFAULT_PORT = 4747;

export const APP_SOCKET_PATH = '/app';

export const REFUSED_CLOSE_CODE = 1008;

export function protocolMismatch(appProtocol: unknown): string {
  return `Protocol version ${String(appProtocol)} is not supported; this daemon speaks ${PROTOCOL_VERSION}`;
}

export function daemonProtocolIn(refusal: string): number | undefined {
  const match = /^Protocol version .* is not supported; this daemon speaks (\d+)$/.exec(refusal);
  return match ? Number(match[1]) : undefined;
}

export function isOlderVersion(version: string, other: string): boolean {
  const parts = version.split('.').map(Number);
  const otherParts = other.split('.').map(Number);
  const differing = parts.findIndex((part, index) => part !== otherParts[index]);
  return differing !== -1 && parts[differing]! < (otherParts[differing] ?? 0);
}

export interface WelcomeMessage {
  type: 'welcome';
  version: string;
}

export type DaemonMessage = WelcomeMessage;

export interface HelloMessage {
  type: 'hello';
  protocolVersion: number;
  version?: string;
  sessionId: string;
  pageId?: string;
  url?: string;
  time: number;
}

export interface StoreCreatedMessage {
  type: 'store-created';
  storeId: string;
  name: string;
  instance: number;
  component?: string;
  state: JsonValue;
  time: number;
  resumed?: boolean;
}

export interface StoreDestroyedMessage {
  type: 'store-destroyed';
  storeId: string;
  time: number;
}

export interface ChangeMessage {
  type: 'change';
  storeId: string;
  patch: JsonPatch;
  state?: JsonValue;
  stack: string;
  route?: string;
  cause: Cause;
  time: number;
}

export interface NavigationMessage {
  type: 'navigation';
  url: string;
  href?: string;
  time: number;
}

export interface FocusMessage {
  type: 'focus';
  time: number;
}

export interface EventMessage extends EventDispatch {
  type: 'event';
  cause?: GuessedCause;
  time: number;
}

export type Cause =
  | { confidence: 'exact'; calls: Call[] }
  | { confidence: 'likely'; calls: Call[] }
  | { confidence: 'ambiguous'; candidates: Call[][] }
  | { confidence: 'unknown' };

export type GuessedCause = Extract<Cause, { confidence: 'likely' | 'ambiguous' }>;

export const CONFIDENCE_LEVELS = ['exact', 'likely', 'ambiguous', 'unknown'] as const satisfies readonly Cause['confidence'][];
true satisfies Exclude<Cause['confidence'], (typeof CONFIDENCE_LEVELS)[number]> extends never ? true : false;

export const CAUSE_GUIDE =
  'A cause has a confidence: `exact` when the change was made synchronously inside a store method, by a `withReducer` handler of an NgRx event, by a `withEventHandlers` handler of one, or inside `causedBy`, ' +
  'with the chain of method calls, dispatched events and labels that led to it, outermost first, across stores, each method call as its store\'s name and the method (`cart.checkout`; the call\'s store instance is in get_entry\'s `calls`) ' +
  '(`cart.checkout > catalog.recordSale`, or `cart.checkout > [Order] placed` for a reducer or handler of the event `[Order] placed` that `cart.checkout` dispatched; ' +
  'an event a handler emits, or a service dispatches synchronously in reaction, comes after the event it reacts to: `[Clock] ticked > [Fleet] arrived`); ' +
  '`likely` when it was made later, after an `await` or inside an `rxMethod` pipeline, while exactly one async method of that store instance was still running, ' +
  'with the chain that started that method (a guess: the change came from no method directly); ' +
  '`ambiguous` when several were running, with each candidate\'s chain and no way to tell which one made the change; ' +
  'an event dispatched outside any method or event, such as from an `rxMethod` callback or after an `await`, while async methods of any store were running, gets them as its guessed origin, ' +
  '`likely` with one (`contracts.commitPlan`) or `ambiguous` with several, and the changes made while it is dispatched or delivered, by its reducers and handlers and the events they emit, get the same confidence, with the event after each candidate\'s chain (`likely`, `contracts.commitPlan > [Contracts] planCommitted`); ' +
  'an async method called then keeps that guess for its later changes, with one candidate per chain of the origin. ' +
  '`unknown` when it was made outside any method with none running, ' +
  'or when the state changed without a `patchState` at all, such as `withLinkedState` following another store\'s state: such a change is recorded on its own soon after, whatever method is running, and a `patchState` made before then includes it in its own change. ' +
  'A chain can also hold a label the app put on work no method call explains, with `causedBy(label, fn)` (such as a timer or a DOM listener): it is a link like a method call, so a change made synchronously inside it is `exact` (`telemetry sampler > fleet.applyTelemetry`), but a `patchState` made or an event dispatched directly inside it, outside any method or event, while async methods of that store instance (for an event, of any store) were already running is still `likely` or `ambiguous`, with the label after each candidate\'s chain (`fleet.refuel > Api`); what `fn` itself does later, after an `await` or on a timer, does not carry the label, but an async method called inside it does, as the start of that method\'s chain (`likely`, `telemetry sampler > fleet.load`). ' +
  'An async method is one that returned a promise, running until it settles, or an `rxMethod` call with a plain value, running until the work it started then completes, errors or is cancelled. ' +
  'Work an `rxMethod` starts later (after `debounceTime`, queued by `concatMap`, or from a signal or observable input) belongs to no running call, so its changes are `unknown`.';

export const CAUSE_GUIDE_POINTER =
  "A cause's `confidence` is `exact`, `likely`, `ambiguous` or `unknown`, as get_entry's description explains.";

export type Call = MethodCall | EventDispatch | CauseLabel;

export interface MethodCall {
  storeId: string;
  method: string;
  args: JsonValue[];
}

export interface EventDispatch {
  event: string;
  payload?: JsonValue;
}

export interface CauseLabel {
  label: string;
}

export const DEFAULT_SNAPSHOT_EVERY = 50;

export type AppMessage =
  | HelloMessage
  | StoreCreatedMessage
  | StoreDestroyedMessage
  | ChangeMessage
  | NavigationMessage
  | FocusMessage
  | EventMessage;

export function storeId(name: string, instance: number): string {
  return `${name}#${instance}`;
}

export function storeNameOf(id: string): string {
  const hash = id.lastIndexOf('#');
  return hash === -1 ? id : id.slice(0, hash);
}
