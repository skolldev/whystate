// Checks that the tool descriptions don't restate a tag shape: exits 1, naming each
// line, if a string or template literal in the file contains `$type`. Tag shapes
// are defined once in `@whystate/protocol` (TAGGED_VALUES_GUIDE) and imported
// into tool descriptions, never restated (CODING_STANDARDS.md). Imported text
// isn't in the file and comments aren't literals, so neither is flagged.
// Run by `pnpm lint`. Takes the file as its argument, `packages/whystate/src/tools.ts`
// by default; `mcp-tag-shapes-fails.ts` runs it on a fixture to prove it can
// fail, and matches the start of each problem message, so keep the two in step.
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const file = process.argv[2] || 'packages/whystate/src/tools.ts';
const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

const problems: string[] = [];
const visit = (node: ts.Node): void => {
  // The literal kinds hold the text of a string, or of a template between its `${}` parts.
  if (
    (ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)) &&
    node.text.includes('$type')
  ) {
    // Name the line holding `$type`, not where a multi-line literal starts; an escaped `$` falls back to the start.
    const start = node.getStart(source);
    const offset = Math.max(node.getText(source).indexOf('$type'), 0);
    const line = source.getLineAndCharacterOfPosition(start + offset).line + 1;
    problems.push(`${file}:${line}: restates a tag shape ($type); import it from @whystate/protocol instead`);
  }
  ts.forEachChild(node, visit);
};
visit(source);

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
