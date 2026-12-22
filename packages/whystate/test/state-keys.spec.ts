import { describe, expect, it } from 'vitest';
import { readFixture, useSeamThree, type SeamThree } from './harness.ts';

describe('an object key made of digits', () => {
  const seam = useSeamThree();

  it.each([
    { key: '7', printed: 'customer[7]' },
    { key: '007', printed: 'customer.007' },
    { key: '1234567890123456789', printed: 'customer.1234567890123456789' },
  ])('$key is listed under a path that get_state and diff accept', async ({ key, printed }) => {
    const { store, before, id } = await importWithCustomer(seam, key, 'Ada');

    expect((await seam.entries({ store })).find((entry) => entry.id === id)!.paths).toEqual(['customer', printed]);
    expect(await seam.agent.call('get_state', { store, path: printed, at: id })).toBe('Ada');
    expect(await seam.agent.call('diff', { store, from: before, to: id, path: printed })).toMatchObject({
      diff: [{ op: 'add', path: printed, after: 'Ada' }],
    });
  });
});

describe('an object key a path has to quote', () => {
  const seam = useSeamThree();

  it.each([
    { key: 'ada@example.com', printed: 'customer["ada@example.com"]' },
    { key: 'a[0]', printed: 'customer["a[0]"]' },
    { key: 'a]b', printed: 'customer["a]b"]' },
    { key: 'say "hi".txt', printed: 'customer["say \\"hi\\".txt"]' },
    { key: 'C:\\temp\\a.txt', printed: 'customer["C:\\\\temp\\\\a.txt"]' },
    { key: '', printed: 'customer[""]' },
    { key: '*', printed: 'customer["*"]' },
  ])('$key is listed under a path that every tool accepts', async ({ key, printed }) => {
    const { store, before, id } = await importWithCustomer(seam, key, { name: 'Ada' });
    const name = `${printed}.name`;

    const listed = await seam.entries({ store, path: name });
    expect(listed.find((entry) => entry.id === id)!.paths).toEqual(['customer', printed]);
    expect(await seam.agent.call('get_state', { store, path: name, at: id })).toBe('Ada');
    expect(await seam.agent.call('diff', { store, from: before, to: id, path: name })).toMatchObject({
      diff: [{ op: 'add', path: name, after: 'Ada' }],
    });
    expect(await seam.agent.call('path_history', { store, path: name, limit: 1 })).toMatchObject({ items: [{ id, value: 'Ada' }] });
    expect(await seam.agent.call('find_first', { store, path: name, equals: 'Ada' })).toMatchObject({ found: 'change', id });
  });

  it.each([
    "customer['ada@example.com'].name",
    'customer[ "ada@example.com" ].name',
    'customer[ada@example.com].name',
    'customer["ada@example.com"][name',
  ])('is also read from %s', async (path) => {
    const { store, id } = await importWithCustomer(seam, 'ada@example.com', { name: 'Ada' });

    expect(await seam.agent.call('get_state', { store, path, at: id })).toBe('Ada');
  });

  it('is quoted where an error names the keys a path could have gone on with', async () => {
    const { store, id } = await importWithCustomer(seam, 'ada@example.com', { name: 'Ada' });

    expect(await seam.agent.callError('get_state', { store, path: 'customer.ada@example.com', at: id })).toContain(
      'The path stops at customer, which has the key ["ada@example.com"].',
    );
  });
});

async function importWithCustomer(seam: SeamThree, key: string, value: unknown) {
  const shop = readFixture('shop');
  const entries = shop['entries'] as Record<string, unknown>[];
  const last = entries.findLast((entry) => entry['kind'] === 'change')!;
  const before = entries[entries.indexOf(last) - 1]!;
  const store = (shop['instances'] as { name: string }[])[last['store'] as number]!.name;
  const changed = {
    ...last,
    patch: [
      { op: 'add', path: '/customer', value: {} },
      { op: 'add', path: `/customer/${key}`, value },
    ],
  };
  const path = seam.file(
    'customer.whystate.json',
    JSON.stringify({ ...shop, entries: entries.map((entry) => (entry === last ? changed : entry)) }),
  );
  await seam.agent.call('import_session', { path });
  return { store, before: before['id'] as number, id: last['id'] as number };
}
