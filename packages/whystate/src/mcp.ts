import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonClient, errorMessage } from './daemon-api.ts';
import { MCP_FRONT_END, tools, type Tool } from './tools.ts';
import { WHYSTATE_VERSION } from './version.ts';

/**
 * Serves the tools (`tools.ts`) over MCP on stdio. Holds no data: every tool
 * call is forwarded to the daemon, which is started in the background if it
 * isn't running (ADR 21). Tools that change the app aren't served (ADR 4);
 * none exist yet, and the flag that turns them on comes with the first one.
 *
 * `maxEntries` is the log cap of a daemon this process starts. A daemon that
 * was already running keeps its own; if `maxEntries` was given, one line on
 * stderr says so (stdout carries MCP).
 */
export async function serveMcp(port: number, { maxEntries }: { maxEntries?: number } = {}): Promise<void> {
  const daemon = new DaemonClient(port, { maxEntries });
  const server = new McpServer({ name: 'whystate', version: WHYSTATE_VERSION });

  /**
   * Shows a tool's result, or its error, to the agent: the result as one block
   * of JSON, always first, then the daemon's notice, if any, as a second block.
   */
  const call = async (tool: Tool, args: Record<string, unknown>): Promise<CallToolResult> => {
    try {
      const { result, notice } = await tool.run(args, (name, input) => daemon.answer(name, input));
      const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(result, null, 2) }];
      if (notice !== undefined) content.push({ type: 'text', text: notice });
      return { content };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: errorMessage(error) }] };
    }
  };

  for (const tool of tools(MCP_FRONT_END)) {
    if (tool.writesApp) continue;
    const config = { description: tool.description, annotations: tool.annotations };
    if (tool.inputSchema === undefined) {
      server.registerTool(tool.name, config, () => call(tool, {}));
    } else {
      server.registerTool(tool.name, { ...config, inputSchema: tool.inputSchema }, (args: Record<string, unknown>) => call(tool, args));
    }
  }

  await server.connect(new StdioServerTransport());

  // Start the daemon now rather than on the first tool call, so apps can connect to it.
  daemon.ensureRunning().then(
    (alreadyRunning) => {
      if (alreadyRunning && maxEntries !== undefined) {
        console.error(
          `whystate: a daemon is already running on port ${port} (pid ${alreadyRunning.pid}), so --max-entries ${maxEntries} does not apply: it keeps its own cap. ` +
            `To apply it, stop that daemon and restart this MCP server, which then starts one with --max-entries ${maxEntries}.`,
        );
      }
    },
    (error: unknown) => {
      console.error(`whystate: ${errorMessage(error)}`);
    },
  );
}
