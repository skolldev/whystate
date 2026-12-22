import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { APP_SOCKET_PATH, CONFIDENCE_LEVELS, DAEMON_HOST, holdsOmitted, PROTOCOL_VERSION, protocolMismatch, REFUSED_CLOSE_CODE, type AppMessage, type DaemonMessage, type JsonValue } from '@whystate/protocol';
import { fitAnswer, fitError } from './fit.ts';
import { ENTRY_KINDS, QueryError, Sessions, type Condition, type EntryMatch } from './sessions.ts';
import { errorMessage, withNotice, type Health, type QueryRequest, type QueryResponse, type StopResponse } from './daemon-api.ts';
import { versionNotice, WHYSTATE_VERSION } from './version.ts';

export interface RunningDaemon {
  port: number;
  close(): Promise<void>;
}

export async function startDaemon(port: number, maxEntries?: number): Promise<RunningDaemon> {
  const sessions = new Sessions(maxEntries);
  const sockets = new WebSocketServer({ noServer: true });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= new Promise<void>((resolve) => {
      for (const client of sockets.clients) client.terminate();
      server.close(() => resolve());
    }));
  const server = createServer((request, response) => {
    response.once('finish', () => {
      if (closing) setImmediate(() => server.closeIdleConnections());
    });
    handleHttp(sessions, close, request, response).catch((error: unknown) => {
      send(response, 500, { error: errorMessage(error) });
    });
  });

  server.on('upgrade', (request, socket, head) => {
    if (new URL(request.url ?? '/', 'http://localhost').pathname !== APP_SOCKET_PATH) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => acceptApp(sessions, ws));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, DAEMON_HOST, () => resolve());
  });

  return { port: (server.address() as AddressInfo).port, close };
}

function acceptApp(sessions: Sessions, ws: WebSocket): void {
  let sessionId: string | undefined;

  ws.on('message', (data) => {
    try {
      handle(data);
    } catch (error) {
      console.error(`whystate: dropped a message from session ${sessionId ?? '(none yet)'}: ${errorMessage(error)}`);
    }
  });

  const handle = (data: RawData): void => {
    const message = JSON.parse(String(data)) as AppMessage | null;
    if (message === null || typeof message !== 'object' || typeof message.type !== 'string') {
      throw new Error('Messages must be JSON objects with a type');
    }
    if (sessionId === undefined) {
      if (message.type !== 'hello') {
        ws.close(REFUSED_CLOSE_CODE, 'The first message must be hello');
        return;
      }
      if (message.protocolVersion !== PROTOCOL_VERSION) {
        ws.close(REFUSED_CLOSE_CODE, protocolMismatch(message.protocolVersion));
        return;
      }
      if (sessions.isImported(message.sessionId)) {
        ws.close(REFUSED_CLOSE_CODE, `Session ${message.sessionId} is an imported session, which no app can connect to`);
        return;
      }
      if (message.pageId !== undefined && typeof message.pageId !== 'string') {
        throw new Error('A hello\'s pageId must be a string');
      }
      if (message.version !== undefined && typeof message.version !== 'string') {
        throw new Error('A hello\'s version must be a string');
      }
      sessionId = message.sessionId;
      sessions.connect(sessionId, message, Date.now());
      ws.send(JSON.stringify({ type: 'welcome', version: WHYSTATE_VERSION } satisfies DaemonMessage));
      return;
    }
    sessions.record(sessionId, message, Date.now());
  };

  ws.on('close', () => {
    if (sessionId !== undefined) sessions.disconnect(sessionId);
  });
}

async function handleHttp(
  sessions: Sessions,
  close: () => Promise<void>,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname;

  if (request.method === 'GET' && path === '/health') {
    const health: Health = { app: 'whystate', protocolVersion: PROTOCOL_VERSION, version: WHYSTATE_VERSION, pid: process.pid };
    send(response, 200, health);
    return;
  }

  if (isJsonPost(request, path, '/query')) {
    const { tool, args, asker } = JSON.parse(await readBody(request)) as QueryRequest;
    const sessionless = SESSIONLESS_TOOLS.has(tool);
    const reply = (status: number, body: QueryResponse): void => {
      const app = sessionless ? undefined : sessions.connectedAppVersion(args['session']);
      send(response, status, withNotice(body, versionNotice({ port: request.socket.localPort!, daemon: WHYSTATE_VERSION, asker, app })));
    };
    try {
      const result = tool === 'export_session' ? answer(sessions, tool, args) : fitAnswer(answer(sessions, tool, args));
      const notice = sessionless ? undefined : sessions.defaultNotice(optionalString(args, 'session'));
      reply(200, notice === undefined ? { result } : { result, notice });
    } catch (error) {
      if (!(error instanceof QueryError)) {
        reply(500, { error: fitError(internalError(tool, error)) });
        return;
      }
      reply(200, { error: fitError(error.message) });
    }
    return;
  }

  if (isJsonPost(request, path, '/stop')) {
    void close();
    send(response, 200, { stopped: true } satisfies StopResponse);
    return;
  }

  send(response, 404, { error: 'Not found' });
}

