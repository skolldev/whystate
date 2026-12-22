import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { errorMessage } from './daemon-api.ts';
import type { ImportedSession } from './sessions.ts';

export async function importFile(
  path: string,
  ask: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<ImportedSession> {
  const file = resolve(path);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Can't read ${file}: there is no file at that path. Pass the path of a file export_session wrote.`, { cause: error });
    }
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
