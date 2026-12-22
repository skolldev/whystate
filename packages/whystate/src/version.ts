import { readFileSync } from 'node:fs';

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
  return (
    `whystate versions differ: ${running.join(', ')}. Answers may lack what the newer version records or answers. ` +
    `Tell the user: to run one version, install whystate and ngx-whystate at the same version, end the agent session, stop the daemon with \`npx whystate stop --port ${port}\` (its log is lost), then start the session again and reload the app.`
  );
}

const OLDER = 'an older version that does not report its number';
