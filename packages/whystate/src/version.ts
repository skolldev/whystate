import { readFileSync } from 'node:fs';
import { isOlderVersion } from '@whystate/protocol';

export const WHYSTATE_VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

export interface Asker {
  name: string;
  version: string;
}

export interface RunningVersions {
  port: number;
  daemon: string | undefined;
  asker: Asker | undefined;
  app?: string;
}

export function versionNotice({ port, daemon, asker, app }: RunningVersions): string | undefined {
  if (daemon === asker?.version && (app === undefined || app === daemon)) return undefined;
  const running = [
    `the daemon on port ${port} is ${daemon ?? OLDER}`,
    `${asker?.name ?? 'the MCP server or command asking'} is ${asker?.version ?? OLDER}`,
    ...(app === undefined ? [] : [`the app's ngx-whystate is ${app}`]),
  ];
  const newest = [daemon, asker?.version, app].filter((version) => version !== undefined).reduce((a, b) => (isOlderVersion(a, b) ? b : a));
  const isOld = (version: string | undefined): boolean => version === undefined || isOlderVersion(version, newest);
  const steps = [
    ...(isOld(asker?.version) ? [`install whystate ${newest} and restart the agent session`] : []),
    ...(isOld(daemon) ? [`stop the daemon with \`npx whystate stop --port ${port}\` (its log is lost; export_session saves a session first)`] : []),
    ...(app !== undefined && isOld(app) ? [`install ngx-whystate ${newest} and reload the app`] : []),
  ];
  return `whystate versions differ: ${running.join(', ')}. Tell the user to ${steps.join(', then ')}.`;
}

const OLDER = 'an older version';
