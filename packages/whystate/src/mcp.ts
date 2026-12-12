import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CAUSE_GUIDE, TAGGED_VALUES_GUIDE } from '@whystate/protocol';
import { DaemonClient, errorMessage } from './daemon-api.ts';

/**
 * Serves MCP over stdio. Holds no data: every tool call is forwarded to the
 * daemon, which is started in the background if it isn't running (ADR 21).
 * All tools are read-only (ADR 4).
 */
export async function serveMcp(port: number): Promise<void> {
  const daemon = new DaemonClient(port);
  const server = new McpServer({ name: 'whystate', version: '0.0.0' });

  const forward = async (tool: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    try {
      const response = await daemon.query(tool, args);
      if ('error' in response) return { isError: true, content: [{ type: 'text', text: response.error }] };
      return { content: [{ type: 'text', text: JSON.stringify(response.result, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: errorMessage(error) }] };
    }
  };

  server.registerTool(
    'list_sessions',
    {
      description:
        'Lists the app sessions (one per browser tab) the whystate daemon knows about, newest activity first. Other tools default to the one marked mostRecentlyActive.',
      annotations: { readOnlyHint: true },
    },
    () => forward('list_sessions', {}),
  );

  const session = z
    .string()
    .optional()
    .describe('A session id from list_sessions. Defaults to the most recently active session.');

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

  server.registerTool(
    'get_state',
    {
      description:
        'Returns the state of a store instance, or the value at a path within it (`items[0].price` or `items.0.price`): the current state, or with `at` the state as of an entry in the log. ' +
        TAGGED_VALUES_GUIDE,
      inputSchema: {
        store: z
          .string()
          .describe(
            'A store instance id such as `cart#2`, or a store name such as `cart`. A name picks its one live instance (at `at`, if given); if there are several, or none and several destroyed ones, the error lists the ids to choose from.',
          ),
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
        since: z
          .union([z.number().int().positive(), z.string()])
          .optional()
          .describe('Only entries after this entry id, or at or after this ISO time.'),
        limit: z.number().int().positive().max(1000).optional().describe('At most this many entries. Defaults to 50.'),
        session,
      },
      annotations: { readOnlyHint: true },
    },
    (args) => forward('list_changes', args),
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

  await server.connect(new StdioServerTransport());

  // Start the daemon now rather than on the first tool call, so apps can connect to it.
  daemon.ensureRunning().catch((error: unknown) => {
    console.error(`whystate: ${errorMessage(error)}`);
  });
}
