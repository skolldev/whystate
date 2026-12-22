import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, useSeamThree, whystateAtVersion, type OtherVersion } from './harness.ts';

describe('a daemon and a front end of different package versions', () => {
  const seam = useSeamThree('shop');
  let old: OtherVersion;

  beforeEach(() => {
    old = whystateAtVersion('0.0.1');
  });

  afterEach(() => old.remove());

  it('are named in the answer when the front end is older', async () => {
    const run = await old.run(['query', 'list_stores', '--port', seam.port]);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).not.toEqual([]);
    expect(run.stderr).toContain('`whystate query` is 0.0.1');
    expect(run.stderr).toContain('restart the agent session');
    expect(run.stderr).not.toContain('whystate stop');
  });

  it('are named in the answer and in errors when the daemon is older', async () => {
    const daemon = await old.startDaemon();
    try {
      const listed = await runCli(['query', 'list_sessions', '--port', daemon.port]);
      const refused = await runCli(['query', 'list_stores', '--port', daemon.port]);

      expect(listed).toMatchObject({ code: 0, stdout: '[]\n' });
      expect(listed.stderr).toContain(`the daemon on port ${daemon.port} is 0.0.1`);
      expect(listed.stderr).toContain(`npx whystate stop --port ${daemon.port}`);
      expect(listed.stderr).not.toContain('restart the agent session');
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('No app has connected yet');
      expect(refused.stderr).toContain(`the daemon on port ${daemon.port} is 0.0.1`);
    } finally {
      await daemon.stop();
    }
  });

  it('are named when the daemon is too old to report its version', async () => {
    const { protocolVersion } = (await (await fetch(`http://127.0.0.1:${seam.port}/health`)).json()) as { protocolVersion: number };
    const server = createServer((request, response) => {
      const body = request.url === '/health' ? { app: 'whystate', protocolVersion, pid: 1 } : { result: [] };
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const run = await runCli(['query', 'list_sessions', '--port', String(port)]);

      expect(run).toMatchObject({ code: 0, stdout: '[]\n' });
      expect(run.stderr).toContain(`the daemon on port ${port} is an older version`);
    } finally {
      server.close();
    }
  });
});
