import { readFileSync } from 'node:fs';
import ts from 'typescript';

const file = process.argv[2] || 'packages/whystate/src/tools.ts';
const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

const problems: string[] = [];
const visit = (node: ts.Node): void => {
  if (
    (ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)) &&
    node.text.includes('$type')
  ) {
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
