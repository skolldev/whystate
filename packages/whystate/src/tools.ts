import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { CONFIDENCE_LEVELS, formatStatePath, tagExamples } from '@whystate/protocol';
import { errorMessage, type Answer } from './daemon-api.ts';
import { importFile } from './import-file.ts';
import { DEFAULT_LIST_LIMIT, ENTRY_KINDS, type SessionExport } from './sessions.ts';

export type AnswerFn = (tool: string, args: Record<string, unknown>) => Promise<Answer>;

export interface Tool {
  name: string;
  description: string;
  inputSchema?: z.ZodRawShape;
  writesApp: boolean;
  annotations: ToolAnnotations;
  run(args: Record<string, unknown>, answer: AnswerFn): Promise<Answer>;
}

export function jsonSchemaOf(tool: Tool): Record<string, unknown> {
  if (tool.inputSchema === undefined) return { type: 'object', properties: {} };
  const schema: Record<string, unknown> = z.toJSONSchema(z.object(tool.inputSchema), { target: 'draft-07', io: 'input' });
  delete schema['$schema'];
  return withoutSafeIntegerBounds(schema) as Record<string, unknown>;
}

function withoutSafeIntegerBounds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSafeIntegerBounds);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, bound]) => !(key === 'maximum' && bound === Number.MAX_SAFE_INTEGER) && !(key === 'minimum' && bound === Number.MIN_SAFE_INTEGER))
      .map(([key, inner]) => [key, withoutSafeIntegerBounds(inner)]),
  );
}

export function parseInput(tool: Tool, input: Record<string, unknown>): z.ZodSafeParseResult<Record<string, unknown>> {
  const shape = tool.inputSchema ?? {};
  const given = Object.fromEntries(
    Object.entries(input).filter(
      ([key, value]) =>
        key === 'equals' || !Object.hasOwn(shape, key) || (value !== null && !(Array.isArray(value) && value.length === 0)),
    ),
  );
  return z.strictObject(shape).safeParse(given);
}

function defineTool<S extends z.ZodRawShape>(tool: {
  name: string;
  description: string;
  inputSchema: S;
  writesApp?: boolean;
  annotations?: ToolAnnotations;
  run: (args: z.infer<z.ZodObject<S>>, answer: AnswerFn) => Promise<Answer>;
}): Tool {
  return {
    writesApp: false,
    annotations: { readOnlyHint: true },
    ...tool,
    run: (args, answer) => tool.run(args as z.infer<z.ZodObject<S>>, answer),
  };
}

function forwarded(name: string, description: string, inputSchema?: z.ZodRawShape): Tool {
  return {
    name,
    description,
    inputSchema,
    writesApp: false,
    annotations: { readOnlyHint: true },
    run: (args, answer) => answer(name, args),
  };
}

const examples = tagExamples();

export const INSTRUCTIONS = [
  'whystate records, in dev mode, each state change of the NgRx SignalStores of an Angular app that use `withWhyState()`, with its cause. ' +
    'It can say when and why a value changed, where reading the code can only guess.',
  'A session is one browser tab that ran the app, or an imported export. ' +
    'Its log is a list of entries with rising ids, of kind `change` (one state update), `created` or `destroyed` (a store instance), `navigation`, `event` (an NgRx event) or `reload`. ' +
    '`at`, `from`, `to`, `since` and `id` take entry ids from results. ' +
    'The log is capped: the busiest store loses the oldest changes of its most frequent cause first, so ids have gaps, counts can be too low and history can miss changes.',
  "A store is named by its name (`cart`) or by one instance's id (`cart#2`). " +
    "A name follows the store's instances across reloads as one history; where several were alive together, the error lists the ids to choose from.",
  "A change's cause has a confidence. `exact`: made inside the chain shown, such as `cart.checkout > [Order] placed`. " +
    '`likely`: made later, while one async method was still running; its chain is a guess. ' +
    '`ambiguous`: several were running, and any of the chains listed may be the one. `unknown`: none was running.',
  `Values JSON cannot hold are tagged, such as \`${examples.date}\`. ` +
    `\`${examples.omitted}\` marks a value left out for size: get_state with its path returns it.`,
  'Without `session`, a tool answers from the tab the person used last.',
].join('\n\n');

