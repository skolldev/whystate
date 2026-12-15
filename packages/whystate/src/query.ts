import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { z } from 'zod';
import { DEFAULT_PORT } from '@whystate/protocol';
import { DaemonClient, errorMessage } from './daemon-api.ts';
import { CLI_FRONT_END, parseInput, tools, type Tool } from './tools.ts';

/** How `whystate query` reads a flag's value for an input, from the input's schema. */
type InputKind = 'text' | 'integer' | 'id or time' | 'list' | 'flag' | 'json';

interface Input {
  /** The input's name, which is also its flag (`--excludeStore`), as descriptions name it. */
  name: string;
  kind: InputKind;
  required: boolean;
  description: string;
}

/**
 * `whystate query`: the tools for agents that can't use MCP, one call per run.
 * The tool's result goes to stdout as compact JSON; the daemon's notice, if any, and
 * every error go to stderr, and an error exits with 1. It never starts a
 * daemon: one it started would have no app connected (ADR 21).
 */
export async function runQuery(argv: string[]): Promise<void> {
  const served = tools(CLI_FRONT_END).filter((tool) => !tool.writesApp);
  const [name, ...rest] = argv;

  if (name === undefined || name === '--help' || name === '-h') {
    console.log(toolList(served));
    return;
  }
  const tool = served.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    return fail(
      name.startsWith('-')
        ? `whystate query: name the tool first, as in \`whystate query list_stores\`. Run \`whystate query --help\` for the tools.`
        : `whystate query: no tool named ${name}. Run \`whystate query --help\` for the tools.`,
    );
  }

  const inputs = inputsOf(tool);
  const helpHint = `Run \`whystate query ${tool.name} --help\` for its inputs.`;
  const options: ParseArgsOptionsConfig = {
    port: { type: 'string', short: 'p' },
    help: { type: 'boolean', short: 'h' },
  };
  for (const input of inputs) {
    // A boolean input is a flag without a value: present is true.
    options[input.name] = input.kind === 'flag' ? { type: 'boolean' } : { type: 'string', multiple: input.kind === 'list' };
  }

  let values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  try {
    ({ values } = parseArgs({ args: rest, options, strict: true, allowPositionals: false }));
  } catch (error) {
    return fail(`whystate query ${tool.name}: ${errorMessage(error)}. ${helpHint}`);
  }
  if (values.help === true) {
    console.log(toolHelp(tool, inputs));
    return;
  }

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return fail(`whystate query: invalid port: ${String(values.port)}`);

  const args: Record<string, unknown> = {};
  for (const input of inputs) {
    const value = values[input.name];
    if (value === undefined) continue;
    try {
      args[input.name] = typeof value === 'boolean' ? value : readValue(input, value as string | string[]);
    } catch (error) {
      return fail(`whystate query ${tool.name}: --${input.name} is not JSON: ${errorMessage(error)}. ${helpHint}`);
    }
  }
  const checked = parseInput(tool, args);
  if (!checked.success) {
    return fail(`whystate query ${tool.name}: ${flagNames(z.prettifyError(checked.error), inputs)}\n${helpHint}`);
  }

  const daemon = new DaemonClient(port);
  try {
    const { result, notice } = await tool.run(checked.data, (query, input) => daemon.answer(query, input, { start: false }));
    console.log(JSON.stringify(result));
    if (notice !== undefined) console.error(notice);
  } catch (error) {
    // Not process.exit(1): see runImport in cli.ts.
    fail(`whystate query ${tool.name}: ${errorMessage(error)}`, { exit: false });
  }
}

/** A flag's value as the tool takes it: lists as given, numbers parsed, JSON parsed. */
function readValue(input: Input, value: string | string[]): unknown {
  if (Array.isArray(value)) return value;
  switch (input.kind) {
    case 'integer':
    case 'id or time':
      // Anything that isn't an integer stays a string: a time, or a mistake the schema then names.
      return /^-?\d+$/.test(value) ? Number(value) : value;
    case 'json':
      return JSON.parse(value) as unknown;
    default:
      return value;
  }
}

