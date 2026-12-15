import { ESLint } from 'eslint';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
const fixture = join(import.meta.dirname, 'fixtures', 'comments', 'commented.ts');
const expected = [1, 2, 3];

const [result] = await new ESLint({ cwd: root, ignore: false }).lintFiles([fixture]);
const named = (result?.messages ?? []).filter(({ ruleId, severity }) => ruleId === 'whystate/no-comments' && severity === 2).map(({ line }) => line);

if (named.join() !== expected.join()) {
  console.error(`The no-comments rule did not fail as expected on ${fixture}:`);
  console.error(`- expected errors on lines ${expected.join(', ')}, got ${named.join(', ') || 'none'}`);
  process.exit(1);
}