const quotingHint = `Quote a key that contains a dot or bracket: \`${formatStatePath(['users', 'a.b', 'name'])}\`.`;

const session = z.string().optional().describe('From list_sessions. Omit it for the default session.');

const store = z.string().describe('A store name (`cart`) or an instance id (`cart#2`).');

const idOrTime = z.union([z.number().int().nonnegative(), z.string()]).optional();

const since = (what: string) =>
  idOrTime.describe(`Only ${what} after this entry id (0 for the start of the log), or at or after this ISO time.`);

const entryId = z.number().int().positive();

const limit = z.number().int().positive().default(DEFAULT_LIST_LIMIT);

const entryFilters = {
  store: z.string().optional().describe('Only entries of this store: a name (`cart`) or an instance id (`cart#2`).'),
  cause: z
    .string()
    .optional()
    .describe(
      'Only changes whose chain includes this: a store method (`checkout` or `cart.checkout`), an event type (`[Order] placed`) or a `causedBy` label.',
    ),
  path: z
    .string()
    .optional()
    .describe(`Only changes that touched this path, such as \`items[0].price\`: the path itself, a parent of it or anything inside it. ${quotingHint}`),
  since: since('entries'),
  confidence: z.array(z.enum(CONFIDENCE_LEVELS)).optional().describe('Only changes whose cause has one of these confidence levels.'),
  kind: z.array(z.enum(ENTRY_KINDS)).optional(),
  excludeStore: z
    .array(z.string())
    .optional()
    .describe('Leaves out the entries of these stores, by name or instance id, such as a store a timer changes many times a second.'),
};

