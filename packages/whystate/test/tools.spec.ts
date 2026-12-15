import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixturePath, readFixture, useSeamThree } from './harness.ts';

describe('the tools, as tools/list gives them', () => {
  const seam = useSeamThree();

  it('are named for what they return', async () => {
    expect((await seam.agent.tools()).map((tool) => tool.name)).toEqual([
      'list_sessions',
      'list_stores',
      'get_state',
      'list_entries',
      'summarize_entries',
      'path_history',
      'find_first',
      'diff',
      'get_entry',
      'export_session',
      'import_session',
    ]);
  });

  it('carry plain schemas: no $schema, no references, no safe-integer bounds', async () => {
    const listed = JSON.stringify(await seam.agent.tools());

    for (const noise of ['"$schema"', '"$ref"', '"definitions"', '"$defs"', '9007199254740991']) expect(listed).not.toContain(noise);
  });

  it('take any JSON value as equals, and default limit to 50', async () => {
    const schema = (name: string) => seam.agent.tools().then((tools) => tools.find((tool) => tool.name === name)!.inputSchema);
    const properties = (inputSchema: Record<string, unknown>) => inputSchema['properties'] as Record<string, Record<string, unknown>>;

    const findFirst = properties(await schema('find_first'));
    expect(findFirst['equals']).not.toHaveProperty('type');
    expect(findFirst['equals']).not.toHaveProperty('anyOf');
    expect(findFirst).not.toHaveProperty('condition');
    expect(Object.keys(properties(await schema('diff')))).toEqual(expect.arrayContaining(['from', 'to']));
    for (const name of ['list_entries', 'path_history']) {
      expect(properties(await schema(name))['limit']).toMatchObject({ type: 'integer', default: 50 });
      expect((await schema(name))['required'] ?? []).not.toContain('limit');
    }
  });
});

describe('the results', () => {
  const seam = useSeamThree('shop');

  it('are compact JSON', async () => {
    const text = await seam.agent.text('list_entries');

    expect(text).toBe(JSON.stringify(JSON.parse(text)));
  });

  it('mark exactly one session as the default, also when all are imported', async () => {
    const { session } = (await seam.agent.call('import_session', { path: fixturePath('capped') })) as { session: string };

    expect(await seam.agent.call('list_sessions')).toEqual([
      expect.objectContaining({ id: session, default: true }),
      expect.objectContaining({ id: seam.session, default: false }),
    ]);
  });

  it('count the entries of an export and an import as entryCount', async () => {
    const { total } = (await seam.agent.call('list_entries', { limit: 1 })) as { total: number };
    const path = join(dirname(seam.file('placeholder', '')), 'exported.whystate.json');

    const exported = await seam.agent.call('export_session', { path });
    const imported = await seam.agent.call('import_session', { path });

    expect(exported).toEqual({ path, entryCount: total, session: seam.session });
    expect(imported).toEqual({ session: expect.any(String), entryCount: total, exportedAt: expect.any(String) });
  });

  it("leave out the stack of a change the app captured none of its own frames for", async () => {
    const document = readFixture('shop') as { entries: { id: number; kind: string; stack?: string }[] };
    const [first, second] = document.entries.filter((entry) => entry.kind === 'change');
    first!.stack = '';
    const { session } = (await seam.agent.call('import_session', { path: seam.file('no-stack.whystate.json', JSON.stringify(document)) })) as {
      session: string;
    };

    expect(await seam.agent.call('get_entry', { id: first!.id, session })).not.toHaveProperty('stack');
    expect(await seam.agent.call('get_entry', { id: second!.id, session })).toHaveProperty('stack', second!.stack);
  });
});
