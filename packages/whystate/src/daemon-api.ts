import { spawn } from 'node:child_process';
import { PROTOCOL_VERSION } from '@whystate/protocol';

/** The daemon only listens on loopback. */
export const HOST = '127.0.0.1';

/**
 * The daemon's default port. Not 4280, which Stellar uses (ADR 18). Must match
 * the default URL in `provideWhyState()`.
 */
export const DEFAULT_PORT = 4747;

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

/** The MCP process's view of the daemon. It holds no data itself (ADR 21). */
export class DaemonClient {
  readonly #base: string;
  readonly #port: number;
  #starting: Promise<void> | undefined;

  constructor(port: number) {
    this.#port = port;
    this.#base = `http://${HOST}:${port}`;
  }

  /** Runs a query, starting the daemon first if none is running. */
  async query(tool: string, args: Record<string, unknown>): Promise<QueryResponse> {
    await this.ensureRunning();
    const response = await fetch(`${this.#base}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, args } satisfies QueryRequest),
    });
    return (await response.json()) as QueryResponse;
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
