import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DaemonClient, errorMessage } from './daemon-api.ts';
import { INSTRUCTIONS, jsonSchemaOf, parseInput, TOOLS, type Tool } from './tools.ts';
import { WHYSTATE_VERSION } from './version.ts';

export async function serveMcp(port: number, { maxEntries }: { maxEntries?: number } = {}): Promise<void> {
  const daemon = new DaemonClient(port, 'this MCP server', { maxEntries });
  const server = new Server({ name: 'whystate', version: WHYSTATE_VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  const served = TOOLS.filter((tool) => !tool.writesApp);
  const listed: McpTool[] = served.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: jsonSchemaOf(tool) as McpTool['inputSchema'],
    annotations: tool.annotations,
  }));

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
