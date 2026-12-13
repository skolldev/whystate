// Fails if the production build of the demo app holds whystate capture code
// or anything that could open a WebSocket. provideWhyState() and withWhyState()
// must do nothing outside dev mode, and leave nothing behind (ADR 18).
// Run by `pnpm build`, after `ng build`, and by ngx-whystate's packed-install
// check on the minimal app it builds: it reads dist/browser under the current directory.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const output = 'dist/browser';

/** Text that only whystate's capture code puts in a bundle: its messages, the session key, and the socket. */
const markers = [/whystate/i, /WebSocket/, /store-created/];

const scripts = readdirSync(output).filter((file) => file.endsWith('.js'));
if (scripts.length === 0) {
  console.error(`check-production-build: no scripts in ${output}. Run ng build first.`);
  process.exit(1);
}

const problems: string[] = [];
for (const file of scripts) {
  const code = readFileSync(join(output, file), 'utf8');
  for (const marker of markers) {
    const match = marker.exec(code);
    if (!match) continue;
    const around = code.slice(Math.max(0, match.index - 80), match.index + 80);
    problems.push(`${join(output, file)} contains ${marker}: …${around}…`);
  }
}

if (problems.length > 0) {
  console.error('The production build holds whystate code. Every runtime path must sit inside an inline ngDevMode check:');
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(`check-production-build: no whystate code in ${scripts.length} production script(s).`);
