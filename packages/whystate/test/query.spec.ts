import { createServer } from 'node:net';
import { describe, expect, test } from 'vitest';
import { runCli, useSeamThree } from './harness.ts';

describe('whystate query', () => {
  const seam = useSeamThree('shop');

  test('prints the same result as the MCP tool, as compact JSON on stdout', async () => {
    const run = await seam.query(['list_stores']);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(await seam.agent.call('list_stores'));
    expect(run.stdout).toBe(`${JSON.stringify(JSON.parse(run.stdout))}\n`);
  });

  test('takes text inputs as flags', async () => {
    const run = await seam.query(['get_state', '--store', 'cart', '--path', 'items']);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(await seam.agent.call('get_state', { store: 'cart', path: 'items' }));
  });

  test('takes an entry id as a number', async () => {
    const [change] = await seam.changes('cart');

    const run = await seam.query(['get_entry', '--id', String(change!.id)]);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(await seam.agent.call('get_entry', { id: change!.id }));
  });

  test('takes a list input as a repeated flag, named as the input is named', async () => {
    const run = await seam.query(['list_entries', '--kind', 'created', '--kind', 'destroyed', '--excludeStore', 'note', '--since', '0']);

    expect(run.code).toBe(0);
    const expected = await seam.agent.call('list_entries', { kind: ['created', 'destroyed'], excludeStore: ['note'], since: 0 });
    expect(JSON.parse(run.stdout)).toEqual(expected);
    expect(expected).toMatchObject({ entries: [{ kind: 'created' }] });
  });

  test('takes --equals as JSON, null and a string included, and --matches as text', async () => {
    for (const [flag, value, input] of [
      ['--equals', 'null', { path: 'customer', equals: null }],
      ['--equals', '"Rome"', { path: 'customer.address.city', equals: 'Rome' }],
      ['--equals', '{"$type":"Number","value":"NaN"}', { path: 'total', equals: { $type: 'Number', value: 'NaN' } }],
      ['--matches', '(?i:ro)', { path: 'customer.address.city', matches: '(?i:ro)' }],
    ] as const) {
      const run = await seam.query(['find_first', '--store', 'cart', '--path', input.path, flag, value]);

      expect(run.code, `${flag} ${value}`).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual(await seam.agent.call('find_first', { store: 'cart', ...input }));
    }
  });

  test('takes --includeDestroyed as a flag without a value', async () => {
    const run = await seam.query(['list_stores', '--includeDestroyed']);

    expect(run.code).toBe(0);
    const expected = await seam.agent.call('list_stores', { includeDestroyed: true });
    expect(JSON.parse(run.stdout)).toEqual(expected);
    expect(expected).toContainEqual(expect.objectContaining({ id: 'note#1', destroyedAt: expect.any(String) }));
    expect((await seam.query(['list_stores', '--help'])).stdout).toMatch(/\[--includeDestroyed\]/);
  });

  test('takes --from, --to and --cause', async () => {
    const [first, second] = await seam.changes('cart');

    const diff = await seam.query(['diff', '--store', 'cart', '--from', String(first!.id), '--to', String(second!.id)]);
    const caused = await seam.query(['list_entries', '--cause', 'cart.addItem']);

    expect(diff.code).toBe(0);
    expect(JSON.parse(diff.stdout)).toEqual(await seam.agent.call('diff', { store: 'cart', from: first!.id, to: second!.id }));
    expect(caused.code).toBe(0);
    expect(JSON.parse(caused.stdout)).toEqual(await seam.agent.call('list_entries', { cause: 'cart.addItem' }));
  });

  test('refuses a missing required input, naming its flag, with exit code 1', async () => {
    const run = await seam.query(['get_state']);

    expect(run.code).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('--store');
    expect(run.stderr).toContain('whystate query get_state --help');
  });

  test('refuses a flag the tool does not take', async () => {
    const run = await seam.query(['list_stores', '--store', 'cart']);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('--store');
    expect(run.stderr).toContain('whystate query list_stores --help');
  });

  test('refuses an --equals that is not JSON', async () => {
    const run = await seam.query(['find_first', '--store', 'cart', '--path', 'customer.address.city', '--equals', 'Rome']);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('--equals is not JSON');
  });

  test('prints the daemon\'s refusal on stderr, with exit code 1', async () => {
    const mcpError = await seam.agent.callError('get_state', { store: 'nosuchstore' });

    const run = await seam.query(['get_state', '--store', 'nosuchstore']);

    expect(run.code).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain(mcpError);
  });

  test('refuses an unknown tool', async () => {
    const run = await seam.query(['get_everything']);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('no tool named get_everything');
  });

  test('lists every tool with --help', async () => {
    const run = await seam.query(['--help']);

    expect(run.code).toBe(0);
    for (const tool of ['list_sessions', 'list_stores', 'get_state', 'list_entries', 'summarize_entries', 'path_history', 'find_first', 'diff', 'get_entry', 'export_session', 'import_session']) {
      expect(run.stdout).toContain(`  ${tool} `);
    }
  });

  test('explains with --help what the tools share, above the first sentence of each tool', async () => {
    const { stdout } = await seam.query(['--help']);

    const instructions = stdout.indexOf(seam.agent.instructions());
    expect(instructions).toBeGreaterThan(-1);
    expect(stdout.indexOf('Tools:')).toBeGreaterThan(instructions);
    expect(stdout).toMatch(/^ {2}import_session +Loads a file written by export_session as a new session, and returns its id to pass as `session`\.$/m);
  });

  test('says with <tool> --help what a flag without a text of its own takes', async () => {
    const { stdout } = await seam.query(['list_entries', '--help']);

    expect(stdout).toMatch(/--kind <value> \(.*one of change, created, destroyed, navigation, event, reload\)\n {2}--/);
    expect(stdout).toMatch(/--limit <n> \(optional; default 50\)\n {2}--/);
  });

  test('prints a tool\'s full description and its inputs with <tool> --help', async () => {
    const run = await seam.query(['get_state', '--help']);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Returns the state of a store, or the value at a path within it, now or as of an entry in the log.');
    expect(run.stdout).toContain('so `N-1` gives the state before entry N');
    expect(run.stdout).toMatch(/--store <text> \(required\)/);
    expect(run.stdout).toMatch(/--at <n> \(optional\)/);
  });
});

describe('whystate query without a daemon', () => {
  test('refuses rather than starting one, saying how to start it', async () => {
    const port = await freePort();

    const run = await runCli(['query', 'list_sessions', '--port', String(port)]);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`No whystate daemon is running on port ${port}`);
    expect(run.stderr).toContain('npx whystate');
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}
