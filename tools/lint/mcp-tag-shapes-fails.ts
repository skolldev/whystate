// Proves that the tag-shape lint (mcp-tag-shapes.ts) can fail: runs it on a
// fixture MCP server whose description restates a tag, and fails unless the lint
// exits with 1 and names the fixture's line. Without this, a refactor that made
// the lint read no literals would pass unnoticed. The fixture also mentions
// `$type` in a comment, which the lint must not name.
// Run by `pnpm lint`, after the lint itself.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const lint = join(import.meta.dirname, 'mcp-tag-shapes.ts');
const fixture = join(import.meta.dirname, 'fixtures', 'mcp', 'restated-tag.ts');
const restatedLine = 9;
const commentLine = 3;

const run = spawnSync(process.execPath, [lint, fixture], { encoding: 'utf8' });
const stderr = run.stderr ?? '';

const expected = `${fixture}:${restatedLine}: restates a tag shape`;
const unexpected = `${fixture}:${commentLine}:`;
const failures: string[] = [];
if (run.status !== 1) failures.push(`expected exit code 1, got ${run.status ?? run.signal ?? run.error?.message}`);
if (!stderr.includes(expected)) failures.push(`expected stderr to include: ${expected}`);
if (stderr.includes(unexpected)) failures.push(`expected the comment on line ${commentLine} not to be named`);

if (failures.length > 0) {
  console.error(`The tag-shape lint did not fail as expected on ${fixture}:`);
  for (const failure of failures) console.error(`- ${failure}`);
  console.error(`Its stderr was:\n${stderr}`);
  process.exit(1);
}
