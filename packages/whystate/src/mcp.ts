import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CAUSE_GUIDE, TAGGED_VALUES_GUIDE } from '@whystate/protocol';
import { DaemonClient, errorMessage } from './daemon-api.ts';
import type { SessionExport } from './sessions.ts';
import { WHYSTATE_VERSION } from './version.ts';

/**
 * Serves MCP over stdio. Holds no data: every tool call is forwarded to the
 * daemon, which is started in the background if it isn't running (ADR 21).
 * No tool changes the app (ADR 4). Export files are read and written here,
 * in this process's working directory, never by the daemon (ADR 6).
 */
export async function serveMcp(port: number): Promise<void> {
  const daemon = new DaemonClient(port);
  const server = new McpServer({ name: 'whystate', version: WHYSTATE_VERSION });

  /** Runs a query on the daemon, throwing the daemon's error if it refuses. */
  const ask = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const response = await daemon.query(tool, args);
    if ('error' in response) throw new Error(response.error);
    return response.result;
  };

  /** Shows a tool's result, or its error, to the agent. */
  const answer = async (run: () => Promise<unknown>): Promise<CallToolResult> => {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await run(), null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: errorMessage(error) }] };
    }
  };

  const forward = (tool: string, args: Record<string, unknown>) => answer(() => ask(tool, args));

  server.registerTool(
    'list_sessions',
    {
      description:
        'Lists the sessions the whystate daemon knows about. Live sessions come first, one per app instance (browser tab), newest activity first, each `connected` or not. ' +
        'Imported sessions, loaded from an export with import_session, come after them, most recently imported first: each has `imported: true` and `exportedAt`, the time it was exported, keeps the `url`, `firstSeenAt` and `lastActiveAt` of the session that was exported, and is never connected. ' +
        'Other tools default to the live session marked mostRecentlyActive; when there is no live session, to the most recently imported one. An imported session is never mostRecentlyActive.',
      annotations: { readOnlyHint: true },
    },
    () => forward('list_sessions', {}),
  );

  const session = z
    .string()
    .optional()
    .describe(
      'A session id from list_sessions. Defaults to the most recently active live session, or, when there is no live session, the most recently imported one.',
    );

  server.registerTool(
    'list_stores',
    {
      description:
        'Lists the store instances of a session, with ids like `cart#2`, the component that provides each one (null for stores provided outside a component) and whether each is alive or destroyed. ' +
        'Pass an id or a name as `store` to other tools. Destroyed instances stay listed while their destruction is still in the log.',
      inputSchema: { session },
      annotations: { readOnlyHint: true },
    },
    (args) => forward('list_stores', args),
  );

  /** A store instance named by id or by name, resolved as get_state resolves it; `when` says at which point a name is resolved. */
  const storeRef = (when: string) =>
    z
      .string()
      .describe(
        `A store instance id such as \`cart#2\`, or a store name such as \`cart\`. A name picks its one live instance${when}; if there are several, or none and several destroyed ones, the error lists the ids to choose from.`,
      );

  /** Paging, as list_changes pages: `what` names the things paged. */
  const since = (what: string) =>
    z
      .union([z.number().int().positive(), z.string()])
      .optional()
      .describe(`Only ${what} after this entry id, or at or after this ISO time.`);
  const limit = (what: string) =>
    z.number().int().positive().max(1000).optional().describe(`At most this many ${what}. Defaults to 50.`);

  server.registerTool(
    'get_state',
    {
      description:
        'Returns the state of a store instance, or the value at a path within it (`items[0].price` or `items.0.price`): the current state, or with `at` the state as of an entry in the log. ' +
        TAGGED_VALUES_GUIDE,
      inputSchema: {
        store: storeRef(' (at `at`, if given)'),
        path: z.string().optional().describe('A path into the state. Omit it for the whole state.'),
        at: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'An entry id from list_changes. Returns the state right after that entry. It can be any entry in the session, not only one of this store. ' +
              'It is an error if the store instance did not exist yet at that entry, or if the entry has been dropped from the log because the log keeps only the newest entries. ' +
              'Omit it for the current state.',
          ),
        session,
      },
      annotations: { readOnlyHint: true },
    },
    (args) => forward('get_state', args),
  );

  server.registerTool(
    'list_changes',
    {
      description:
        'Lists the event log of a session, oldest first. Each entry has an id, a `kind` and a time. ' +
        'Kind `change` is one state change (each patchState is one), with the paths it changed, its cause and the `route` (URL) the app was on, null before the first navigation or without the router; kinds `created` and `destroyed` record a store instance starting and ending, and `created` names the providing component if any. ' +
        'In apps that use the router, kind `navigation` records the app moving to a `route` (URL after redirects); it has no store, and a store, path or method filter leaves it out. ' +
        'In apps that use the NgRx events plugin, kind `event` records an event dispatched to the app\'s global dispatcher, with its type in `event` (such as `[Cart] itemAdded`); ' +
        'it comes before the changes its `withReducer` handlers made, which have it in their chain. It has no store, and a store, path or method filter leaves it out. ' +
        CAUSE_GUIDE +
        ' An `exact` or `likely` cause names its chain in `chain`, method names and event types joined by ` > `; an `ambiguous` one lists each candidate\'s chain in `candidates`. ' +
        'Without `since` it returns the newest `limit` matches; with `since`, the first `limit` matches after it. Use get_change for the details of one, including the arguments of each call.',
      inputSchema: {
        store: z.string().optional().describe('Only entries of this store: an instance id such as `cart#2`, or a name such as `cart` for all its instances.'),
        method: z
          .string()
          .optional()
          .describe(
            'Only changes caused by a call of this store method, such as `checkout`, anywhere in their chain: directly, or through the methods it called and the events it dispatched. ' +
              'An `ambiguous` change matches if the method is in any of its candidates\' chains.',
          ),
        path: z
          .string()
          .optional()
          .describe('Only changes that touched this path (`items[0].price`), including ones that replaced a parent of it (such as the whole `items` array) or changed something inside it. Leaves out entries other than changes.'),
        since: since('entries'),
        limit: limit('entries'),
        session,
      },
      annotations: { readOnlyHint: true },
    },
    (args) => forward('list_changes', args),
  );

  server.registerTool(
    'path_history',
    {
      description:
        'Shows how the value at a path in one store instance evolved, oldest first, in one call. ' +
        'The first item, `kind: "start"`, is the value when the instance was created (`from: "created"`, with the id of its `created` entry), ' +
        'or, if its creation has been dropped from the log because the log keeps only the newest entries, the value right after the oldest entry still in the log (`from: "oldest"`, with that entry\'s id, whatever its kind). ' +
        'After it comes one item, `kind: "change"`, per change of that instance that touched the path: one that set it, replaced a parent of it (such as the whole `items` array) or changed something inside it, the same changes list_changes gives for `path`. ' +
        'Each item has the entry `id`, its `time` and the `value` at the path right after that entry, tagged like state; where the path does not exist then (a missing key, or below a `null`), the item has `absent: true` and no `value`. ' +
        'A change item also has its `cause`: its `confidence`, and the `chain` of an `exact` or `likely` cause, method names and event types joined by ` > `, or each candidate\'s chain in `candidates` for an `ambiguous` one. ' +
        CAUSE_GUIDE +
        ' A destroyed instance\'s history ends with its last change; list_stores says when it was destroyed. ' +
        'It is an error if the path has no value at any item, such as a misspelt path. ' +
        'Without `since` it returns the newest `limit` items; with `since`, the first `limit` items after it, so the start item is left out when it is older than `since` or than the newest `limit` changes. ' +
        'Pass an item\'s id to get_change for the change in full, or as `at` to get_state for the whole state then. ' +
        TAGGED_VALUES_GUIDE,
      inputSchema: {
        store: storeRef(''),
        path: z.string().describe('A path into the state, such as `items[0].price` or `items.0.price`.'),
        since: since('items'),
        limit: limit('items'),
        session,
      },
      annotations: { readOnlyHint: true },
    },
    (args) => forward('path_history', args),
  );

  server.registerTool(
    'get_change',
    {
      description:
        'Returns one log entry in full. For a change: its diff (each changed path with its value before and after), its cause, the route it happened on and the stack trace captured when it happened. For a `created` or `destroyed` entry: its store instance, time and providing component. For a `navigation`: its time and route. ' +
        'For an `event`: its time, its type in `event` and its `payload`, tagged like state, left out for an event without one. ' +
        CAUSE_GUIDE +
        " An `exact` or `likely` cause has its `chain` and lists its `calls`, outermost first: each method call's `store` instance, `method` name and `args`, and each dispatched event's type in `event` and its `payload`, all tagged like state. " +
        'An `ambiguous` cause lists its `candidates` in the order they started, each with its `chain` and `calls`. ' +
        TAGGED_VALUES_GUIDE,
      inputSchema: {
        id: z.number().int().positive().describe('An entry id from list_changes.'),
        session,
      },
      annotations: { readOnlyHint: true },
    },
    (args) => forward('get_change', args),
  );

  /** Where a path an agent passed points: a relative one resolves against this process's working directory. */
  const filePath = (description: string) =>
    z
      .string()
      .min(1)
      .describe(
        `${description} A relative path resolves against the working directory of this MCP server, which is normally the project you are working in.`,
      );

  server.registerTool(
    'export_session',
    {
      description:
        'Saves a session to a new JSON file, an export, so that it can be loaded again with import_session, here or on another machine, such as from a bug report. ' +
        'The file holds the export format version, the whystate version that wrote it, the time of the export, the session\'s metadata, and the entries still in its log with the state snapshots they carry: enough for get_state with `at` to work on every entry after import, including the oldest. ' +
        'Exporting a live session copies its log as it stands at that moment; the app keeps recording, and later entries are not in the file. An imported session can be exported again. ' +
        'This MCP server writes the file; the daemon never touches disk. ' +
        'Returns the absolute `path` of the file, the number of `entries` it holds and the id of the `session` exported. ' +
        'The file\'s layout is internal and may change in any 0.x release: only a whystate that reads the same export format version can import it.',
      inputSchema: {
        path: filePath(
          'Where to write the export, such as `bug-42.whystate.json`. Its folder must exist. An existing file is never overwritten: the call fails instead.',
        ),
        session,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ path, session }) =>
      answer(async () => {
        const file = resolve(path);
        const document = (await ask('export_session', { session })) as SessionExport;
        try {
          await writeFile(file, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(`${file} already exists, and export_session never overwrites a file. Pass another path.`, { cause: error });
          }
          throw new Error(`Can't write ${file}: ${errorMessage(error)}`, { cause: error });
        }
        return { path: file, entries: document.entries.length, session: document.session.id };
      }),
  );

  server.registerTool(
    'import_session',
    {
      description:
        'Loads an export written by export_session into the daemon as a new imported session, and returns its `session` id, the number of `entries` it holds and when it was exported (`exportedAt`). ' +
        'Each import creates a new session with a new id, so importing the same file twice gives two sessions. ' +
        'An imported session is read-only: no app ever connects to it, and it stays until the daemon stops. It keeps the exported entry ids, so ids in a bug report still point at the right entries, ' +
        'and list_stores, get_state, list_changes and get_change answer on it as they did on the session that was exported; an entry that had already been dropped from the log is not in the export. Pass its id as `session`, or use the default when there is no live session. ' +
        'This MCP server reads the file; the daemon never touches disk. ' +
        'A file in another export format version is refused with an error naming both versions, and a file that is not a whystate export is refused before anything is loaded.',
      inputSchema: {
        path: filePath('The export file to load.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ path }) =>
      answer(async () => {
        const file = resolve(path);
        let text: string;
        try {
          text = await readFile(file, 'utf8');
        } catch (error) {
          throw new Error(`Can't read ${file}: ${errorMessage(error)}`, { cause: error });
        }
        let document: unknown;
        try {
          document = JSON.parse(text);
        } catch {
          throw new Error(`Can't import ${file}: This file is not a whystate export: it isn't JSON.`);
        }
        try {
          return await ask('import_session', { export: document });
        } catch (error) {
          throw new Error(`Can't import ${file}: ${errorMessage(error)}`, { cause: error });
        }
      }),
  );

  await server.connect(new StdioServerTransport());

  // Start the daemon now rather than on the first tool call, so apps can connect to it.
  daemon.ensureRunning().catch((error: unknown) => {
    console.error(`whystate: ${errorMessage(error)}`);
  });
}
