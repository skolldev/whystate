import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DaemonClient, errorMessage } from './daemon-api.ts';
import { jsonSchemaOf, MCP_FRONT_END, parseInput, tools, type Tool } from './tools.ts';
import { WHYSTATE_VERSION } from './version.ts';

/**
 * Serves the tools (`tools.ts`) over MCP on stdio. Holds no data: every tool
 * call is forwarded to the daemon, which is started in the background if it
 * isn't running (ADR 21). Tools that change the app aren't served (ADR 4);
 * none exist yet, and the flag that turns them on comes with the first one.
 *
 * It answers `tools/list` and checks inputs itself, rather than through the
 * SDK's `McpServer`, so that the schemas agents read are the registry's
 * (`jsonSchemaOf`) and inputs are read as `whystate query` reads them
 * (`parseInput`).
 *
 * `maxEntries` is the log cap of a daemon this process starts. A daemon that
 * was already running keeps its own; if `maxEntries` was given, one line on
 * stderr says so (stdout carries MCP).
 */
export async function serveMcp(port: number, { maxEntries }: { maxEntries?: number } = {}): Promise<void> {
  const daemon = new DaemonClient(port, { maxEntries });
  const server = new Server({ name: 'whystate', version: WHYSTATE_VERSION }, { capabilities: { tools: {} } });
  const served = tools(MCP_FRONT_END).filter((tool) => !tool.writesApp);
  const listed: McpTool[] = served.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: jsonSchemaOf(tool) as McpTool['inputSchema'],
    annotations: tool.annotations,
  }));

  /**
   * Shows a tool's result, or its error, to the agent: the result as one block
   * of compact JSON, always first, then the daemon's notice, if any, as a second block.
   */
  const call = async (tool: Tool, args: Record<string, unknown>): Promise<CallToolResult> => {
    try {
      const { result, notice } = await tool.run(args, (name, input) => daemon.answer(name, input));
      const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(result) }];
      if (notice !== undefined) content.push({ type: 'text', text: notice });
      return { content };
    } catch (error) {
      return refusal(errorMessage(error));
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listed }));
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    const tool = served.find((candidate) => candidate.name === request.params.name);
    if (tool === undefined) return refusal(`No tool named ${request.params.name}. tools/list lists them.`);
    const checked = parseInput(tool, request.params.arguments ?? {});
    if (!checked.success) return refusal(`Invalid input for ${tool.name}: ${z.prettifyError(checked.error)}`);
    return call(tool, checked.data);
  });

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

function refusal(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}
