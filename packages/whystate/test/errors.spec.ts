import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixturePath, runCli, useSeamThree } from './harness.ts';

describe('an error says what to do', () => {
  const seam = useSeamThree('reloads');

  it('for an export into a folder that does not exist', async () => {
    const folder = join(dirname(seam.file('.keep', '')), 'missing');
    const path = join(folder, 'bug.whystate.json');

    const error = await seam.agent.callError('export_session', { path });

    expect(error).toContain(path);
    expect(error).toContain(`the folder ${folder} doesn't exist`);
    expect(error).not.toContain('ENOENT');
  });

  it('for an import of a file that does not exist', async () => {
    const path = join(dirname(seam.file('.keep', '')), 'missing.json');

    const error = await seam.agent.callError('import_session', { path });

    expect(error).toContain(path);
    expect(error).toContain('no file');
    expect(error).not.toContain('ENOENT');
  });

  it('for a store that is not recorded', async () => {
    const [first] = await seam.entries();

    const now = await seam.agent.callError('get_state', { store: 'auth' });
    const then = await seam.agent.callError('get_state', { store: 'auth', at: first!.id });

    expect(now).toContain('No store auth');
    expect(now).toContain('withWhyState()');
    expect(now).toContain('list_stores');
    expect(now).not.toContain('includeDestroyed');
    expect(then).toContain(`at #${first!.id}`);
    expect(then).toContain('withWhyState()');
    expect(then).toContain('list_stores with includeDestroyed');
  });
});

describe('a daemon that speaks another protocol version', () => {
  it('is refused naming the command that asked', async () => {
    const { server, port } = await otherVersionDaemon();
    try {
      const query = await runCli(['query', 'list_sessions', '--port', port]);
      const imported = await runCli(['import', fixturePath('shop'), '--port', port]);
      expect(query.code).toBe(1);
      expect(query.stderr).toMatch(/speaks protocol 9999, `whystate query` speaks \d+\./);
      expect(query.stderr).toContain('restart the agent session');
      expect(query.stderr).not.toContain('Stop the daemon');
      expect(imported.code).toBe(1);
      expect(imported.stderr).toMatch(/speaks protocol 9999, `whystate import` speaks \d+\./);
    } finally {
      server.close();
    }
  });
});

function otherVersionDaemon(): Promise<{ server: Server; port: string }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    response.end(JSON.stringify({ app: 'whystate', protocolVersion: 9999, pid: 1 }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: String((server.address() as AddressInfo).port) }));
  });
}
