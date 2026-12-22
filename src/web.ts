import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { agentHome } from './pass.ts';
import { startWeb } from './web-server.ts';

// The command of the local web, run by hand on the host: it serves the page on 127.0.0.1 and opens it. The page is
// reached only through the link it gives, with a key made for this start. It runs in its terminal until Ctrl+C, and a
// heavy sleep launched from the page ends with it, halfway: the next one goes on from there. The lines of the sleep go
// to this terminal.

const port = process.env.SECOND_BRAIN_WEB_PORT || '7421';
// Digits only, as SECOND_BRAIN_PORT.
if (!/^\d+$/.test(port) || Number(port) > 65535) {
  console.error('invalid SECOND_BRAIN_WEB_PORT');
  process.exit(1);
}
const key = crypto.randomBytes(32).toString('base64url');
let web: Awaited<ReturnType<typeof startWeb>>;
try {
  web = await startWeb(
    {
      env: process.env,
      home: agentHome(process.env),
      user: os.homedir(),
      key,
      // The one of the PATH.
      docker: 'docker',
      repo: path.join(import.meta.dirname, '..'),
      sleep: (zips, env) => spawn(process.execPath, [path.join(import.meta.dirname, 'sleep.ts'), ...zips], { env, stdio: ['ignore', 'pipe', 'inherit'] }),
      worker: (env) => spawn(process.execPath, [path.join(import.meta.dirname, 'worker.ts')], { env, stdio: ['ignore', 'ignore', 'inherit'] }),
      // Its line, if it fails, goes to this terminal.
      chatgpt: (env) => spawn(process.execPath, [path.join(import.meta.dirname, 'extract.ts'), 'chats', '--new'], { env, stdio: ['ignore', 'ignore', 'inherit'] }),
      chatgptTask: (env, at) => spawn(process.execPath, [path.join(import.meta.dirname, 'extract.ts'), 'chatgpt-task', at], { env, stdio: ['ignore', 'pipe', 'inherit'] }),
      say: (line) => console.error(line),
    },
    Number(port),
  );
} catch (error) {
  console.error(`the web does not start on 127.0.0.1:${port}: ${(error as Error).message}`);
  process.exit(1);
}
const link = `http://127.0.0.1:${web.port}/?key=${key}`;
console.log(`the web: ${link}`);
spawn('/usr/bin/open', [link], { stdio: 'ignore' })
  .on('error', () => console.error('open it in the browser: the link above'))
  .unref();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await web.stop();
    process.exit(0);
  });
}
