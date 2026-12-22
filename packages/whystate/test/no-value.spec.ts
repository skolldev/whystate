import { describe, expect, it } from 'vitest';
import { readFixture, useSeamThree } from './harness.ts';

const CART_KEYS = 'items, total, customer, discounts, placedAt, shipping, handling';

describe('a path with no value', () => {
  const seam = useSeamThree('shop');

  async function matched() {
    const created = (await seam.entries()).find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
    const [berlin, , clear, rome] = await seam.changes('cart', 'customer');
    const newest = (await seam.changes('cart')).at(-1)!;
    return { created, berlin: berlin!, clear: clear!, rome: rome!, newest };
  }

  it('in get_state is refused saying where the path stops and what is there', async () => {
    const { clear } = await matched();
    const error = (path: string, at?: number) => seam.agent.callError('get_state', { store: 'cart', path, at });

    expect(await error('totl')).toBe(`cart#1 has no value at totl. The state has the keys ${CART_KEYS}.`);
    expect(await error('customer.address.town')).toBe(
      'cart#1 has no value at customer.address.town. The path stops at customer.address, which has the keys city, zip.',
    );
    expect(await error('customer.address.city', clear.id)).toBe(
      'cart#1 has no value at customer.address.city. The path stops at customer, which is null.',
    );
    expect(await error('items[7].price')).toContain('The path stops at items, which is an array of 2 elements.');
    expect(await error('items[0].price.amount')).toContain('The path stops at items[0].price, which is a number.');
  });

  it('in path_history is refused saying where the path got furthest', async () => {
    const { newest } = await matched();

    expect(await seam.agent.callError('path_history', { store: 'cart', path: 'totl' })).toBe(
      `cart#1 has no value at totl, and no change in the log gave it one. At #${newest.id}, the state has the keys ${CART_KEYS}.`,
    );
    expect(await seam.agent.callError('path_history', { store: 'cart', path: 'customer.nme' })).toContain(
      `At #${newest.id}, the path stops at customer, which has the keys name, address.`,
    );
    expect(await seam.agent.callError('path_history', { store: 'cart', path: 'placedAt.value.year' })).toContain(
      'the path stops at placedAt.value, which is a string.',
    );
  });

  it('in path_history below a value that is always null, says so', async () => {
    const path = seam.file('null.json', await untilCustomer());
    const { session } = (await seam.agent.call('import_session', { path })) as { session: string };

    for (const [tool, args] of [
      ['path_history', {}],
      ['find_first', { equals: 'Ada' }],
    ] as const) {
      expect(await seam.agent.callError(tool, { store: 'cart', path: 'customer.name', session, ...args })).toMatch(
        /At #\d+, the path stops at customer, which is null\.$/,
      );
    }
  });

  it('in find_first is refused saying where the path got furthest', async () => {
    const { newest } = await matched();

    expect(await seam.agent.callError('find_first', { store: 'cart', path: 'customer.nme', equals: 'Ada' })).toContain(
      `At #${newest.id}, the path stops at customer, which has the keys name, address.`,
    );
  });

  it('in path_history describes the newest state, also when that change did not touch the path', async () => {
    const { newest } = await matched();

    expect(await seam.agent.callError('path_history', { store: 'cart', path: 'items[1].tags.vals' })).toContain(
      `At #${newest.id}, the path stops at items[1].tags, which has the keys $type, values.`,
    );
    expect(await seam.agent.callError('path_history', { store: 'cart', path: 'discounts.entries[0][5]' })).toContain(
      `At #${newest.id}, the path stops at discounts.entries[0], which is an array of 2 elements.`,
    );
  });

  it('in diff is refused saying where the path got furthest at the two points', async () => {
    const { created, clear, rome } = await matched();
    const error = (args: Record<string, unknown>) => seam.agent.callError('diff', { store: 'cart', ...args });

    expect(await error({ from: created.id, to: clear.id, path: 'customer.name' })).toBe(
      `cart#1 has no value at customer.name at #${created.id}, nor at #${clear.id}. At #${clear.id}, the path stops at customer, which is null.`,
    );
    expect(await error({ from: rome.id, to: clear.id, path: 'customer.nme' })).toContain(
      `At #${rome.id}, the path stops at customer, which has the keys name, address.`,
    );
    expect(await error({ from: created.id, path: 'customer.nme' })).toContain(
      'nor now. Now, the path stops at customer, which has the keys name, address.',
    );
  });

  async function untilCustomer(): Promise<string> {
    const { berlin } = await matched();
    const document = readFixture('shop') as {
      session: object;
      instances: { createdEntry: number }[];
      entries: { id: number }[];
    };
    const entries = document.entries.filter((entry) => entry.id < berlin.id);
    const lastEntryId = entries.at(-1)!.id;
    return JSON.stringify({
      ...document,
      session: { ...document.session, lastEntryId },
      instances: document.instances.slice(0, 1),
      stores: [0],
      entries,
    });
  }
});

describe('a path with no value in an object with many keys', () => {
  const seam = useSeamThree();

  it('is refused listing the first keys and how many more there are', async () => {
    const document = readFixture('capped') as { instances: { base: Record<string, unknown> }[] };
    const discounts = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`code${index}`, index]));
    document.instances[0]!.base['discounts'] = discounts;
    const entries = (document as unknown as { entries: { state?: Record<string, unknown> }[] }).entries;
    for (const entry of entries) if (entry.state !== undefined) entry.state['discounts'] = discounts;
    await seam.agent.call('import_session', { path: seam.file('many.json', JSON.stringify(document)) });

    const error = await seam.agent.callError('get_state', { store: 'cart', path: 'discounts.missing' });

    expect(error).toContain('the keys code0, code1,');
    expect(error).toMatch(/code49 and 10 more\.$/);
  });
});
