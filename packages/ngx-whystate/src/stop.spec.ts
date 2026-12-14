import { createServer } from 'node:net';
import { freePort, runCli, useSeamOne } from './testing/harness';

/** Whether something could listen on `port` now, as a new daemon would. */
function canListen(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

describe('whystate stop', () => {
  const seam = useSeamOne({ provide: false });

  it('makes the daemon on the port exit, freeing the port', async () => {
    const port = seam.daemon.port;

    const run = await runCli(['stop', '--port', String(port)]);

    expect(run).toEqual({ code: 0, stdout: `whystate daemon on port ${port} stopped.\n`, stderr: '' });
    expect(await seam.daemon.exited).toBe(0);
    expect(await canListen(port)).toBe(true);
  });

  it('says so, and exits 0, when no daemon answers on the port', async () => {
    const port = await freePort();

    const run = await runCli(['stop', '--port', String(port)]);

    expect(run).toEqual({ code: 0, stdout: `No whystate daemon on port ${port}.\n`, stderr: '' });
  });
});
