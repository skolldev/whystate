import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { APP_SOCKET_PATH, CONFIDENCE_LEVELS, DAEMON_HOST, PROTOCOL_VERSION, type AppMessage, type JsonValue } from '@whystate/protocol';
import { ENTRY_KINDS, QueryError, Sessions, type Condition, type EntryMatch } from './sessions.ts';
import { errorMessage, type Health, type QueryRequest, type QueryResponse, type StopResponse } from './daemon-api.ts';

export interface RunningDaemon {
  port: number;
  /** Closes the daemon's sockets: apps fall back to buffering and reconnecting (ADR 10). A `POST /stop` request does the same. */
  close(): Promise<void>;
}

/**
 * Starts the daemon on `port` (0 picks a free one), keeping the last
 * `maxEntries` log entries per session. Rejects if the port is taken.
 */
export async function startDaemon(port: number, maxEntries?: number): Promise<RunningDaemon> {
  const sessions = new Sessions(maxEntries);
  const sockets = new WebSocketServer({ noServer: true });
  let closing: Promise<void> | undefined;
  // server.close stops listening at once, then waits for open requests, such as a stop request, to finish.
  const close = (): Promise<void> =>
    (closing ??= new Promise<void>((resolve) => {
      for (const client of sockets.clients) client.terminate();
      server.close(() => resolve());
    }));
  const server = createServer((request, response) => {
    // server.close only closes connections idle at the time. Once closing, close each one as its answer
    // finishes, so a keep-alive connection, such as an MCP process's, can't keep the process running.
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

  // One bad message must never take the daemon down: drop it and keep going.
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
        ws.close(1008, 'The first message must be hello');
        return;
      }
      if (message.protocolVersion !== PROTOCOL_VERSION) {
        ws.close(1008, `Protocol version ${message.protocolVersion} is not supported; this daemon speaks ${PROTOCOL_VERSION}`);
        return;
      }
      if (sessions.isImported(message.sessionId)) {
        ws.close(1008, `Session ${message.sessionId} is an imported session, which no app can connect to`);
        return;
      }
      if (message.pageId !== undefined && typeof message.pageId !== 'string') {
        throw new Error('A hello\'s pageId must be a string');
      }
      sessionId = message.sessionId;
      sessions.connect(sessionId, message, Date.now());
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
    const health: Health = { app: 'whystate', protocolVersion: PROTOCOL_VERSION, pid: process.pid };
    send(response, 200, health);
    return;
  }

  if (isJsonPost(request, path, '/query')) {
    const { tool, args } = JSON.parse(await readBody(request)) as QueryRequest;
    try {
      const result = answer(sessions, tool, args);
      const notice = SESSIONLESS_TOOLS.has(tool) ? undefined : sessions.defaultNotice(optionalString(args, 'session'));
      send(response, 200, (notice === undefined ? { result } : { result, notice }) satisfies QueryResponse);
    } catch (error) {
      if (!(error instanceof QueryError)) throw error;
      send(response, 200, { error: error.message } satisfies QueryResponse);
    }
    return;
  }

  // `whystate stop`. The port is free once the answer arrives: close() stops listening before it is sent.
  if (isJsonPost(request, path, '/stop')) {
    void close();
    send(response, 200, { stopped: true } satisfies StopResponse);
    return;
  }

  send(response, 404, { error: 'Not found' });
}

/**
 * Requiring a JSON content type forces a CORS preflight, which we never answer,
 * so web pages open in the browser can't query or stop the daemon.
 */
function isJsonPost(request: IncomingMessage, path: string, expected: string): boolean {
  return request.method === 'POST' && path === expected && request.headers['content-type'] === 'application/json';
}

/** The tools that don't answer from a session, so never say which one answered. */
const SESSIONLESS_TOOLS = new Set(['list_sessions', 'import_session']);

function answer(sessions: Sessions, tool: string, args: Record<string, unknown>): unknown {
  const session = optionalString(args, 'session');
  switch (tool) {
    case 'list_sessions':
      return sessions.listSessions();
    case 'list_stores':
      return sessions.listStores(session);
    case 'get_state':
      return sessions.getState(session, requiredString(args, 'store'), optionalString(args, 'path'), optionalInteger(args, 'at'));
    case 'list_changes':
      return sessions.listEntries(session, { ...entryMatch(args), limit: optionalInteger(args, 'limit') });
    case 'summarize_changes':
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
        requiredCondition(args),
        optionalSince(args),
      );
    case 'diff':
      return sessions.diff(
        session,
        requiredString(args, 'store'),
        requiredInteger(args, 'at1'),
        optionalInteger(args, 'at2'),
        optionalString(args, 'path'),
      );
    case 'get_change':
      return sessions.getEntry(session, requiredInteger(args, 'id'));
    // The MCP process writes the export to a file, and reads the file to import: the daemon never touches disk (ADR 6).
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

/** One of `find_first`'s fixed conditions: any other is refused, so no code an agent sends runs here (ADR 11). */
function requiredCondition(args: Record<string, unknown>): Condition {
  const condition = args['condition'];
  const refuse = () =>
    new QueryError(
      'condition must be one of { type: "equals", value }, { type: "is null" }, { type: "is NaN" } and { type: "matches", pattern, flags? }',
    );
  if (typeof condition !== 'object' || condition === null || Array.isArray(condition)) throw refuse();
  const fields = condition as Record<string, unknown>;
  switch (fields['type']) {
    case 'equals':
      if (!('value' in fields) || fields['value'] === undefined) throw refuse();
      return { type: 'equals', value: fields['value'] as JsonValue };
    case 'is null':
    case 'is NaN':
      return { type: fields['type'] };
    case 'matches': {
      const { pattern, flags } = fields;
      if (typeof pattern !== 'string' || (flags !== undefined && typeof flags !== 'string')) throw refuse();
      return flags === undefined ? { type: 'matches', pattern } : { type: 'matches', pattern, flags };
    }
    default:
      throw refuse();
  }
}

/** The filters `list_changes` and `summarize_changes` share. */
function entryMatch(args: Record<string, unknown>): EntryMatch {
  return {
    store: optionalString(args, 'store'),
    method: optionalString(args, 'method'),
    path: optionalString(args, 'path'),
    confidence: optionalList(args, 'confidence', CONFIDENCE_LEVELS),
    kind: optionalList(args, 'kind', ENTRY_KINDS),
    excludeStore: optionalList(args, 'excludeStore'),
    since: optionalSince(args),
  };
}

/** A list of strings, each one of `allowed` if given. Only `excludeStore` may be empty: an empty list of levels or kinds would match nothing. */
function optionalList<Value extends string>(args: Record<string, unknown>, key: string, allowed?: readonly Value[]): Value[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (allowed === undefined) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) throw new QueryError(`${key} must be a list of strings`);
    return value as Value[];
  }
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => allowed.includes(item as Value))) {
    throw new QueryError(`${key} must be a non-empty list of ${allowed.join(', ')}`);
  }
  return value as Value[];
}

/** An entry id or an ISO time. */
function optionalSince(args: Record<string, unknown>): number | string | undefined {
  const since = args['since'];
  if (since === undefined || since === null || typeof since === 'string') return since ?? undefined;
  // 0 is before the first entry: from the start of the log.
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
