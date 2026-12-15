import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const output = 'dist/browser';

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