export const TOOLS: readonly Tool[] = [
  forwarded(
    'list_sessions',
    'Lists the sessions the whystate daemon holds: one per browser tab that ran the app, and one per imported export. ' +
      'The one marked `default` answers when a tool is called without `session`.',
  ),

  forwarded(
    'list_stores',
    'Lists the store instances alive in a session, with the component that provides each. ' +
      "Pass an instance's `id` or its `name` as `store` to other tools.",
    {
      includeDestroyed: z.boolean().optional().describe('Also lists destroyed instances, such as those from before a reload.'),
      session,
    },
  ),

  forwarded('get_state', 'Returns the state of a store, or the value at a path within it, now or as of an entry in the log.', {
    store,
    path: z.string().optional().describe(`A path into the state, such as \`items[0].price\`. ${quotingHint} Omit it for the whole state.`),
    at: entryId
      .optional()
      .describe(
        'An entry id, of any store: returns the state right after that entry, so `N-1` gives the state before entry N. Omit it for the current state.',
      ),
    session,
  }),

  forwarded(
    'list_entries',
    'Lists the log of a session: state changes with the paths they changed and their cause, store instances created and destroyed, navigations, NgRx events and reloads. ' +
      'Returns the newest `limit` matches in log order, or with `since` the first `limit` after it, and the `total` that matched. ' +
      'For counts instead of entries, use summarize_entries. For one entry in full, with values and arguments, use get_entry. For one value over time, use path_history.',
    { ...entryFilters, limit, session },
  ),

  forwarded(
    'summarize_entries',
    'Counts the entries list_entries would list for the same filters, all of them rather than a page: by kind, by store, by cause confidence and by the most frequent cause chains. ' +
      'Use it to see where the changes in a session come from before listing them.',
    { ...entryFilters, session },
  ),

  forwarded(
    'path_history',
    "Shows how the value at a path in a store evolved: its value when the store was created, and again after each reload, then after each change that touched it, with that change's cause, and after each run of `dropped changes`. " +
      'Returns the newest `limit` items in log order, or with `since` the first `limit` after it. ' +
      'To find only when the value first met a condition, use find_first.',
    {
      store,
      path: z.string().describe(`A path into the state, such as \`items[0].price\`. ${quotingHint} An empty path follows the whole state.`),
      since: since('items'),
      limit,
      session,
    },
  ),

  forwarded(
    'find_first',
    "Finds the first change after which the value at a path in a store met a condition, such as when `total` became NaN, and gives that change's cause. " +
      "The search starts at the store's oldest entry in the log, earlier page loads included, or at `since`. " +
      'If the value already meets the condition there, or first meets it `among dropped changes`, the answer says so and names no change. ' +
      'For what made a value what it is now, use path_history: its newest items are the latest changes. Pass `equals` or `matches`.',
    {
      store,
      path: z.string().describe(`A path into the state, such as \`items[0].price\`. ${quotingHint}`),
      equals: z
        .unknown()
        .optional()
        .describe(
          'Met when the value equals this one. Pass the value itself as get_state shows it, not JSON inside a string: ' +
            `\`null\`, \`7\`, \`"Rome"\`, or \`${examples.nan}\` for NaN.`,
        ),
      matches: z
        .string()
        .optional()
        .describe('Met when the value is a string this JavaScript regular expression matches anywhere, such as `^Ro` or `(?i:rome)`.'),
      since: idOrTime.describe('Start the search at this entry id or ISO time: the value there is the start, and later changes are tested.'),
      session,
    },
  ),

  forwarded(
    'diff',
    "Shows what differs in a store's state between two entries, or between an entry and now: each path that differs, with its value before and after. " +
      'It compares the two states, so a value that changed and changed back is not listed. For the changes in between, use list_entries.',
    {
      store,
      from: entryId.describe('An entry id, of any store: the state right after it is the `before` side.'),
      to: entryId.optional().describe('An entry id for the `after` side. Omit it for the current state.'),
      path: z.string().optional().describe(`Limits the diff to the value at this path, such as \`items[0]\`. ${quotingHint}`),
      session,
    },
  ),

  forwarded(
    'get_entry',
    "Returns one log entry in full. For a change it adds the values before and after, the arguments and payloads in its cause, and the app's stack frames. " +
      'For an NgRx event: its payload and, if it was dispatched from async work, its `origin`. ' +
      'A `likely` or `ambiguous` cause or origin is a guess from the async methods running at the time. For an `unknown` cause, the stack frames are the only lead.',
    {
      id: entryId.describe("An entry id from another tool's result."),
      session,
    },
  ),

  defineTool({
    name: 'export_session',
    description: 'Saves the log of a session to a new JSON file that import_session can load again, such as to attach to a bug report.',
    inputSchema: {
      path: z.string().min(1).describe('Where to write the file, such as `bug-42.whystate.json`. An existing file is never overwritten.'),
      session,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run({ path, session }, answer) {
      const file = resolve(path);
      const { result, notice } = await answer('export_session', { session });
      const document = result as SessionExport;
      try {
        await writeFile(file, `${JSON.stringify(document)}\n`, { flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error(`${file} already exists, and export_session never overwrites a file. Pass another path.`, { cause: error });
        }
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(`Can't write ${file}: the folder ${dirname(file)} doesn't exist. Create it, or pass a path in a folder that exists.`, {
            cause: error,
          });
        }
        throw new Error(`Can't write ${file}: ${errorMessage(error)}`, { cause: error });
      }
      return { result: { path: file, entryCount: document.entries.length, session: document.session.id }, notice };
    },
  }),

  defineTool({
    name: 'import_session',
    description:
      'Loads a file written by export_session as a new session, and returns its id to pass as `session`. ' +
      'Its entries keep their ids, so ids quoted in a bug report still match.',
    inputSchema: {
      path: z.string().min(1).describe('The export file to load.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    async run({ path }, answer) {
      return { result: await importFile(path, async (tool, args) => (await answer(tool, args)).result) };
    },
  }),
];
