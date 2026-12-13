// Which required files an npm tarball lacks. Used by both packed-install checks
// (packages/*/scripts/check-packed-install.ts) and proven able to fail by
// tarball-files-fails.ts. Reads the gzip and tar format in Node, so it needs no
// `tar` on PATH, on Windows or Linux.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

/**
 * Returns the paths in `required` that the gzipped npm tarball at `tarball`
 * doesn't hold, in the order given. Paths are relative to the package root:
 * `LICENSE` means the tarball's `package/LICENSE`, where npm keeps it.
 */
export function missingFiles(tarball: string, required: readonly string[]): string[] {
  const packed = new Set(tarballEntries(tarball));
  return required.filter((path) => !packed.has(`package/${path}`));
}

/**
 * The paths of the regular files in a gzipped tar archive. Throws on an archive
 * it can't read to its end, rather than returning part of the list.
 */
function tarballEntries(tarball: string): string[] {
  const archive = gunzipSync(readFileSync(tarball));
  const entries: string[] = [];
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
    if (type === '0' || type === '\0') entries.push(name);
  }
  return entries;
}

/** A NUL-terminated string field of a tar header. */
function text(bytes: Buffer, start: number, length: number): string {
  const field = bytes.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}
