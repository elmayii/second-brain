import os from 'node:os';
import path from 'node:path';

// An empty SECOND_BRAIN_HOME counts as unset, as with any environment variable.
export function dataDir(env: NodeJS.ProcessEnv): string {
  return env.SECOND_BRAIN_HOME || path.join(os.homedir(), '.second-brain');
}

// Read once, at startup. An empty variable counts as unset here too.
export function config(env: NodeJS.ProcessEnv): {
  home: string;
  port: number;
  bind: string;
  allowedHosts: string[] | undefined;
  neo4jUrl?: string;
  neo4jPassword?: string;
  askWait?: number;
  publicHost?: string;
} {
  const port = env.SECOND_BRAIN_PORT || '7420';
  // Digits only: '8e3' or ' 80' are typos, not ports. Port 0 lets the system pick a free one.
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error('invalid SECOND_BRAIN_PORT');
  const allowedHosts = (env.SECOND_BRAIN_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter((host) => host !== '');
  const neo4jUrl = env.SECOND_BRAIN_NEO4J_URL;
  if (neo4jUrl) {
    const url = URL.parse(neo4jUrl);
    // fetch refuses a URL with credentials in it. The message never repeats the value: it could be a password.
    if (url?.protocol !== 'http:' || url.username || url.password) throw new Error('invalid SECOND_BRAIN_NEO4J_URL');
  }
  const neo4jPassword = env.SECOND_BRAIN_NEO4J_PASSWORD;
  // Seconds that ask waits for its answer. Past 300 a client has long given up.
  const askWait = env.SECOND_BRAIN_ASK_WAIT;
  if (askWait && (!/^\d+$/.test(askWait) || Number(askWait) > 300)) throw new Error('invalid SECOND_BRAIN_ASK_WAIT');
  // The name of the Brain at the end of the tunnel, as it comes in Host: with a port only on Funnel's 8443 or 10000.
  const publicHost = env.SECOND_BRAIN_PUBLIC_HOST;
  if (publicHost && !/^[a-z0-9.-]+(:\d{1,5})?$/.test(publicHost)) throw new Error('invalid SECOND_BRAIN_PUBLIC_HOST');
  return {
    home: dataDir(env),
    port: Number(port),
    bind: env.SECOND_BRAIN_BIND || '127.0.0.1',
    // Without a list the server allows 127.0.0.1 and localhost on the port it listens on.
    allowedHosts: allowedHosts.length > 0 ? allowedHosts : undefined,
    // Without it there is no projector.
    ...(neo4jUrl && { neo4jUrl }),
    ...(neo4jPassword && { neo4jPassword }),
    // Without it the server waits 45 s.
    ...(askWait && { askWait: Number(askWait) }),
    // Without it nothing comes from outside.
    ...(publicHost && { publicHost }),
  };
}
