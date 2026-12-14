import { spawn } from 'node:child_process';
import { DAEMON_HOST, PROTOCOL_VERSION } from '@whystate/protocol';

/** `GET /health`: lets the MCP process tell a whystate daemon apart from anything else on the port. */
export interface Health {
  app: 'whystate';
  protocolVersion: number;
  pid: number;
}

/** `POST /query`: one MCP tool call, forwarded to the daemon. */
export interface QueryRequest {
  tool: string;
  args: Record<string, unknown>;
}

/**
 * A query's result. `notice` says which session answered, when the query
 * named none and several live sessions could have (see `Sessions.defaultNotice`).
 */
export interface Answer {
  result: unknown;
  notice?: string;
}

export type QueryResponse = Answer | { error: string };

/**
 * `POST /stop`: `whystate stop`. The daemon stops listening, closes its
 * sockets, answers, and exits once that answer is sent.
 */
export interface StopResponse {
  stopped: true;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The MCP process's view of the daemon. It holds no data itself (ADR 21). */
export class DaemonClient {
  readonly #base: string;
  readonly #port: number;
  readonly #maxEntries: number | undefined;
  #starting: Promise<Health | undefined> | undefined;

  /** `maxEntries` is passed as `--max-entries` to a daemon this client starts; without it, the daemon keeps its default. */
  constructor(port: number, { maxEntries }: { maxEntries?: number } = {}) {
    this.#port = port;
    this.#maxEntries = maxEntries;
    this.#base = `http://${DAEMON_HOST}:${port}`;
  }

  /**
   * Runs a query, starting the daemon first if none is running. With
   * `start: false`, it throws instead when no daemon is running, as for a
   * command that only makes sense against a daemon an app already uses.
   */
  async query(tool: string, args: Record<string, unknown>, { start = true } = {}): Promise<QueryResponse> {
    if (start) {
      await this.ensureRunning();
    } else if (!(await this.#isRunning())) {
      throw new Error(`No whystate daemon is running on port ${this.#port}. Start one with \`npx whystate\`, or pass --port to reach another.`);
    }
    const response = await fetch(`${this.#base}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, args } satisfies QueryRequest),
    });
    return (await response.json()) as QueryResponse;
  }

  /** Like `query`, but returns the result, throwing the daemon's error if it refuses. */
  async ask(tool: string, args: Record<string, unknown>, options?: { start?: boolean }): Promise<unknown> {
    return (await this.answer(tool, args, options)).result;
  }

  /** Like `ask`, but keeps the daemon's notice, if any, next to the result. */
  async answer(tool: string, args: Record<string, unknown>, options?: { start?: boolean }): Promise<Answer> {
    const response = await this.query(tool, args, options);
    if ('error' in response) throw new Error(response.error);
    return response;
  }

  /**
   * Starts the daemon as a detached background process unless one already
   * answers on the port. Returns that daemon's health if one was already
   * answering, or `undefined` if this call started it.
   */
  ensureRunning(): Promise<Health | undefined> {
    this.#starting ??= this.#ensureRunning().finally(() => (this.#starting = undefined));
    return this.#starting;
  }

  async #ensureRunning(): Promise<Health | undefined> {
    const running = await this.#health();
    if (running) return running;
    const maxEntriesArgs = this.#maxEntries === undefined ? [] : ['--max-entries', String(this.#maxEntries)];
    // argv[1] is this CLI's entry point; execArgv carries flags such as --conditions.
    const child = spawn(
      process.execPath,
      [...process.execArgv, process.argv[1]!, '--port', String(this.#port), ...maxEntriesArgs],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (await this.#isRunning()) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`The whystate daemon did not start on port ${this.#port}. Run \`npx whystate\` to see why.`);
  }

  /**
   * Asks the daemon on the port to exit. Returns false if nothing answers
   * there. Once it returns true the port is free. It stops a daemon of any
   * protocol version, so one that no longer matches the MCP server can go.
   */
  async stop(): Promise<boolean> {
    const health = await this.#healthAnyVersion();
    if (health === undefined) return false;
    let response: Response;
    try {
      response = await fetch(`${this.#base}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    } catch {
      // It closed between the two requests, as when another `whystate stop` got there first.
      return false;
    }
    await response.body?.cancel();
    if (response.status === 404) {
      throw new Error(`The whystate daemon on port ${this.#port} predates \`whystate stop\`. End its process, pid ${health.pid}.`);
    }
    if (!response.ok) throw new Error(`The whystate daemon on port ${this.#port} answered the stop request with HTTP ${response.status}.`);
    return true;
  }

  async #isRunning(): Promise<boolean> {
    return (await this.#health()) !== undefined;
  }

  /** The health of the whystate daemon on the port, `undefined` if nothing answers, or throws if something else does, or a daemon of another protocol version. */
  async #health(): Promise<Health | undefined> {
    const health = await this.#healthAnyVersion();
    if (health !== undefined && health.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(
        `The whystate daemon on port ${this.#port} speaks protocol ${health.protocolVersion}, this MCP server ${PROTOCOL_VERSION}. Stop the daemon (\`npx whystate stop --port ${this.#port}\`, or end process ${health.pid}) so a matching one can start.`,
      );
    }
    return health;
  }

  /** Like `#health`, but accepts a whystate daemon of any protocol version. */
  async #healthAnyVersion(): Promise<Health | undefined> {
    let response: Response;
    try {
      response = await fetch(`${this.#base}/health`);
    } catch {
      return undefined;
    }
    const health = (await response.json().catch(() => undefined)) as Health | undefined;
    if (health?.app !== 'whystate') {
      throw new Error(`Port ${this.#port} is in use by another program. Pass --port to use another one.`);
    }
    return health;
  }
}
