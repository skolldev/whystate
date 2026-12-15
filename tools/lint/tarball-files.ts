import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export function missingFiles(tarball: string, required: readonly string[]): string[] {
  const packed = tarballEntries(tarball);
  return required.filter((path) => !packed.has(`package/${path}`));
}

export function readPackedFile(tarball: string, path: string): string | undefined {
  return tarballEntries(tarball).get(`package/${path}`)?.toString('utf8');
}

export const repositoryUrl = 'git+https://github.com/skolldev/whystate.git';

export interface PackedPackage {
  folder: string;
  manifest: unknown;
}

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

function tarballEntries(tarball: string): Map<string, Buffer> {
  const archive = gunzipSync(readFileSync(tarball));
  const entries = new Map<string, Buffer>();
  let longName: string | undefined;
  for (let offset = 0; ; ) {
    if (offset + 512 > archive.length) throw new Error(`${tarball} ends without a tar end-of-archive block`);
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const sizeField = text(header, 124, 12).trim();
    if (!/^[0-7]+$/.test(sizeField)) throw new Error(`${tarball} has a tar header with no octal size at byte ${offset}`);
    const size = Number.parseInt(sizeField, 8);
    if (offset + 512 + size > archive.length) throw new Error(`${tarball} is truncated at byte ${offset}`);
    const type = String.fromCharCode(header[156] ?? 0);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? longName;
      continue;
    }
    if (type === 'L') {
      longName = text(body, 0, body.length);
      continue;
    }
    const prefix = text(header, 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
    longName = undefined;
    if (type === '0' || type === '\0') entries.set(name, body);
  }
  return entries;
}

function text(bytes: Buffer, start: number, length: number): string {
  const field = bytes.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}
