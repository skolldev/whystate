import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parser } from 'typescript-eslint';
import { isDirective } from './no-comments.ts';

const usage = `Usage: node tools/lint/comments.ts list [--json] [path...]
       node tools/lint/comments.ts delete <file>[:<line>]...

list    prints every comment that is not a directive, with the code after it
delete  deletes a file's comments, or only the one that starts at a line`;

interface Position {
  line: number;
  column: number;
}

interface Program {
  body: unknown[];
  comments: { type: string; value: string; range: [number, number]; loc: { start: Position; end: Position } }[];
}

interface Found {
  file: string;
  line: number;
  endLine: number;
  ownLine: boolean;
  text: string;
  code: string;
  ranges: [number, number][];
}

function parse(source: string): Program {
  const { parseForESLint } = parser as unknown as { parseForESLint(code: string, options: object): { ast: Program } };
  return parseForESLint(source, { comment: true, loc: true, range: true, sourceType: 'module' }).ast;
}

function shape(source: string): string {
  return JSON.stringify(parse(source).body, (key, value: unknown) =>
    key === 'range' || key === 'loc' || key === 'parent' ? undefined : typeof value === 'bigint' ? String(value) : value,
  );
}

function find(file: string, source: string): Found[] {
  const lines = source.split('\n');
  const found: Found[] = [];
  let mergeable = false;
  for (const comment of parse(source).comments) {
    const { start, end } = comment.loc;
    const ownLine = lines[start.line - 1]!.slice(0, start.column).trim() === '' && lines[end.line - 1]!.slice(end.column).trim() === '';
    const isLine = comment.type === 'Line';
    if (isDirective(comment) || comment.value.startsWith('!/')) {
      mergeable = false;
      continue;
    }
    const last = found.at(-1);
    if (mergeable && ownLine && isLine && last !== undefined && start.line === last.endLine + 1) {
      last.endLine = end.line;
      last.text += ` ${comment.value.trim()}`;
      last.ranges.push([...comment.range]);
      continue;
    }
    mergeable = ownLine && isLine;
    found.push({
      file,
      line: start.line,
      endLine: end.line,
      ownLine,
      text: comment.value.replace(/^\*/, '').replace(/\s*\n\s*\*? ?/g, ' ').trim(),
      code: (ownLine ? (lines.slice(end.line).find((line) => line.trim() !== '' && !/^\s*(\/\/|\/?\*)/.test(line)) ?? '') : lines[start.line - 1]!.slice(0, start.column)).trim(),
      ranges: [[...comment.range]],
    });
  }
  return found;
}

function remove(source: string, comments: Found[]): string {
  let result = source;
  for (const { ranges } of comments.toReversed()) {
    for (const [start, end] of ranges.toReversed()) {
      const lineStart = result.lastIndexOf('\n', start - 1) + 1;
      const newline = result.indexOf('\n', end);
      const lineEnd = newline === -1 ? result.length : newline;
      const before = result.slice(lineStart, start);
      const after = result.slice(end, lineEnd);
      if (before.trim() !== '' || after.trim() !== '') {
        result = result.slice(0, lineStart) + (after.trim() === '' ? before.trimEnd() : before + after.trimStart()) + result.slice(lineEnd);
        continue;
      }
      const rest = result.slice(lineEnd + 1);
      const head = result.slice(0, lineStart);
      const blankAbove = head === '' || /\n[ \t]*\n$/.test(head) || /[{([][ \t]*\n$/.test(head);
      result = head + (blankAbove ? rest.replace(/^(?:[ \t]*\n)+/, '') : rest);
    }
  }
  return result;
}

const [command, ...args] = process.argv.slice(2);

if (command === 'list') {
  const paths = args.filter((arg) => arg !== '--json');
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...(paths.length > 0 ? paths : ['.'])], { encoding: 'utf8' })
    .split('\n')
    .filter((file) => /\.[cm]?[jt]s$/.test(file) && !file.startsWith('tools/lint/fixtures/'));
  const found = files.flatMap((file) => find(file, readFileSync(file, 'utf8')));
  if (args.includes('--json')) {
    console.log(JSON.stringify(found.map(({ ranges: _, ...comment }) => comment), null, 2));
  } else {
    for (const { file, line, text, code } of found) console.log(`${file}:${line}\n  ${text}\n  > ${code}`);
    const lines = found.reduce((sum, comment) => sum + (comment.ownLine ? comment.endLine - comment.line + 1 : 0), 0);
    console.log(`\n${found.length} comments in ${new Set(found.map(({ file }) => file)).size} files, ${lines} lines of their own`);
  }
} else if (command === 'delete' && args.length > 0) {
  const targets = new Map<string, Set<number> | 'all'>();
  for (const arg of args) {
    const [, file = arg, line] = /^(.*?)(?::(\d+))?$/.exec(arg) ?? [];
    const lines = targets.get(file);
    if (line === undefined) targets.set(file, 'all');
    else if (lines !== 'all') targets.set(file, (lines ?? new Set()).add(Number(line)));
  }
  for (const [file, lines] of targets) {
    const source = readFileSync(file, 'utf8');
    const comments = find(file, source).filter((comment) => lines === 'all' || lines.has(comment.line));
    const missing = lines === 'all' ? [] : [...lines].filter((line) => !comments.some((comment) => comment.line === line));
    if (missing.length > 0) throw new Error(`${file}: no comment starts at line ${missing.join(', ')}`);
    const result = remove(source, comments);
    if (shape(result) !== shape(source)) throw new Error(`${file}: deleting its comments would change the code, so it was left alone`);
    writeFileSync(file, result);
    console.log(`${file}: deleted ${comments.length}`);
  }
} else {
  console.error(usage);
  process.exit(1);
}
