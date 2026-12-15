import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { connectAgent, freePort, runCli, type Agent, type Entry, useSeamOne } from './testing/harness';

const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ items: [] as { name: string; price: number }[], total: 0, placedAt: null as Date | null }),
  withMethods((store) => ({
    addItem(name: string, price: number): void {
      patchState(store, (state) => ({ items: [...state.items, { name, price }] }));
      patchState(store, (state) => ({ total: state.total + price }));
    },
    place(): void {
      patchState(store, { placedAt: new Date('2026-12-13T10:00:00Z') });
    },
  })),
  withWhyState('cart'),
);

const NoteStore = signalStore(
  withState({ text: '' }),
  withMethods((store) => ({
    write(text: string): void {
      patchState(store, { text });
    },
  })),
  withWhyState('note'),
);

@Component({ selector: 'app-note', template: '', providers: [NoteStore] })
class NoteComponent {
  readonly note = inject(NoteStore);
}

interface Session {
  id: string;
  connected: boolean;
  default: boolean;
  imported: boolean;
  exportedAt?: string;
}

/**
 * Everything the log tools say about a session: its stores, its whole log,
 * each entry in full, and each store instance's state now and at every entry
 * (or that there is none). Without `session`, the tools' default session.
 */
async function answers(agent: Agent, session?: string) {
  const inSession = session === undefined ? {} : { session };
  const stores = (await agent.call('list_stores', { includeDestroyed: true, ...inSession })) as { id: string; destroyedAt: string | null }[];
  const { entries } = (await agent.call('list_entries', { limit: 1000, ...inSession })) as { entries: Entry[] };
  const changes = [];
  const states: Record<string, unknown> = {};
  for (const entry of entries) {
    changes.push(await agent.call('get_entry', { id: entry.id, ...inSession }));
    for (const { id: store } of stores) {
      states[`${store} at #${entry.id}`] = await agent
        .call('get_state', { store, at: entry.id, ...inSession })
        .catch(() => 'no state');
    }
  }
  for (const { id: store, destroyedAt } of stores) {
    if (destroyedAt === null) states[`${store} now`] = await agent.call('get_state', { store, ...inSession });
  }
  return { stores, entries, changes, states };
}