/** The tool's inputs, in the order its schema lists them, with their flags. */
function inputsOf(tool: Tool): Input[] {
  return Object.entries(tool.inputSchema ?? {}).map(([name, schema]) => {
    let inner = schema as z.ZodType;
    let description = inner.description;
    while (inner instanceof z.ZodOptional || inner instanceof z.ZodDefault) {
      inner = inner.unwrap() as z.ZodType;
      description ??= inner.description;
    }
    return {
      name,
      kind: kindOf(inner),
      required: !(schema as z.ZodType).safeParse(undefined).success,
      description: description ?? '',
    };
  });
}

function kindOf(schema: z.ZodType): InputKind {
  if (schema instanceof z.ZodString) return 'text';
  if (schema instanceof z.ZodNumber) return 'integer';
  if (schema instanceof z.ZodArray) return 'list';
  if (schema instanceof z.ZodBoolean) return 'flag';
  if (schema instanceof z.ZodUnion && schema.options.some((option) => option instanceof z.ZodNumber)) return 'id or time';
  return 'json';
}

/** Zod's messages name inputs by their keys; the person typed flags. */
function flagNames(message: string, inputs: Input[]): string {
  let named = message;
  for (const input of inputs) named = named.replaceAll(`at ${input.name}`, `at --${input.name}`);
  return named;
}

/** The placeholder for a flag's value in usage; a flag without a value has none. */
const PLACEHOLDERS: Record<Exclude<InputKind, 'flag'>, string> = {
  text: '<text>',
  integer: '<n>',
  'id or time': '<id or ISO time>',
  list: '<value>',
  json: '<json>',
};

/** An input's flag as usage shows it: with a placeholder for its value, unless it is a flag without one. */
function flagOf(input: Input): string {
  return input.kind === 'flag' ? `--${input.name}` : `--${input.name} ${PLACEHOLDERS[input.kind]}`;
}

function toolList(served: Tool[]): string {
  const width = Math.max(...served.map((tool) => tool.name.length));
  const lines = served.map((tool) => `  ${tool.name.padEnd(width)}  ${firstSentence(tool.description)}`);
  return [
    'Usage: whystate query <tool> [--<input> <value>]... [--port <port>]',
    '',
    'Runs one whystate tool against the running daemon and prints its result as JSON.',
    'Which session answered, when it was a default, and errors go to stderr.',
    'Run `whystate query <tool> --help` for a tool\'s full description and inputs.',
    '',
    'Tools:',
    ...lines,
  ].join('\n');
}

function toolHelp(tool: Tool, inputs: Input[]): string {
  const usage = inputs.map((input) => {
    const flag = flagOf(input);
    const repeated = input.kind === 'list' ? `${flag}...` : flag;
    return input.required ? repeated : `[${repeated}]`;
  });
  const lines = [`Usage: whystate query ${[tool.name, ...usage, '[--port <port>]'].join(' ')}`, '', tool.description];
  if (inputs.length > 0) {
    lines.push('', 'Inputs:');
    for (const input of inputs) {
      const notes = [input.required ? 'required' : 'optional'];
      if (input.kind === 'list') notes.push('repeat the flag for each value');
      if (input.kind === 'json') notes.push('JSON');
      lines.push(`  ${flagOf(input)} (${notes.join('; ')})`, `      ${input.description}`);
    }
  }
  lines.push('', `  --port <port> (optional) The daemon's port. Defaults to ${DEFAULT_PORT}.`);
  return lines.join('\n');
}

function firstSentence(text: string): string {
  const end = text.search(/\.(\s|$)/);
  return end === -1 ? text : text.slice(0, end + 1);
}

/** Prints `message` to stderr and exits with 1, or, with `exit: false`, sets the exit code and lets Node exit. */
function fail(message: string, { exit = true } = {}): void {
  console.error(message);
  if (exit) process.exit(1);
  process.exitCode = 1;
}
