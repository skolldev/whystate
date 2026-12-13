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

export type QueryResponse = { result: unknown } | { error: string };

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The MCP process's view of the daemon. It holds no data itself (ADR 21). */
export class DaemonClient {
  readonly #base: string;
  readonly #port: number;
  #starting: Promise<void> | undefined;

  constructor(port: number) {
    this.#port = port;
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
    const response = await this.query(tool, args, options);
    if ('error' in response) throw new Error(response.error);
    return response.result;
  }

  /** Starts the daemon as a detached background process unless one already answers on the port. */
  ensureRunning(): Promise<void> {
    this.#starting ??= this.#ensureRunning().finally(() => (this.#starting = undefined));
    return this.#starting;
  }

  async #ensureRunning(): Promise<void> {
    if (await this.#isRunning()) return;
    // argv[1] is this CLI's entry point; execArgv carries flags such as --conditions.
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, '--port', String(this.#port)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (await this.#isRunning()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`The whystate daemon did not start on port ${this.#port}. Run \`npx whystate\` to see why.`);
  }

  async #isRunning(): Promise<boolean> {
    let response: Response;
    try {
      response = await fetch(`${this.#base}/health`);
    } catch {
      return false;
    }
    const health = (await response.json().catch(() => undefined)) as Health | undefined;
    if (health?.app !== 'whystate') {
      throw new Error(`Port ${this.#port} is in use by another program. Pass --port to use another one.`);
    }
    if (health.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(
        `The whystate daemon on port ${this.#port} speaks protocol ${health.protocolVersion}, this MCP server ${PROTOCOL_VERSION}. Stop the daemon (pid ${health.pid}) so a matching one can start.`,
      );
    }
    return true;
  }
}
