import { spawn } from 'node:child_process';
import { DAEMON_HOST, PROTOCOL_VERSION } from '@whystate/protocol';
import { versionNotice, WHYSTATE_VERSION, type Asker } from './version.ts';

export interface Health {
  app: 'whystate';
  protocolVersion: number;
  version?: string;
  pid: number;
}

export interface QueryRequest {
  tool: string;
  args: Record<string, unknown>;
  asker?: Asker;
}

export interface Answer {
  result: unknown;
  notice?: string;
}

export type QueryResponse = Answer | { error: string };

export interface StopResponse {
  stopped: true;
}

export function withNotice(response: QueryResponse, notice: string | undefined): QueryResponse {
  if (notice === undefined) return response;
  if ('error' in response) return { error: `${response.error}\n${notice}` };
  return { ...response, notice: response.notice === undefined ? notice : `${response.notice}\n${notice}` };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class DaemonClient {
  readonly #base: string;
  readonly #port: number;
  readonly #asker: string;
  readonly #maxEntries: number | undefined;
  #starting: Promise<Health | undefined> | undefined;

  constructor(port: number, asker: string, { maxEntries }: { maxEntries?: number } = {}) {
    this.#asker = asker;
    this.#port = port;
    this.#maxEntries = maxEntries;
    this.#base = `http://${DAEMON_HOST}:${port}`;
  }

  async query(tool: string, args: Record<string, unknown>, { start = true } = {}): Promise<QueryResponse> {
    const found = start ? await this.ensureRunning() : await this.#health();
    if (!start && found === undefined) {
      throw new Error(`No whystate daemon is running on port ${this.#port}. Start one with \`npx whystate\`, or pass --port to reach another.`);
    }
    const asker: Asker = { name: this.#asker, version: WHYSTATE_VERSION };
    const response = await fetch(`${this.#base}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, args, asker } satisfies QueryRequest),
    });
    const answered = (await response.json()) as QueryResponse;
    const predatesVersions = found !== undefined && found.version === undefined;
    return predatesVersions ? withNotice(answered, versionNotice({ port: this.#port, daemon: undefined, asker })) : answered;
  }

  async ask(tool: string, args: Record<string, unknown>, options?: { start?: boolean }): Promise<unknown> {
    return (await this.answer(tool, args, options)).result;
  }

  async answer(tool: string, args: Record<string, unknown>, options?: { start?: boolean }): Promise<Answer> {
    const response = await this.query(tool, args, options);
    if ('error' in response) throw new Error(response.error);
    return response;
  }

  ensureRunning(): Promise<Health | undefined> {
    this.#starting ??= this.#ensureRunning().finally(() => (this.#starting = undefined));
    return this.#starting;
  }

  async #ensureRunning(): Promise<Health | undefined> {
    const running = await this.#health();
    if (running) return running;
    const maxEntriesArgs = this.#maxEntries === undefined ? [] : ['--max-entries', String(this.#maxEntries)];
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

  async #health(): Promise<Health | undefined> {
    const health = await this.#healthAnyVersion();
    if (health !== undefined && health.protocolVersion !== PROTOCOL_VERSION) {
      const advice =
        health.protocolVersion > PROTOCOL_VERSION
          ? `The daemon is newer: install whystate ${health.version ?? 'at its version'} and restart the agent session.`
          : `Stop the daemon (\`npx whystate stop --port ${this.#port}\`, or end process ${health.pid}) so a matching one can start.`;
      throw new Error(`The whystate daemon on port ${this.#port} speaks protocol ${health.protocolVersion}, ${this.#asker} speaks ${PROTOCOL_VERSION}. ${advice}`);
    }
    return health;
  }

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
