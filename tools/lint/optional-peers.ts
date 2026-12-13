// Checks the peer dependencies of each published package (CODING_STANDARDS.md):
// - its required peers are only the packages every Angular app has, so any
//   other peer must be marked optional under peerDependenciesMeta;
// - its source never imports a peer it marks optional statically, since an app
//   without that peer would then fail to build. `import type` is fine: it is
//   erased. Spec files aren't checked.
// Run by `pnpm lint`. Takes the packages directory as its argument, `packages` by
// default; `optional-peers-fails.ts` runs it on a fixture to prove it can fail,
// and matches the start of each problem message, so keep the two in step.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

/** The packages every Angular app has, so a published package may require them. Anything else needs an ADR first. */
const REQUIRED_PEERS = new Set(['@angular/core', '@angular/common', '@angular/router', 'rxjs', '@ngrx/signals']);

interface PackageJson {
  name?: string;
  private?: boolean;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const packagesDir = process.argv[2] || 'packages';
const problems: string[] = [];

for (const dir of readdirSync(packagesDir)) {
  const packageDir = join(packagesDir, dir);
  const manifest = join(packageDir, 'package.json');
  if (!existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as PackageJson;
  if (pkg.private === true) continue;

  const optionalPeers: string[] = [];
  for (const peer of Object.keys(pkg.peerDependencies ?? {})) {
    if (pkg.peerDependenciesMeta?.[peer]?.optional === true) {
      optionalPeers.push(peer);
    } else if (!REQUIRED_PEERS.has(peer)) {
      problems.push(
        `${manifest}: peer dependency ${peer} must be marked optional under peerDependenciesMeta. ` +
          `Only the packages every Angular app has (${[...REQUIRED_PEERS].join(', ')}) may be required peers; ` +
          `requiring anything else needs an ADR first.`,
      );
    }
  }

  if (optionalPeers.length === 0) continue;
  for (const source of sourceFiles(join(packageDir, 'src'))) {
    for (const specifier of staticImports(source)) {
      const peer = optionalPeers.find((p) => specifier === p || specifier.startsWith(`${p}/`));
      if (peer === undefined) continue;
      problems.push(
        `${source}: imports '${specifier}' statically, but ${manifest} marks peer dependency ${peer} optional. ` +
          `An optional peer must not be imported statically: an app without it would fail to build. ` +
          `Only \`import type\` is allowed.`,
      );
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}

/** The non-spec, non-declaration TypeScript and JavaScript files under `dir`, recursively. */
function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => /\.[cm]?[jt]sx?$/.test(path) && !/\.spec\.[cm]?[jt]sx?$/.test(path) && !/\.d\.[cm]?ts$/.test(path));
}

/** The module specifiers `file`'s top-level statements import or re-export at runtime: `import type` and `export type` are skipped. */
function staticImports(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false);
  const specifiers: string[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (statement.importClause?.isTypeOnly === true) continue;
      if (ts.isStringLiteral(statement.moduleSpecifier)) specifiers.push(statement.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      if (statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)) {
        specifiers.push(statement.moduleSpecifier.text);
      }
    } else if (ts.isImportEqualsDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const reference = statement.moduleReference;
      if (ts.isExternalModuleReference(reference) && ts.isStringLiteral(reference.expression)) {
        specifiers.push(reference.expression.text);
      }
    }
  }
  return specifiers;
}
