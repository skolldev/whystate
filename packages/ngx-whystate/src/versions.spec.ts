import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { TestBed } from '@angular/core/testing';
import { signalStore, withState } from '@ngrx/signals';
import { DAEMON_HOST, PROTOCOL_VERSION } from '@whystate/protocol';
import { WebSocketServer } from 'ws';
import { provideWhyState, withWhyState } from './public-api';
import { appUrl, useSeamOne } from './testing/harness';

const CartStore = signalStore({ providedIn: 'root' }, withState({ total: 0 }), withWhyState('cart'));

interface RefusingDaemon {
  port: number;
  refusals(): number;
  close(): Promise<void>;
}

async function daemonSpeaking(protocol: number): Promise<RefusingDaemon> {
  let refusals = 0;
  const server = new WebSocketServer({ host: DAEMON_HOST, port: 0 });
  server.on('connection', (socket) => {
    socket.once('message', () => {
      refusals += 1;
      socket.close(1008, `Protocol version ${PROTOCOL_VERSION} is not supported; this daemon speaks ${protocol}`);
    });
  });
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    refusals: () => refusals,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe('an app and a daemon that do not match', () => {
  const seam = useSeamOne({ provide: false });
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  function openApp(port: number): void {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: appUrl(port) })] });
    TestBed.inject(CartStore);
  }

  async function daemonVersion(): Promise<string> {
    const { version } = (await (await fetch(`http://${DAEMON_HOST}:${seam.daemon.port}/health`)).json()) as { version: string };
    return version;
  }

  it('warns once that an older daemon refuses the app, and how to replace it', async () => {
    const old = await daemonSpeaking(PROTOCOL_VERSION - 1);
    try {
      openApp(old.port);
      await expect.poll(() => old.refusals()).toBeGreaterThanOrEqual(3);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`this daemon speaks ${PROTOCOL_VERSION - 1}`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`npx whystate stop --port ${old.port}`));
    } finally {
      TestBed.resetTestingModule();
      await old.close();
    }
  });

  it('says to update ngx-whystate when the daemon that refuses the app is newer', async () => {
    const newer = await daemonSpeaking(PROTOCOL_VERSION + 1);
    try {
      openApp(newer.port);
      await expect.poll(() => warn).toHaveBeenCalledWith(expect.stringContaining('Install ngx-whystate at the version of whystate'));

      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('whystate stop'));
    } finally {
      TestBed.resetTestingModule();
      await newer.close();
    }
  });

  it('warns with the reason when the daemon refuses the app for another reason', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'whystate-versions-'));
    try {
      openApp(seam.daemon.port);
      await seam.agent.entries([{ kind: 'created' }]);
      const path = join(dir, 'app.json');
      await seam.agent.call('export_session', { path });
      const { session } = (await seam.agent.call('import_session', { path })) as { session: string };
      TestBed.resetTestingModule();
      sessionStorage.setItem('whystate.sessionId', session);

      openApp(seam.daemon.port);

      await expect.poll(() => warn).toHaveBeenCalledWith(expect.stringContaining(`Session ${session} is an imported session`));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('whystate stop'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns in the console and in every answer about the app when only the package versions differ', async () => {
    vi.stubGlobal('NGX_WHYSTATE_VERSION', '0.0.1');
    const daemon = await daemonVersion();

    openApp(seam.daemon.port);
    await seam.agent.entries([{ kind: 'created' }]);

    await expect.poll(() => warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`is whystate ${daemon}, but this app has ngx-whystate 0.0.1`));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Install ngx-whystate ${daemon} and reload the app`));
    const { notes } = await seam.agent.callWithNotes('list_stores');
    expect(notes).toEqual([expect.stringContaining("the app's ngx-whystate is 0.0.1")]);
    expect(notes[0]).toContain(`the daemon on port ${seam.daemon.port} is ${daemon}`);
    expect(await seam.agent.callError('get_state', { store: 'auth' })).toContain("the app's ngx-whystate is 0.0.1");
    expect((await seam.agent.callWithNotes('list_sessions')).notes).toEqual([]);
  });

  it('says to replace the daemon when the app is newer', async () => {
    vi.stubGlobal('NGX_WHYSTATE_VERSION', '999.0.0');

    openApp(seam.daemon.port);
    await seam.agent.entries([{ kind: 'created' }]);

    const stop = `npx whystate stop --port ${seam.daemon.port}`;
    await expect.poll(() => warn).toHaveBeenCalledWith(expect.stringContaining(stop));
    expect((await seam.agent.callWithNotes('list_stores')).notes).toEqual([expect.stringContaining(stop)]);
  });

  it('says nothing when the versions match', async () => {
    vi.stubGlobal('NGX_WHYSTATE_VERSION', await daemonVersion());

    openApp(seam.daemon.port);
    await seam.agent.entries([{ kind: 'created' }]);

    expect((await seam.agent.callWithNotes('list_stores')).notes).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
