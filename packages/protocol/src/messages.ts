import type { JsonPatch, JsonValue } from './json-patch.ts';

export const PROTOCOL_VERSION = 6;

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
  pageId: string;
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

export interface EventMessage extends Omit<EventDispatch, 'kind'> {
  type: 'event';
  cause?: GuessedCause;
  time: number;
}

export type Cause =
  | { confidence: 'exact'; calls: Call[] }
  | { confidence: 'likely'; calls: Call[] }
  | { confidence: 'ambiguous'; candidates: Call[][] }
  | { confidence: 'unknown'; withoutPatchState?: true };

export type GuessedCause = Extract<Cause, { confidence: 'likely' | 'ambiguous' }>;

export const CONFIDENCE_LEVELS = ['exact', 'likely', 'ambiguous', 'unknown'] as const satisfies readonly Cause['confidence'][];
true satisfies Exclude<Cause['confidence'], (typeof CONFIDENCE_LEVELS)[number]> extends never ? true : false;

export type Call = MethodCall | EventDispatch | CauseLabel;

export interface MethodCall {
  kind: 'method';
  storeId: string;
  method: string;
  args: JsonValue[];
}

export interface EventDispatch {
  kind: 'event';
  event: string;
  payload?: JsonValue;
}

export interface CauseLabel {
  kind: 'label';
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
