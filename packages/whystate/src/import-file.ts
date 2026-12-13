import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { errorMessage } from './daemon-api.ts';
import type { ImportedSession } from './sessions.ts';

/**
 * Reads an export file, relative to this process's working directory, and
 * sends it to the daemon through `ask`, which creates an imported session.
 * Shared by `import_session` and `whystate import`, so both read and refuse
 * files alike; the daemon never touches disk (ADR 6).
 */
export async function importFile(
  path: string,
  ask: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<ImportedSession> {
  const file = resolve(path);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new Error(`Can't read ${file}: ${errorMessage(error)}`, { cause: error });
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error(`Can't import ${file}: This file is not a whystate export: it isn't JSON.`);
  }
  try {
    return (await ask('import_session', { export: document })) as ImportedSession;
  } catch (error) {
    throw new Error(`Can't import ${file}: ${errorMessage(error)}`, { cause: error });
  }
}