describe('export and import', () => {
  const seam = useSeamOne({ provide: false });
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'whystate-export-')));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function openApp(options: { snapshotEvery?: number } = {}) {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: seam.daemon.url, ...options })] });
    return TestBed.inject(CartStore);
  }

  async function sessions(): Promise<Session[]> {
    return (await seam.agent.call('list_sessions')) as Session[];
  }

  async function exportTo(name: string, args: Record<string, unknown> = {}) {
    return (await seam.agent.call('export_session', { path: join(dir, name), ...args })) as {
      path: string;
      entryCount: number;
      session: string;
    };
  }

  async function importFrom(path: string) {
    return (await seam.agent.call('import_session', { path })) as { session: string; entryCount: number; exportedAt: string };
  }

  it('imports a session that answers every log tool as the live one did, with the same entry ids', async () => {
    // A short log, so the oldest entries are dropped before the export and its oldest entry has a state before it.
    await seam.restart({ maxEntries: 8 });
    const cart = openApp({ snapshotEvery: 2 });
    cart.addItem('apple', 3);
    const noteComponent = TestBed.createComponent(NoteComponent);
    noteComponent.componentInstance.note.write('ring twice');
    cart.addItem('pear', 4);
    noteComponent.destroy();
    cart.place();
    cart.addItem('plum', 5);
    await seam.agent.entries([
      { store: 'cart#1', kind: 'change', paths: ['total'] },
      { store: 'note#1', kind: 'destroyed' },
      { store: 'cart#1', kind: 'change', paths: ['placedAt'] },
      { store: 'cart#1', kind: 'change', paths: ['items[2]'] },
      { store: 'cart#1', kind: 'change', paths: ['total'] },
    ], { limit: 5 });

    const live = await answers(seam.agent);
    expect(live.entries).toHaveLength(8);
    const [oldest] = live.entries;
    expect(live.states[`cart#1 at #${oldest!.id}`]).not.toBe('no state');

    const exported = await exportTo('bug.whystate.json');
    expect(exported).toEqual({ path: join(dir, 'bug.whystate.json'), entryCount: 8, session: (await sessions())[0]!.id });

    const imported = await importFrom(exported.path);
    expect(imported).toEqual({ session: expect.any(String), entryCount: 8, exportedAt: expect.any(String) });
    expect(imported.session).not.toBe(exported.session);
    expect(await answers(seam.agent, imported.session)).toEqual(live);

    // A daemon with no live session answers from the most recently imported one by default.
    await seam.restart({});
    await importFrom(exported.path);
    expect(await answers(seam.agent)).toEqual(live);
    // With no live session, the newest import is the default.
    expect(await sessions()).toMatchObject([{ imported: true, default: true, connected: false }]);
  });

  it('carries a reload, and the instance it ended, through export and import', async () => {
    openApp().addItem('apple', 3);
    await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }]);
    TestBed.resetTestingModule();
    openApp().addItem('pear', 4);
    await seam.agent.entries([
      { store: 'cart#1', kind: 'created' },
      { store: 'cart#1', kind: 'change' },
      { store: 'cart#1', kind: 'change' },
      { kind: 'reload' },
      { store: 'cart#1', kind: 'destroyed' },
      { store: 'cart#2', kind: 'created' },
      { store: 'cart#2', kind: 'change' },
      { store: 'cart#2', kind: 'change' },
    ]);
    const live = await answers(seam.agent);

    const { session } = await importFrom((await exportTo('reload.whystate.json')).path);

    expect(await answers(seam.agent, session)).toEqual(live);
  });

  it('lists each import as a new imported session, never the default while a session is live', async () => {
    const cart = openApp();
    cart.addItem('apple', 3);
    await expect.poll(() => seam.agent.call('get_state', { store: 'cart', path: 'total' })).toBe(3);
    const [live] = await sessions();
    const { path } = await exportTo('cart.json');

    const first = await importFrom(path);
    const second = await importFrom(path);

    expect(second.session).not.toBe(first.session);
    const exportedAt = first.exportedAt;
    expect(await sessions()).toEqual([
      expect.objectContaining({ id: live!.id, imported: false, connected: true, default: true }),
      expect.objectContaining({ id: second.session, imported: true, exportedAt, connected: false, default: false }),
      expect.objectContaining({ id: first.session, imported: true, exportedAt, connected: false, default: false }),
    ]);
    // With a live session, tools still default to it.
    cart.addItem('pear', 4);
    await expect.poll(() => seam.agent.call('get_state', { store: 'cart', path: 'total' })).toBe(7);
  });

  it('copies the log as it stands when exporting a live session, while the app keeps recording', async () => {
    const cart = openApp();
    cart.addItem('apple', 3);
    const before = await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }]);

    const exported = await exportTo('during.json');
    cart.addItem('pear', 4);

    expect(exported.entryCount).toBe(before.length);
    const after = await seam.agent.entries([...before.map(({ id, kind }) => ({ id, kind })), { kind: 'change' }, { kind: 'change' }]);
    const { session } = await importFrom(exported.path);
    expect(await seam.agent.call('list_entries', { session })).toEqual({ total: before.length, entries: before });
    expect(await seam.agent.call('get_state', { store: 'cart', path: 'total', session })).toBe(3);
    expect(await seam.agent.call('list_entries')).toEqual({ total: after.length, entries: after });
    expect(await seam.agent.call('get_state', { store: 'cart', path: 'total' })).toBe(7);
  });

  it('never overwrites an existing file', async () => {
    openApp().addItem('apple', 3);
    await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }]);
    const existing = join(dir, 'existing.json');
    writeFileSync(existing, 'keep me');

    expect(await seam.agent.callError('export_session', { path: existing })).toContain(`${existing} already exists`);
    expect(readFileSync(existing, 'utf8')).toBe('keep me');

    const { path } = await exportTo('once.json');
    const written = readFileSync(path, 'utf8');
    expect(await seam.agent.callError('export_session', { path })).toContain('already exists');
    expect(readFileSync(path, 'utf8')).toBe(written);
  });

  it('resolves a relative path against the working directory of the MCP server', async () => {
    openApp().addItem('apple', 3);
    await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }]);
    const agent = await connectAgent(seam.daemon.port, { cwd: dir });
    try {
      const exported = (await agent.call('export_session', { path: 'relative.json' })) as { path: string };
      expect(exported.path).toBe(join(dir, 'relative.json'));
      const { session } = (await agent.call('import_session', { path: 'relative.json' })) as { session: string };
      expect(await agent.call('get_state', { store: 'cart', path: 'total', session })).toBe(3);
    } finally {
      await agent.close();
    }
  });

  it('refuses a file in another export format version, naming both versions, and a file that is not an export', async () => {
    openApp().addItem('apple', 3);
    await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }]);
    const { path } = await exportTo('current.json');
    const current = JSON.parse(readFileSync(path, 'utf8')) as { formatVersion: number };
    const future = join(dir, 'future.json');
    writeFileSync(future, JSON.stringify({ ...current, formatVersion: current.formatVersion + 1 }));
    const notExport = join(dir, 'package.json');
    writeFileSync(notExport, JSON.stringify({ name: 'some-app' }));
    const notJson = join(dir, 'notes.txt');
    writeFileSync(notJson, 'not json');
    const sessionsBefore = await sessions();

    expect(await seam.agent.callError('import_session', { path: future })).toContain(
      `export format version ${current.formatVersion + 1}`,
    );
    expect(await seam.agent.callError('import_session', { path: future })).toContain(
      `reads only export format version ${current.formatVersion}`,
    );
    expect(await seam.agent.callError('import_session', { path: notExport })).toContain('not a whystate export');
    expect(await seam.agent.callError('import_session', { path: notJson })).toContain('not a whystate export');
    expect(await seam.agent.callError('import_session', { path: join(dir, 'missing.json') })).toContain("Can't read");
    expect(await sessions()).toEqual(sessionsBefore);
  });

  it('imports an export from the command line as import_session does, printing the new session id', async () => {
    const cart = openApp();
    cart.addItem('apple', 3);
    cart.place();
    await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }, { kind: 'change' }]);
    const live = await answers(seam.agent);
    await exportTo('bug.whystate.json');

    // The file is relative to the command's working directory.
    const run = await runCli(['import', 'bug.whystate.json', '--port', String(seam.daemon.port)], { cwd: dir });

    expect(run).toEqual({ code: 0, stdout: expect.stringMatching(/^\S+\n$/), stderr: '' });
    const session = run.stdout.trim();
    expect(await sessions()).toEqual([
      expect.objectContaining({ imported: false, connected: true, default: true }),
      expect.objectContaining({ id: session, imported: true, connected: false, default: false }),
    ]);
    expect(await answers(seam.agent, session)).toEqual(live);
  });

  it('exits non-zero from the command line, saying why, when it cannot import', async () => {
    openApp().addItem('apple', 3);
    await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }]);
    const { path } = await exportTo('current.json');
    const current = JSON.parse(readFileSync(path, 'utf8')) as { formatVersion: number };
    writeFileSync(join(dir, 'future.json'), JSON.stringify({ ...current, formatVersion: current.formatVersion + 1 }));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'some-app' }));
    const sessionsBefore = await sessions();
    const port = String(seam.daemon.port);
    const importing = (file: string, onPort = port) => runCli(['import', file, '--port', onPort], { cwd: dir });

    const missing = await importing('missing.json');
    expect(missing).toMatchObject({ code: 1, stdout: '' });
    expect(missing.stderr).toContain(`Can't read ${join(dir, 'missing.json')}`);

    const future = await importing('future.json');
    expect(future).toMatchObject({ code: 1, stdout: '' });
    expect(future.stderr).toContain(`export format version ${current.formatVersion + 1}`);
    expect(future.stderr).toContain(`reads only export format version ${current.formatVersion}`);

    const notExport = await importing('package.json');
    expect(notExport).toMatchObject({ code: 1, stdout: '' });
    expect(notExport.stderr).toContain('not a whystate export');

    // With no daemon on the port, it says so, and starts none: a new daemon would have no app to serve.
    const idle = String(await freePort());
    const noDaemon = await importing('current.json', idle);
    expect(noDaemon).toMatchObject({ code: 1, stdout: '' });
    expect(noDaemon.stderr).toContain(`No whystate daemon is running on port ${idle}`);
    expect(await fetch(`http://127.0.0.1:${idle}/health`).then(() => 'answers', () => 'nothing there')).toBe('nothing there');

    const noFile = await runCli(['import', '--port', port], { cwd: dir });
    expect(noFile).toMatchObject({ code: 1, stdout: '' });
    expect(noFile.stderr).toContain('whystate import <file>');

    const twoFiles = await runCli(['import', 'current.json', 'current.json', '--port', port], { cwd: dir });
    expect(twoFiles).toMatchObject({ code: 1, stdout: '' });
    expect(twoFiles.stderr).toContain('one file at a time');

    expect(await sessions()).toEqual(sessionsBefore);
  });

  it('lets no app connect to an imported session', async () => {
    openApp().addItem('apple', 3);
    await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }]);
    const { path } = await exportTo('cart.json');
    const { session } = await importFrom(path);
    const before = await seam.agent.call('list_entries', { session });
    TestBed.resetTestingModule();

    // A tab that somehow carries the imported session's id.
    sessionStorage.setItem('whystate.sessionId', session);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      openApp().addItem('pear', 4);
      await expect.poll(() => warn.mock.calls.some(([message]) => String(message).includes("can't reach the daemon"))).toBe(true);
    } finally {
      warn.mockRestore();
    }

    expect(await seam.agent.call('list_entries', { session })).toEqual(before);
    expect(await sessions()).toMatchObject([{ connected: false, imported: false }, { id: session, imported: true, connected: false }]);
  });
});
