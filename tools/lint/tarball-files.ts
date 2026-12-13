// What both packed-install checks (packages/*/scripts/check-packed-install.ts)
// ask of an npm tarball: which required files it lacks, what its package.json
// says, and whether that package.json can be published with provenance next to
// the other package. Proven able to fail by tarball-files-fails.ts. Reads the
// gzip and tar format in Node, so it needs no `tar` on PATH, on Windows or Linux.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

/**
 * Returns the paths in `required` that the gzipped npm tarball at `tarball`
 * doesn't hold, in the order given. Paths are relative to the package root:
 * `LICENSE` means the tarball's `package/LICENSE`, where npm keeps it.
 */
export function missingFiles(tarball: string, required: readonly string[]): string[] {
  const packed = tarballEntries(tarball);
  return required.filter((path) => !packed.has(`package/${path}`));
}

/**
 * The text of the file at `path`, relative to the package root, in the gzipped
 * npm tarball at `tarball`, or undefined if it holds no such file.
 */
export function readPackedFile(tarball: string, path: string): string | undefined {
  return tarballEntries(tarball).get(`package/${path}`)?.toString('utf8');
}

/** The repository npm's provenance needs: the GitHub repo that builds and publishes the packages. */
export const repositoryUrl = 'git+https://github.com/skolldev/whystate.git';

/** A published package's package.json, as packed, and the repo folder it is built from. */
export interface PackedPackage {
  /** The package's folder in the repo, such as `packages/whystate`. */
  folder: string;
  /** The parsed package.json. Unknown, since a broken one is what this checks for. */
  manifest: unknown;
}

/**
 * What stops the published packages from being released together, one line per
 * problem, each naming the package and the field; empty if nothing does. npm
 * rejects a publish with provenance unless `repository.url` is the repo that
 * built the package, and `repository.directory` its folder there. And both
 * packages are released at one version, which the release's tag check compares
 * only after the tag is pushed.
 */
export function releaseManifestProblems(packages: readonly PackedPackage[]): string[] {
  const problems: string[] = [];
  const versions = new Map<string, unknown>();
  for (const { folder, manifest } of packages) {
    const fields = isRecord(manifest) ? manifest : {};
    const label = typeof fields.name === 'string' && fields.name !== '' ? fields.name : folder;
    const repository = isRecord(fields.repository) ? fields.repository : {};
    if (repository.url !== repositoryUrl) {
      problems.push(`${label}: repository.url is ${JSON.stringify(repository.url)}, not "${repositoryUrl}"`);
    }
    if (repository.directory !== folder) {
      problems.push(`${label}: repository.directory is ${JSON.stringify(repository.directory)}, not "${folder}"`);
    }
    if (typeof fields.version !== 'string') problems.push(`${label}: version is ${JSON.stringify(fields.version)}, not a string`);
    versions.set(label, fields.version);
  }
  if (new Set(versions.values()).size > 1) {
    const listed = [...versions].map(([label, version]) => `${label} ${JSON.stringify(version)}`).join(', ');
    problems.push(`version differs between the packages, which are released together: ${listed}`);
  }
  return problems;
}

/**
 * releaseManifestProblems() for the package.json packed in `tarball`, built
 * from `folder`, next to the other published package. Reports a tarball with
 * no package.json, or one that isn't JSON, as a problem too.
 */
export function packedManifestProblems(tarball: string, folder: string, other: PackedPackage): string[] {
  const text = readPackedFile(tarball, 'package.json');
  if (text === undefined) return [`${folder}: the tarball has no package.json`];
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return [`${folder}: the packed package.json isn't JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  return releaseManifestProblems([{ folder, manifest }, other]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The regular files in a gzipped tar archive, by path, with their contents.
 * Throws on an archive it can't read to its end, rather than returning part of it.
 */
function tarballEntries(tarball: string): Map<string, Buffer> {
  const archive = gunzipSync(readFileSync(tarball));
  const entries = new Map<string, Buffer>();
  let longName: string | undefined;
  for (let offset = 0; ; ) {
    if (offset + 512 > archive.length) throw new Error(`${tarball} ends without a tar end-of-archive block`);
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const sizeField = text(header, 124, 12).trim();
    // Octal only: npm writes no base-256 sizes, and a file that large isn't a package.
    if (!/^[0-7]+$/.test(sizeField)) throw new Error(`${tarball} has a tar header with no octal size at byte ${offset}`);
    const size = Number.parseInt(sizeField, 8);
    if (offset + 512 + size > archive.length) throw new Error(`${tarball} is truncated at byte ${offset}`);
    const type = String.fromCharCode(header[156] ?? 0);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      // A pax header: its `path` record overrides the next entry's name.
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? longName;
      continue;
    }
    if (type === 'L') {
      // A GNU long name for the next entry.
      longName = text(body, 0, body.length);
      continue;
    }
    const prefix = text(header, 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
    longName = undefined;
    // '0' and NUL are regular files; directories, links and global pax headers aren't.
    if (type === '0' || type === '\0') entries.set(name, body);
  }
  return entries;
}

/** A NUL-terminated string field of a tar header. */
function text(bytes: Buffer, start: number, length: number): string {
  const field = bytes.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}
