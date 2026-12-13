import { readFileSync } from 'node:fs';

/** This whystate's version, from its package.json: `../package.json` from both `src/` and `dist/`. */
export const WHYSTATE_VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;