function internalError(tool: string, error: unknown): string {
  return `whystate failed while running ${tool}. This is a bug in whystate, not a problem with the inputs, so changing them may not help. Please report it at ${ISSUES_URL} with this detail: internal error: ${errorMessage(error)}`;
}

function isJsonPost(request: IncomingMessage, path: string, expected: string): boolean {
  return request.method === 'POST' && path === expected && request.headers['content-type'] === 'application/json';
}

const ISSUES_URL = 'https://github.com/skolldev/whystate/issues';

const SESSIONLESS_TOOLS = new Set(['list_sessions', 'import_session']);

function answer(sessions: Sessions, tool: string, args: Record<string, unknown>): unknown {
  const session = optionalString(args, 'session');
  switch (tool) {
    case 'list_sessions':
      return sessions.listSessions();
    case 'list_stores':
      return sessions.listStores(session, optionalBoolean(args, 'includeDestroyed') ?? false);
    case 'get_state':
      return sessions.getState(session, requiredString(args, 'store'), optionalString(args, 'path'), optionalInteger(args, 'at'));
    case 'list_entries':
      return sessions.listEntries(session, { ...entryMatch(args), limit: optionalInteger(args, 'limit') });
    case 'summarize_entries':
      return sessions.summarizeEntries(session, entryMatch(args));
    case 'path_history':
      return sessions.pathHistory(session, requiredString(args, 'store'), requiredString(args, 'path'), {
        since: optionalSince(args),
        limit: optionalInteger(args, 'limit'),
      });
    case 'find_first':
      return sessions.findFirst(
        session,
        requiredString(args, 'store'),
        requiredString(args, 'path'),
        condition(args),
        optionalSince(args),
      );
    case 'diff':
      return sessions.diff(
        session,
        requiredString(args, 'store'),
        requiredInteger(args, 'from'),
        optionalInteger(args, 'to'),
        optionalString(args, 'path'),
      );
    case 'get_entry':
      return sessions.getEntry(session, requiredInteger(args, 'id'));
    case 'export_session':
      return sessions.exportSession(session, Date.now());
    case 'import_session':
      return sessions.importSession(args['export']);
    default:
      throw new QueryError(`Unknown tool ${tool}`);
  }
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = optionalString(args, key);
  if (value === undefined) throw new QueryError(`${key} is required`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new QueryError(`${key} must be a string`);
  return value;
}

function requiredInteger(args: Record<string, unknown>, key: string): number {
  const value = optionalInteger(args, key);
  if (value === undefined) throw new QueryError(`${key} is required`);
  return value;
}

function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) throw new QueryError(`${key} must be a positive integer`);
  return value as number;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new QueryError(`${key} must be true or false`);
  return value;
}

function condition(args: Record<string, unknown>): Condition {
  const matches = optionalString(args, 'matches');
  if (matches !== undefined) return { matches };
  if (Object.hasOwn(args, 'equals') && args['equals'] !== undefined) {
    if (holdsOmitted(args['equals'])) {
      throw new QueryError(
        'equals holds an Omitted marker, which stands for a value left out of an answer for size: no value in the log equals it. Pass the value itself, as get_state with the marker\'s path returns it.',
      );
    }
    return { equals: args['equals'] as JsonValue };
  }
  throw new QueryError(
    'Pass equals or matches: equals for the value to look for, such as `equals: 7`, or `equals: null` to look for null; matches for a regular expression a string must match, such as `matches: "^Ro"`.',
  );
}

function entryMatch(args: Record<string, unknown>): EntryMatch {
  return {
    store: optionalString(args, 'store'),
    cause: optionalString(args, 'cause'),
    path: optionalString(args, 'path'),
    confidence: optionalList(args, 'confidence', CONFIDENCE_LEVELS),
    kind: optionalList(args, 'kind', ENTRY_KINDS),
    excludeStore: optionalList(args, 'excludeStore'),
    since: optionalSince(args),
  };
}

function optionalList<Value extends string>(args: Record<string, unknown>, key: string, allowed?: readonly Value[]): Value[] | undefined {
  const value = args[key];
  if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) return undefined;
  if (allowed === undefined) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) throw new QueryError(`${key} must be a list of strings`);
    return value as Value[];
  }
  if (!Array.isArray(value) || !value.every((item) => allowed.includes(item as Value))) {
    throw new QueryError(`${key} must be a list of ${allowed.join(', ')}`);
  }
  return value as Value[];
}

function optionalSince(args: Record<string, unknown>): number | string | undefined {
  const given = args['since'];
  const since = typeof given === 'string' && /^\d+$/.test(given) ? Number(given) : given;
  if (since === undefined || since === null || typeof since === 'string') return since ?? undefined;
  if (!Number.isInteger(since) || (since as number) < 0) throw new QueryError('since must be an entry id, 0, or an ISO time');
  return since as number;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
