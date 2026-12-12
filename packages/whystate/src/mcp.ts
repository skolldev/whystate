import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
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
        'Lists the store instances of a session, with ids like `cart#2` and whether each is alive or destroyed. Pass an id or a name as `store` to other tools.',
      inputSchema: { session },
      annotations: { readOnlyHint: true },
    },
    (args) => forward('list_stores', args),
  );

  server.registerTool(
    'get_state',
    {
      description:
        'Returns the current state of a store instance, or the value at a path within it (`items[0].price` or `items.0.price`). ' +
        'Values JSON cannot hold are tagged: `{ $type: "Date", value }`, `{ $type: "Map", entries: [[key, value]] }`, `{ $type: "Set", values }`, ' +
        '`{ $type: "Number", value: "NaN" }`, `{ $type: "BigInt", value }`. Class instances carry `$class`. ' +
        '`{ $type: "Function", name }`, `{ $type: "Circular", path }` (path of the value it repeats), `{ $type: "Excluded" }` (left out by the store) and `{ $type: "Unserializable", reason }` are markers.',
      inputSchema: {
        store: z.string().describe('A store instance id such as `cart#2`, or a store name such as `cart` when it has one live instance.'),
        path: z.string().optional().describe('A path into the state. Omit it for the whole state.'),
        session,
      },
      annotations: { readOnlyHint: true },
    },
    (args) => forward('get_state', args),
  );

  await server.connect(new StdioServerTransport());

  // Start the daemon now rather than on the first tool call, so apps can connect to it.
  daemon.ensureRunning().catch((error: unknown) => {
    console.error(`whystate: ${errorMessage(error)}`);
  });
}
