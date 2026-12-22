import { describe, expect, it } from 'vitest';
import { readFixture, useSeamThree } from './harness.ts';

describe('an object key made of digits', () => {
  const seam = useSeamThree();

  it.each([
    { key: '7', printed: 'customer[7]' },
    { key: '007', printed: 'customer.007' },
    { key: '1234567890123456789', printed: 'customer.1234567890123456789' },
  ])('$key is listed under a path that get_state and diff accept', async ({ key, printed }) => {
    const shop = readFixture('shop');
    const entries = shop['entries'] as Record<string, unknown>[];
    const last = entries.findLast((entry) => entry['kind'] === 'change')!;
    const before = entries[entries.indexOf(last) - 1]!;
    const store = (shop['instances'] as { name: string }[])[last['store'] as number]!.name;
    const { id } = last;
    const changed = {
      ...last,
      patch: [
        { op: 'add', path: '/customer', value: {} },
        { op: 'add', path: `/customer/${key}`, value: 'Ada' },
      ],
    };
    const path = seam.file(
      'digits.whystate.json',
      JSON.stringify({ ...shop, entries: entries.map((entry) => (entry === last ? changed : entry)) }),
    );
    await seam.agent.call('import_session', { path });

    const listed = (await seam.entries({ store })).find((entry) => entry.id === id)!;
    expect(listed['paths']).toEqual(['customer', printed]);
    expect(await seam.agent.call('get_state', { store, path: printed, at: id })).toBe('Ada');
    expect(await seam.agent.call('diff', { store, from: before['id'], to: id, path: printed })).toMatchObject({
      diff: [{ op: 'add', path: printed, after: 'Ada' }],
    });
  });
});
