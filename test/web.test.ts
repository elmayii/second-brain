import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromeSession, reads } from '../src/extraction.ts';
import type { Structure } from '../src/projector.ts';
import { sessionChats, writeChats, reviewOf } from '../src/transcripts.ts';
import { startWeb } from '../src/web-server.ts';
import { fakeClaude, inChrome } from './fake-claude.ts';
import type { Script } from './fake-claude.ts';
import { exported, leaveSession, request, sessionLine, startServer, tempDir, zipOf } from './helpers.ts';

// The local web: a real server on a free port of 127.0.0.1, asked from outside the browser. Claude Code, docker and the
// heavy sleep are fakes made here, and so are the HOME, SECOND_BRAIN_AGENT_HOME and the Brain. No test opens a browser,
// runs the real docker or claude, or launches the sleep for real.

const KEY = 'llave-de-prueba-0123456789';
const COOKIE = `sb_web=${KEY}`;
const STRUCTURE: Structure = {
  cursor: 9,
  nodes: [
    { id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [] },
    { id: 'trabajo', type: 'galaxy', name: 'Trabajo', parent: 'me', episodes: [1] },
    { id: 'doubts', type: 'group', name: 'Bandeja de dudas', parent: 'me', episodes: [3] },
    { id: 'duda/ana', type: 'leaf', name: '¿Quién es Ana?', parent: 'doubts', episodes: [3, 4] },
  ],
  relations: [],
  unplaced: [{ episode: 5, kind: 'structure.node', code: 'parent-missing' }],
};

/** A docker that writes down its arguments and its folder, and answers a made-up token, or fails with 1 if there is a `fail` next to it. */
function fakeDocker(dir: string) {
  const file = path.join(dir, 'docker');
  const program = `const fs = require('node:fs'), path = require('node:path');
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), project: process.env.COMPOSE_PROJECT_NAME }) + '\\n');
if (fs.existsSync(path.join(__dirname, 'fail'))) process.exitCode = 1;
else process.stdout.write('sb_inventado_' + process.argv.at(-1) + '_0123456789\\n');`;
  fs.writeFileSync(file, `#!${process.execPath}\n${program}\n`, { mode: 0o755 });
  const calls = path.join(dir, 'calls.jsonl');
  return {
    path: file,
    calls: (): { args: string[]; cwd: string; project?: string }[] => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []),
    fail: () => fs.writeFileSync(path.join(dir, 'fail'), ''),
  };
}

/** A docker that runs the real command of the Brain, src/cli.ts, against the log of `brain`: as docker compose exec does. */
function cliDocker(brain: string) {
  const file = path.join(tempDir(), 'docker');
  const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts');
  const program = `const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2), at = args.indexOf('src/cli.ts');
if (args.slice(0, at).join(' ') !== 'compose exec -T brain node') process.exit(9);
const run = spawnSync(process.execPath, [${JSON.stringify(cli)}, ...args.slice(at + 1)], { env: { SECOND_BRAIN_HOME: ${JSON.stringify(brain)} }, encoding: 'utf8' });
process.stdout.write(run.stdout); process.stderr.write(run.stderr); process.exitCode = run.status;`;
  fs.writeFileSync(file, `#!${process.execPath}\n${program}\n`, { mode: 0o755 });
  return file;
}

// A heavy sleep that leaves its sleep.json and its lines in agent.jsonl, and waits: with a file `claude` in home it has
// written that source, and with `go` it ends, as the real one ends, with its line slept and its last line.
const FAKE_SLEEP = `const fs = require('node:fs'), path = require('node:path');
const home = process.env.SECOND_BRAIN_AGENT_HOME, at = (name) => path.join(home, name);
const start = new Date().toISOString();
fs.writeFileSync(at('pid'), String(process.pid));
const note = (fact) => fs.appendFileSync(at('agent.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...fact }) + '\\n');
const state = (sources, finished) => fs.writeFileSync(at('sleep.json'), JSON.stringify({ start, sources, finished }));
state({ chatgpt: 1 }, false);
note({ fact: 'wrote', episode: 1, source: 'chatgpt' });
let claude = false;
const timer = setInterval(() => {
  if (!claude && fs.existsSync(at('claude'))) {
    claude = true;
    state({ chatgpt: 1, claude: 2 }, false);
    note({ fact: 'wrote', episode: 2, source: 'claude' });
  }
  if (!fs.existsSync(at('go'))) return;
  clearInterval(timer);
  state({ chatgpt: 1, claude: 2 }, true);
  note({ fact: 'slept', start, fresh: true, sources: { chatgpt: 'wrote', claude: 'wrote' }, ending: 'consumed' });
  console.log('slept: consumed');
}, 20);
setTimeout(() => process.exit(3), 20000).unref();`;

const FAKE_WORKER = `const fs = require('node:fs'), path = require('node:path');
const note = (fact) => fs.appendFileSync(path.join(process.env.SECOND_BRAIN_AGENT_HOME, 'agent.jsonl'), JSON.stringify({ at: new Date().toISOString(), of: 'worker', fact }) + '\\n');
note('worker-started');
process.on('SIGTERM', () => { note('worker-stopped'); process.exit(0); });
setTimeout(() => process.exit(3), 20000);`;

type Setup = Awaited<ReturnType<typeof setup>>;

async function setup(t: TestContext, { script = {}, env = {}, home = tempDir(), dockerPath }: { script?: Script; env?: Record<string, string>; home?: string; dockerPath?: string } = {}) {
  const user = tempDir();
  const repo = tempDir();
  const claude = fakeClaude(tempDir(), script);
  const docker = fakeDocker(tempDir());
  const sleeper = path.join(tempDir(), 'fake-sleep.cjs');
  fs.writeFileSync(sleeper, FAKE_SLEEP);
  const launched: { zips: string[]; env: NodeJS.ProcessEnv }[] = [];
  const workers: { env: NodeJS.ProcessEnv; child: ChildProcess }[] = [];
  const asked: NodeJS.ProcessEnv[] = [];
  const tasked: { env: NodeJS.ProcessEnv; at: string }[] = [];
  const said: string[] = [];
  const given = {
    SECOND_BRAIN_AGENT_HOME: home,
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    HOME: user,
    PATH: '/usr/bin:/bin',
    TMPDIR: tempDir(),
    USER: 'ana',
    ...env,
  };
  const start = () =>
    startWeb(
      {
        env: given,
        home,
        user,
        key: KEY,
        docker: dockerPath ?? docker.path,
        repo,
        sleep: (zips, env) => {
          launched.push({ zips, env });
          return spawn(process.execPath, [sleeper], { env, stdio: ['ignore', 'pipe', 'ignore'] });
        },
        worker: (env) => {
          // A worker that says it started and waits, as the real one does until it is told to stop.
          const child = spawn(process.execPath, ['-e', FAKE_WORKER], { env, stdio: 'ignore' });
          workers.push({ env, child });
          return child;
        },
        chatgptTask: (env, at) => {
          tasked.push({ env, at });
          // What ChatGPT says it did, on stdout, as the command prints it.
          return spawn(process.execPath, ['-e', 'setTimeout(() => (console.log("Creada a las " + process.argv[1]), process.exit(0)), 300)', at], { env, stdio: ['ignore', 'pipe', 'ignore'] });
        },
        chatgpt: (env) => {
          asked.push(env);
          // What the extraction says when it ends: a code, after a while.
          return spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 300)'], { env, stdio: 'ignore' });
        },
        say: (line) => said.push(line),
      },
      0,
    );
  let web = await start();
  t.after(() => web.stop());
  // Every answer, for what no answer may carry.
  const seen: { status: number; headers: Record<string, unknown>; text: string }[] = [];
  const ask = async (opts: Parameters<typeof request>[1]) => {
    const answer = await request(web.port, opts);
    seen.push(answer);
    return answer;
  };
  const host = () => `127.0.0.1:${web.port}`;
  return {
    home,
    user,
    repo,
    claude,
    docker,
    launched,
    workers,
    asked,
    tasked,
    said,
    seen,
    get web() {
      return web;
    },
    async restart() {
      await web.stop();
      web = await start();
    },
    ask,
    get: (where: string, headers: Record<string, string> = {}) => ask({ path: where, headers: { cookie: COOKIE, ...headers } }),
    post: (where: string, body: unknown = {}, headers: Record<string, string> = {}) =>
      ask({
        method: 'POST',
        path: where,
        body: JSON.stringify(body),
        headers: { cookie: COOKIE, origin: `http://${host()}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
      }),
    host,
  };
}

/** What no answer of the web may carry: the tokens, the paths of the user, the key and the email of the account. */
function clean(s: Setup, ...secrets: string[]) {
  for (const { text, headers } of s.seen) {
    const all = text + JSON.stringify(headers['location'] ?? '');
    for (const secret of [s.home, s.user, s.repo, ...secrets]) assert.ok(!all.includes(secret), `${secret} in ${all}`);
  }
}

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Asks for the progress until `done` says yes, for 10 s at most. */
async function until(s: Setup, done: (progress: any) => boolean) {
  for (let i = 0; i < 200; i++) {
    const { json } = await s.get('/api/sleep');
    if (done(json)) return json;
    await delay(50);
  }
  assert.fail('the sleep did not get there');
}

test('a Host that is not 127.0.0.1 or localhost with its port is a 403, and nothing runs', async (t) => {
  const s = await setup(t);
  for (const host of ['evil.example:7421', `127.0.0.1.nip.io:${s.web.port}`, `evil.example:${s.web.port}`, '127.0.0.1:1']) {
    assert.equal((await s.get('/', { host })).status, 403, host);
    assert.equal((await s.post('/api/tokens', {}, { host })).status, 403, host);
  }
  assert.equal((await s.get('/', { host: `localhost:${s.web.port}` })).status, 200);
  assert.deepEqual(s.docker.calls(), []);
});

test('a foreign Origin, a Sec-Fetch-Site that is not same-origin or none, and a POST without Origin are a 403, and nothing runs', async (t) => {
  const s = await setup(t);
  for (const origin of ['http://evil.example', `http://127.0.0.1.nip.io:${s.web.port}`, `https://127.0.0.1:${s.web.port}`, 'null']) {
    assert.equal((await s.get('/api/onboarding', { origin })).status, 403, origin);
    assert.equal((await s.post('/api/tokens', {}, { origin })).status, 403, origin);
  }
  for (const site of ['cross-site', 'same-site']) {
    assert.equal((await s.get('/api/onboarding', { 'sec-fetch-site': site })).status, 403, site);
    assert.equal((await s.post('/api/tokens', {}, { 'sec-fetch-site': site })).status, 403, site);
  }
  const without = await s.ask({ method: 'POST', path: '/api/tokens', body: '{}', headers: { cookie: COOKIE, 'content-type': 'application/json' } });
  assert.equal(without.status, 403);
  assert.deepEqual(s.docker.calls(), []);
  // The navigation that the command opens comes with none.
  assert.equal((await s.get('/', { 'sec-fetch-site': 'none' })).status, 200);
});

test('without the cookie, or with a wrong key, it is a 401 with a line; with the key of this start, an HttpOnly and Strict cookie and a 302 to /', async (t) => {
  const s = await setup(t);
  for (const where of ['/', '/api/onboarding', '/app.js']) {
    const answer = await s.ask({ path: where });
    assert.equal(answer.status, 401, where);
    assert.equal(answer.text, 'open the link that the command printed\n');
  }
  assert.equal((await s.ask({ path: '/', headers: { cookie: 'sb_web=otra' } })).status, 401);
  assert.equal((await s.ask({ path: '/?key=otra-llave' })).status, 401);
  assert.equal((await s.post('/api/tokens', {}, { cookie: '' })).status, 401);
  assert.deepEqual(s.docker.calls(), []);

  const opened = await s.ask({ path: `/?key=${KEY}` });
  assert.equal(opened.status, 302);
  assert.equal(opened.headers.location, '/');
  const [cookie] = opened.headers['set-cookie'] as string[];
  assert.match(cookie, /^sb_web=[^;]+;/);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Strict/);
  const page = await s.ask({ path: '/', headers: { cookie: cookie.split(';')[0] } });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'] as string, /^text\/html/);
});

test('a POST that is not JSON, a form or multipart, is a 415, and launches nothing; OPTIONS is a 405; no answer has Access-Control', async (t) => {
  const s = await setup(t);
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/zip']) {
    assert.equal((await s.post('/api/tokens', {}, { 'content-type': type })).status, 415, type);
    assert.equal((await s.post('/api/sleep', {}, { 'content-type': type })).status, 415, type);
  }
  assert.equal((await s.post('/api/uploads', {}, { 'content-type': 'text/plain' })).status, 415);
  assert.deepEqual(s.docker.calls(), []);
  assert.deepEqual(s.launched, []);
  assert.equal(fs.existsSync(path.join(s.home, 'uploads')), false);

  const preflight = await s.ask({
    method: 'OPTIONS',
    path: '/api/tokens',
    headers: { origin: 'http://evil.example', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 405);
  assert.equal((await s.ask({ method: 'OPTIONS', path: '/', headers: { cookie: COOKIE } })).status, 405);
  // A JSON body over 64 KiB.
  assert.equal((await s.post('/api/priority', { order: 'x'.repeat(1024 * 1024) })).status, 413);
  for (const { headers } of s.seen) assert.ok(!Object.keys(headers).some((name) => name.startsWith('access-control-')));
});

test('every answer carries the CSP without frames, X-Frame-Options, no-store, no-referrer and nosniff, and the server listens on 127.0.0.1 only', async (t) => {
  const s = await setup(t);
  await s.get('/', { host: 'evil.example' });
  await s.ask({ path: '/' });
  await s.get('/');
  await s.get('/app.js');
  await s.get('/app.css');
  await s.get('/no-existe');
  await s.get('/api/onboarding');
  await s.post('/api/tokens', {}, { 'content-type': 'text/plain' });
  await s.ask({ method: 'OPTIONS', path: '/' });
  for (const { status, headers } of s.seen) {
    const csp = headers['content-security-policy'] as string;
    assert.match(csp, /default-src 'self'/, String(status));
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(!csp.includes('unsafe-inline'));
    assert.equal(headers['x-frame-options'], 'DENY');
    assert.equal(headers['cache-control'], 'no-store');
    assert.equal(headers['referrer-policy'], 'no-referrer');
    assert.equal(headers['x-content-type-options'], 'nosniff');
  }
  assert.deepEqual(
    s.seen.map(({ status }) => status),
    [403, 401, 200, 200, 200, 404, 200, 415, 405],
  );
  assert.equal(s.web.address, '127.0.0.1');
});

test('the engine: with the fake Claude Code it shows the kind of plan and not the email, and Claude Code gets no message of the user', async (t) => {
  const s = await setup(t, { script: { account: { subscriptionType: 'max', email: 'ana@example.com', apiKeySource: 'none' } } });
  const { status, json } = await s.post('/api/engine');
  assert.equal(status, 200);
  assert.deepEqual(json, { ok: true, engine: 'Claude Code', plan: 'max' });
  const launches = s.claude.launches();
  assert.equal(launches.length, 1);
  assert.ok(!launches[0].messages.some(({ type }) => type === 'user'));
  // It is gone, and nothing of the environment of the test went to it but the closed list.
  await delay(100);
  assert.equal(isAlive(launches[0].pid), false);
  assert.equal(launches[0].env.SECOND_BRAIN_AGENT_HOME, undefined);
  clean(s, 'ana@example.com');
});

test('the engine says why, and launches nothing, with an API key or without SECOND_BRAIN_CLAUDE_PATH; and it says so when Claude Code would use a key', async (t) => {
  const key = await setup(t, { env: { ANTHROPIC_API_KEY: 'sk-ant-inventada' } });
  assert.deepEqual((await key.post('/api/engine')).json, {
    ok: false,
    reason: 'ANTHROPIC_API_KEY is set: the agent runs only with the session of the plan, so unset it',
  });
  assert.deepEqual(key.claude.launches(), []);
  clean(key, 'sk-ant-inventada');
  const nothing = await setup(t, { env: { SECOND_BRAIN_CLAUDE_PATH: '' } });
  assert.deepEqual((await nothing.post('/api/engine')).json, { ok: false, reason: 'SECOND_BRAIN_CLAUDE_PATH is not set' });
  const helper = await setup(t, { script: { account: { subscriptionType: 'max', apiKeySource: 'apiKeyHelper' } } });
  assert.deepEqual((await helper.post('/api/engine')).json, { ok: false, reason: 'Claude Code would use an API key (apiKeyHelper), and not the session of the plan' });
});

test('the tokens: the button asks docker for extractor and brain, leaves each one in its file with 600, and never shows them', async (t) => {
  const s = await setup(t);
  const { status, json } = await s.post('/api/tokens');
  assert.equal(status, 200);
  assert.deepEqual(json, { extractor: { made: 'created' }, brain: { made: 'created' } });
  assert.deepEqual(
    s.docker.calls(),
    ['extractor', 'brain'].map((agent) => ({ args: ['compose', 'exec', '-T', 'brain', 'node', 'src/cli.ts', 'token', 'create', agent], cwd: fs.realpathSync(s.repo) })),
  );
  for (const agent of ['extractor', 'brain']) {
    const file = path.join(s.home, `${agent}.token`);
    assert.equal(fs.readFileSync(file, 'utf8'), `sb_inventado_${agent}_0123456789\n`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  // Again: the files are there, and docker is not called.
  assert.deepEqual((await s.post('/api/tokens')).json, { extractor: { made: 'exists' }, brain: { made: 'exists' } });
  assert.equal(s.docker.calls().length, 2);
  await s.get('/');
  await s.get('/app.js');
  clean(s, 'sb_inventado_');
  assert.ok(!s.said.join('\n').includes('sb_inventado_'));
});

// The rehearsal (README.md) is a Brain of its own only because of this variable: without it, its tokens would be made in
// the Brain of the user.
test('the tokens are made in the project of COMPOSE_PROJECT_NAME', async (t) => {
  const s = await setup(t, { env: { COMPOSE_PROJECT_NAME: 'ensayo-sb' } });
  assert.deepEqual((await s.post('/api/tokens')).json, { extractor: { made: 'created' }, brain: { made: 'created' } });
  assert.deepEqual(
    s.docker.calls().map(({ project }) => project),
    ['ensayo-sb', 'ensayo-sb'],
  );
});

test('the tokens: with one file there, docker is called only for the other; and if docker fails, it says the agent and the code, and leaves no file', async (t) => {
  const s = await setup(t);
  fs.writeFileSync(path.join(s.home, 'extractor.token'), 'sb_de_antes\n', { mode: 0o600 });
  s.docker.fail();
  assert.deepEqual((await s.post('/api/tokens')).json, { extractor: { made: 'exists' }, brain: { made: 'failed', code: 1 } });
  assert.deepEqual(
    s.docker.calls().map(({ args }) => args.at(-1)),
    ['brain'],
  );
  assert.equal(fs.existsSync(path.join(s.home, 'brain.token')), false);
  assert.equal(fs.readFileSync(path.join(s.home, 'extractor.token'), 'utf8'), 'sb_de_antes\n');
  clean(s, 'sb_de_antes');
});

test('the Brain answers with the two tokens, from their files, or from their variables, which come first', async (t) => {
  const brain = await startServer({ structure: async () => STRUCTURE });
  t.after(brain.stop);
  const home = tempDir();
  const extractor = brain.log.createToken('extractor').token;
  fs.writeFileSync(path.join(home, 'extractor.token'), `${extractor}\n`);
  fs.writeFileSync(path.join(home, 'brain.token'), 'sb_que_no_vale\n');
  const s = await setup(t, { home, env: { SECOND_BRAIN_URL: `http://127.0.0.1:${brain.port}/mcp` } });
  assert.deepEqual((await s.get('/api/brain')).json, { extractor: { ok: true }, brain: { ok: false, reason: 'the Brain answered HTTP 401' } });
  const good = brain.log.createToken('brain').token;
  const v = await setup(t, { home, env: { SECOND_BRAIN_URL: `http://127.0.0.1:${brain.port}/mcp`, SECOND_BRAIN_AGENT_TOKEN: good } });
  assert.deepEqual((await v.get('/api/brain')).json, { extractor: { ok: true }, brain: { ok: true } });
  fs.rmSync(path.join(home, 'extractor.token'));
  assert.deepEqual((await v.get('/api/brain')).json, { extractor: { ok: false, reason: 'SECOND_BRAIN_EXTRACTOR_TOKEN is not set' }, brain: { ok: true } });
  clean(s, extractor, 'sb_que_no_vale');
  clean(v, extractor, good);
});

test('the browser: a recipe with the four tools that read, and not computer, says whether there is a session of ChatGPT', async (t) => {
  const recipe = chromeSession();
  assert.deepEqual(
    recipe.tools.map((tool) => tool.replace('mcp__claude-in-chrome__', '')),
    ['tabs_context_mcp', 'tabs_create_mcp', 'navigate', 'get_page_text'],
  );
  assert.deepEqual(recipe.extraArgs, { chrome: null });
  assert.equal(recipe.allows!('mcp__claude-in-chrome__navigate', { url: 'https://chatgpt.com/' }), true);
  assert.equal(recipe.allows!('mcp__claude-in-chrome__navigate', { url: 'https://evil.example/' }), false);
  for (const session of [true, false]) {
    const s = await setup(t, { script: inChrome({ result: { structured_output: { session } } }) });
    assert.deepEqual((await s.post('/api/browser')).json, { ok: true, session });
    assert.equal(s.claude.launches().length, 1);
  }
  const broken = await setup(t, { script: inChrome({ result: { structured_output: { session: 'sí' } } }) });
  assert.deepEqual((await broken.post('/api/browser')).json, { ok: false, reason: 'the answer is out of its schema' });
});

test('the sessions of Claude Code: how many there are, without launching anything, and the reason when there is a link or none', async (t) => {
  const s = await setup(t);
  assert.deepEqual((await s.get('/api/sessions')).json, { count: 0, reason: 'there is no folder ~/.claude/projects' });
  const project = path.join(s.user, '.claude', 'projects', '-Users-ana-proyecto');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'una.jsonl'), '{}\n');
  fs.writeFileSync(path.join(project, 'otra.jsonl'), '{}\n');
  fs.writeFileSync(path.join(project, 'notas.txt'), 'no es una sesión');
  // The ones of the subagents are not counted.
  leaveSession(s.user, 'agent-1', ['{}'], '-Users-ana-proyecto/una/subagents');
  assert.deepEqual((await s.get('/api/sessions')).json, { count: 2 });
  fs.symlinkSync(tempDir(), path.join(project, 'enlace'));
  assert.deepEqual((await s.get('/api/sessions')).json, { count: 0, reason: 'there is a link, or something else that is not a file or a folder, in ~/.claude/projects' });
  assert.deepEqual(s.claude.launches(), []);
  clean(s);
});

test('the chats that may hold credentials are listed with their title, their date and why, never with what they say, and the sleep goes by what the user saves', async (t) => {
  const s = await setup(t);
  const none = [
    { source: 'claude', reason: 'no ZIP of the export was given' },
    { source: 'claude-code-sessions', reason: 'there is no folder ~/.claude/projects' },
  ];
  assert.deepEqual((await s.get('/api/chats')).json, { ok: true, chats: [], reasons: none });
  const secret = 'contraseña de ana: inventada-0123456789';
  const zip = fs.readFileSync(zipOf({ 'conversations.json': JSON.stringify([exported('chat-1', 'Normal', 'contenido-normal'), exported('chat-2', 'Con clave', secret, `password=${secret}`)]) }));
  await s.ask({ method: 'POST', path: '/api/uploads', body: zip, headers: { cookie: COOKIE, origin: `http://${s.host()}`, 'content-type': 'application/zip' } });
  for (const id of ['una', 'otra']) leaveSession(s.user, id, [sessionLine(id, 1, `token=${secret}`)]);
  leaveSession(s.user, 'limpia', [sessionLine('limpia', 1, 'contenido-normal')]);

  const { chats, reasons } = (await s.get('/api/chats')).json;
  assert.deepEqual(reasons, []);
  assert.deepEqual(chats[0], { source: 'claude', id: 'chat-2', last: 'chat-2-2', title: 'Con clave', at: '2026-03-04T10:02:30.123Z', keys: 1, mentions: 2, verdict: 'waiting' });
  assert.deepEqual(chats.map(({ id, verdict }: { id: string; verdict: string }) => `${id}: ${verdict}`).sort(), ['chat-2: waiting', 'otra: waiting', 'una: waiting']);

  // One in, one out, and one that nobody looked at. The second time the first two stay as they were.
  assert.deepEqual((await s.post('/api/chats', { chats: { una: 'una-1', 'chat-2': 'out' } })).json, { ok: true, saved: 2 });
  assert.deepEqual((await s.post('/api/chats', { chats: {} })).json, { ok: true, saved: 0 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.home, 'chats.json'), 'utf8')), { una: 'una-1', 'chat-2': 'out' });
  const after = (await s.get('/api/chats')).json.chats;
  assert.deepEqual(after.map(({ id, verdict }: { id: string; verdict: string }) => `${id}: ${verdict}`).sort(), ['chat-2: out', 'otra: waiting', 'una: in']);
  const went: string[] = [];
  const write = async (event: { externalId?: string }) => (went.push(event.externalId!), { episode: { id: went.length } as never, created: true });
  await writeChats('claude-code-sessions', sessionChats(s.user), reviewOf(s.home), write, () => {});
  assert.deepEqual(went.sort(), ['chat:limpia:limpia-1', 'chat:una:una-1']);

  for (const body of [{}, { chats: { una: true } }, { chats: { una: '' } }, { chats: [] }]) assert.equal((await s.post('/api/chats', body)).status, 400, JSON.stringify(body));
  fs.writeFileSync(path.join(s.home, 'chats.json'), 'no es json');
  const broken = { ok: false, reason: 'chats.json is not the review of the chats: delete it, and review them again' };
  assert.deepEqual((await s.get('/api/chats')).json, broken);
  assert.deepEqual((await s.post('/api/chats', { chats: {} })).json, broken);
  assert.equal(fs.readFileSync(path.join(s.home, 'chats.json'), 'utf8'), 'no es json');
  assert.deepEqual(s.claude.launches(), []);
  clean(s, 'inventada-0123456789', 'contenido-normal');
});

test('the projects that the method proposed: the user changes them, approves them, and no chat is lost on the way', async (t) => {
  const s = await setup(t);
  const file = path.join(s.home, 'projects.json');
  assert.deepEqual((await s.get('/api/projects')).json, { ok: true, list: null });
  assert.deepEqual((await s.post('/api/projects', { projects: [], none: [] })).json, { ok: false, reason: 'there is no list of projects yet' });
  const proposed = {
    approved: false,
    projects: [
      { id: 'tienda', name: 'Tienda', project: true, chats: ['a', 'b'] },
      { id: 'casa', name: 'Casa', project: false, chats: ['b', 'c'] },
      { id: 'viaje', name: 'Viaje', project: true, chats: ['d'] },
    ],
    none: ['e'],
    titles: { a: 'Cobros', b: 'Envíos', c: 'Luz', d: 'Roma', e: 'Hola' },
  };
  fs.writeFileSync(file, JSON.stringify(proposed));
  assert.deepEqual((await s.get('/api/projects')).json, { ok: true, list: proposed });

  // Another order and another name, one that goes, and two new ones: the second cannot take the id of the one that went.
  const asked = {
    projects: [
      { id: 'casa', name: 'Mi casa', project: false, chats: ['b', 'c', 'c'] },
      { id: 'tienda', name: 'Tienda', project: true, chats: ['a'] },
      { name: 'Teléfono de mamá', project: true, chats: ['e'] },
      { name: 'Viaje', project: true, chats: [] },
    ],
    none: ['d'],
  };
  const saved = {
    approved: true,
    projects: [
      { id: 'casa', name: 'Mi casa', project: false, chats: ['b', 'c'] },
      { id: 'tienda', name: 'Tienda', project: true, chats: ['a'] },
      { id: 'telefono-de-mama', name: 'Teléfono de mamá', project: true, chats: ['e'] },
      { id: 'viaje-2', name: 'Viaje', project: true, chats: [] },
    ],
    none: ['d'],
    titles: proposed.titles,
  };
  assert.deepEqual((await s.post('/api/projects', asked)).json, { ok: true, list: saved });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // A page that shows another list: a chat that is missing, one that is not there, or a project that is not there.
  const stale = { ok: false, reason: 'the list is not the one that the page showed: look at it again' };
  const { projects, none } = saved;
  for (const body of [
    { projects, none: [] },
    { projects, none: ['d', 'z'] },
    { projects: [...projects, { id: 'otro', name: 'Otro', project: true, chats: [] }], none },
    { projects: [...projects, projects[0]], none },
  ]) {
    assert.deepEqual((await s.post('/api/projects', body)).json, stale);
  }
  for (const body of [{}, { projects }, { projects: [{ name: ' ', project: true, chats: [] }], none }, { projects: [{ id: 'me', name: 'Yo', project: true, chats: [] }], none }]) {
    assert.equal((await s.post('/api/projects', body)).status, 400, JSON.stringify(body));
  }
  // While a sleep runs, the list is its own.
  assert.equal((await s.post('/api/sleep')).status, 202);
  assert.equal((await s.post('/api/projects', { projects, none })).status, 409);
  fs.writeFileSync(path.join(s.home, 'go'), '');
  await until(s, ({ running }) => !running);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);

  fs.writeFileSync(file, '{}');
  const broken = { ok: false, reason: 'projects.json is not the list of the projects: delete it, and the next sleep proposes them again' };
  assert.deepEqual((await s.get('/api/projects')).json, broken);
  assert.deepEqual((await s.post('/api/projects', { projects, none })).json, broken);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
  clean(s);
});

test('the connectors: listed by connector without a prompt; only the tools that read by their name can be marked, and connectors.json has only those', async (t) => {
  const server = (name: string, tools: string[]) => ({ name: `claude.ai ${name}`, status: 'connected' as const, source: 'claudeai', tools: tools.map((tool) => ({ name: tool })) });
  const s = await setup(t, {
    script: {
      servers: [
        server('Notion', ['notion-search', 'notion-fetch', 'notion-create-pages']),
        server('Todoist', ['find-projects', 'find-tasks', 'update-tasks']),
        server('Gmail', ['search_threads', 'get_thread', 'send_message']),
        server('Google Drive', ['search_files', 'read_file_content', 'trash_file']),
      ],
    },
  });
  const { json } = await s.post('/api/connectors/probe');
  const full = (name: string, tool: string) => `mcp__claude_ai_${name.replace(' ', '_')}__${tool}`;
  assert.deepEqual(json, {
    ok: true,
    connectors: [
      { name: 'Notion', tools: [{ name: full('Notion', 'notion-search'), reads: true }, { name: full('Notion', 'notion-fetch'), reads: true }, { name: full('Notion', 'notion-create-pages'), reads: false }] },
      { name: 'Todoist', tools: [{ name: full('Todoist', 'find-projects'), reads: true }, { name: full('Todoist', 'find-tasks'), reads: true }, { name: full('Todoist', 'update-tasks'), reads: false }] },
      { name: 'Gmail', tools: [{ name: full('Gmail', 'search_threads'), reads: true }, { name: full('Gmail', 'get_thread'), reads: true }, { name: full('Gmail', 'send_message'), reads: false }] },
      { name: 'Google Drive', tools: [{ name: full('Google Drive', 'search_files'), reads: true }, { name: full('Google Drive', 'read_file_content'), reads: true }, { name: full('Google Drive', 'trash_file'), reads: false }] },
    ],
  });
  assert.ok(!s.claude.launches()[0].messages.some(({ type }) => type === 'user'));

  const marked = json.connectors.flatMap(({ tools }: { tools: { name: string; reads: boolean }[] }) => tools.filter((tool) => tool.reads).map((tool) => tool.name));
  assert.equal(marked.length, 8);
  assert.equal((await s.post('/api/connectors', { tools: marked })).status, 200);
  const file = path.join(s.home, 'connectors.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), marked);
  for (const tool of [full('Notion', 'notion-create-pages'), full('Todoist', 'update-tasks'), full('Gmail', 'send_message'), full('Google Drive', 'trash_file')]) {
    const { status, json } = await s.post('/api/connectors', { tools: [...marked, tool] });
    assert.equal(status, 400, tool);
    assert.deepEqual(json, { error: `only tools that read: ${tool}` });
  }
  assert.equal((await s.post('/api/connectors', { tools: ['Bash'] })).status, 400);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), marked);
  // Nothing marked: no connectors.json, and the sleep skips the source.
  assert.equal((await s.post('/api/connectors', { tools: [] })).status, 200);
  assert.equal(fs.existsSync(file), false);
  clean(s);
});

test('the reading words: a tool reads by its name only with a word that reads and none that writes', () => {
  for (const tool of ['notion-search', 'notion-fetch', 'find-projects', 'find-tasks', 'search_threads', 'get_thread', 'search_files', 'read_file_content', 'listDrafts', 'query', 'view-page'])
    assert.equal(reads(`mcp__claude_ai_X__${tool}`), true, tool);
  for (const tool of ['notion-create-pages', 'update-tasks', 'send_message', 'trash_file', 'get_and_delete', 'search-and-replace-set', 'download_file', 'searchable', 'mark_read', 'apply_label'])
    assert.equal(reads(`mcp__claude_ai_X__${tool}`), false, tool);
});

test('the priority: the sources that go, in their order, go to priority.json; without any, with one twice or with another one, it is a 400', async (t) => {
  const s = await setup(t);
  assert.deepEqual((await s.get('/api/extraction')).json.order, ['chatgpt', 'claude', 'claude-code-sessions', 'claude-code']);
  const order = ['claude-code-sessions', 'chatgpt', 'claude-code', 'claude'];
  assert.equal((await s.post('/api/priority', { order })).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.home, 'priority.json'), 'utf8')), order);
  for (const bad of [[], [...order.slice(0, 3), 'grok'], [...order.slice(0, 3), 'chatgpt'], 'chatgpt']) {
    assert.equal((await s.post('/api/priority', { order: bad })).status, 400, String(bad));
  }
  // One that does not go has no suspects either: nobody has to review them.
  leaveSession(s.user, 'una', [sessionLine('una', 1, 'token=contraseña-inventada-0123456789')]);
  assert.equal((await s.get('/api/chats')).json.chats.length, 1);
  assert.equal((await s.post('/api/priority', { order: ['claude'] })).status, 200);
  assert.deepEqual((await s.get('/api/chats')).json, { ok: true, chats: [], reasons: [{ source: 'claude', reason: 'no ZIP of the export was given' }] });
  assert.deepEqual((await s.get('/api/extraction')).json.order, ['claude']);
  assert.equal((await s.post('/api/priority', { order })).status, 200);
  const { json } = await s.get('/api/extraction');
  assert.deepEqual(json.order, order);
  assert.match(json.prompts.chats, /^Reconstruye el mapa de mi vida profesional/);
  assert.match(json.prompts.connectors, /^Haz un inventario de mis conectores/);
  assert.equal(json.zips, 0);
});

test('what was accepted stays after the server stops and starts again, and the steps go in their order', async (t) => {
  const s = await setup(t);
  assert.deepEqual((await s.get('/api/onboarding')).json, { steps: ['engine', 'browser', 'sources', 'priority', 'extraction'], accepted: [] });
  assert.equal((await s.post('/api/onboarding', { step: 'browser' })).status, 409);
  assert.equal((await s.post('/api/onboarding', { step: 'engine' })).status, 200);
  assert.equal((await s.post('/api/onboarding', { step: 'engine' })).status, 200);
  assert.deepEqual((await s.post('/api/onboarding', { step: 'browser' })).json, { steps: ['engine', 'browser', 'sources', 'priority', 'extraction'], accepted: ['engine', 'browser'] });
  assert.equal((await s.post('/api/onboarding', { step: 'grok' })).status, 400);
  await s.restart();
  assert.deepEqual((await s.get('/api/onboarding')).json.accepted, ['engine', 'browser']);
});

test('a ZIP dropped on the page stays in uploads/, private, named by its place and never by its path, and goes when the sleep has written claude', async (t) => {
  const s = await setup(t);
  const zip = Buffer.from('PK\u0003\u0004 contenido-inventado');
  const up = (body: Buffer) =>
    s.ask({ method: 'POST', path: '/api/uploads', body, headers: { cookie: COOKIE, origin: `http://${s.host()}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/zip' } });
  assert.deepEqual((await up(zip)).json, { zip: 1 });
  assert.deepEqual((await up(zip)).json, { zip: 2 });
  const uploads = path.join(s.home, 'uploads');
  assert.equal(fs.statSync(uploads).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(uploads).sort(), ['1.zip', '2.zip']);
  assert.deepEqual(fs.readFileSync(path.join(uploads, '1.zip')), zip);
  assert.equal((await s.get('/api/extraction')).json.zips, 2);

  fs.writeFileSync(path.join(s.home, 'extractor.token'), 'sb_extractor_del_fichero\n');
  fs.writeFileSync(path.join(s.home, 'brain.token'), 'sb_brain_del_fichero\n');
  assert.equal((await s.post('/api/sleep')).status, 202);
  assert.deepEqual(s.launched[0].zips, [path.join(uploads, '1.zip'), path.join(uploads, '2.zip')]);
  await until(s, ({ sleep }) => sleep?.sources.chatgpt === 1);
  assert.equal(fs.readdirSync(uploads).length, 2);
  fs.writeFileSync(path.join(s.home, 'claude'), '');
  await until(s, ({ sleep }) => sleep?.sources.claude === 2);
  await until(s, () => !fs.existsSync(uploads));
  fs.writeFileSync(path.join(s.home, 'go'), '');
  await until(s, ({ running }) => !running);
  clean(s, 'sb_extractor_del_fichero', 'sb_brain_del_fichero');
});

test('the OK launches the sleep once, with the tokens of their files; another OK while it runs is a 409; the progress follows sleep.json and agent.jsonl, and the result is the line slept', async (t) => {
  const s = await setup(t, { env: { SECOND_BRAIN_AGENT_TOKEN: 'sb_brain_de_la_variable' } });
  fs.writeFileSync(path.join(s.home, 'extractor.token'), 'sb_extractor_del_fichero\n');
  fs.writeFileSync(path.join(s.home, 'agent.jsonl'), `${JSON.stringify({ at: '2020-01-01T00:00:00.000Z', fact: 'de-otro-sueño' })}\n`);
  assert.deepEqual((await s.get('/api/sleep')).json, { running: false, sleep: null, facts: [], slept: null, last: null, code: null });
  assert.deepEqual((await s.post('/api/sleep')).json, { running: true });
  assert.equal((await s.post('/api/sleep')).status, 409);
  assert.equal(s.launched.length, 1);
  const [{ zips, env }] = s.launched;
  assert.deepEqual(zips, []);
  assert.equal(env.SECOND_BRAIN_EXTRACTOR_TOKEN, 'sb_extractor_del_fichero');
  assert.equal(env.SECOND_BRAIN_AGENT_TOKEN, 'sb_brain_de_la_variable');
  assert.equal(env.SECOND_BRAIN_AGENT_HOME, s.home);

  const running = await until(s, ({ facts }) => facts.length === 1);
  assert.equal(running.running, true);
  assert.deepEqual(running.sleep.sources, { chatgpt: 1 });
  assert.deepEqual(
    running.facts.map(({ fact }: { fact: string }) => fact),
    ['wrote'],
  );
  fs.writeFileSync(path.join(s.home, 'go'), '');
  const done = await until(s, ({ running }) => !running);
  assert.equal(done.code, 0);
  assert.equal(done.last, 'slept: consumed');
  assert.equal(done.sleep.finished, true);
  assert.deepEqual(
    { ...done.slept, at: undefined },
    { at: undefined, fact: 'slept', start: done.sleep.start, fresh: true, sources: { chatgpt: 'wrote', claude: 'wrote' }, ending: 'consumed' },
  );
  // Another one, now that it ended.
  assert.equal((await s.post('/api/sleep')).status, 202);
  fs.writeFileSync(path.join(s.home, 'go'), '');
  await until(s, ({ running }) => !running);
  assert.equal(s.launched.length, 2);
  clean(s, 'sb_extractor_del_fichero', 'sb_brain_de_la_variable');
});

test('the worker: started and stopped from the page, its settings within their limits, and what it spent today', async (t) => {
  const s = await setup(t, { env: { SECOND_BRAIN_AGENT_TOKEN: 'sb_brain_de_la_variable' } });
  const state = async () => (await s.get('/api/worker')).json;
  assert.deepEqual(await state(), {
    running: false,
    here: false,
    last: null,
    spentToday: 0,
    config: { concurrency: 2, notesEveryMinutes: 5, dailyBudgetUsd: null },
    ignored: [],
  });
  // A value out of its limits is refused here, and nothing is saved.
  for (const config of [{ concurrency: 0, notesEveryMinutes: 5, dailyBudgetUsd: null }, { concurrency: 2, notesEveryMinutes: 1441, dailyBudgetUsd: null }, { concurrency: 2, notesEveryMinutes: 5, dailyBudgetUsd: -1 }, { concurrency: 2 }]) {
    assert.equal((await s.post('/api/worker/config', config)).status, 400, JSON.stringify(config));
  }
  assert.equal(fs.existsSync(path.join(s.home, 'worker.json')), false);
  const config = { concurrency: 1, notesEveryMinutes: 30, dailyBudgetUsd: 2.5 };
  assert.deepEqual((await s.post('/api/worker/config', config)).json, { config });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.home, 'worker.json'), 'utf8')), config);
  assert.deepEqual((await state()).config, config);

  assert.equal((await s.post('/api/worker', { action: 'stop' })).status, 409);
  assert.equal((await s.post('/api/worker', { action: 'start' })).status, 202);
  assert.equal((await s.post('/api/worker', { action: 'start' })).status, 409);
  assert.equal(s.workers.length, 1);
  assert.equal(s.workers[0].env.SECOND_BRAIN_AGENT_TOKEN, 'sb_brain_de_la_variable');
  assert.equal(s.workers[0].env.SECOND_BRAIN_AGENT_HOME, s.home);
  for (let i = 0; i < 100 && (await state()).last?.fact !== 'worker-started'; i++) await delay(50);
  assert.deepEqual([(await state()).running, (await state()).here], [true, true]);
  // What it spent: its runs of today, and nothing of another one.
  const line = (fact: object) => `${JSON.stringify({ at: new Date().toISOString(), ...fact })}\n`;
  fs.appendFileSync(path.join(s.home, 'agent.jsonl'), line({ of: 'worker', fact: 'answered', costUsd: 0.4 }) + line({ fact: 'answered', costUsd: 9 }));
  assert.equal((await state()).spentToday, 0.4);

  assert.deepEqual((await s.post('/api/worker', { action: 'stop' })).json, { running: false });
  for (let i = 0; i < 100 && (await state()).running; i++) await delay(50);
  assert.equal((await state()).running, false);
  assert.equal((await s.post('/api/worker', { action: 'jump' })).status, 400);
  clean(s, 'sb_brain_de_la_variable');
});

test('the button of ChatGPT asks it for what is new, one at a time, and the page sees the day of the last map', async (t) => {
  const brain = await startServer();
  t.after(brain.stop);
  const extractor = brain.log.createToken('extractor').token;
  const s = await setup(t, { env: { SECOND_BRAIN_URL: `http://127.0.0.1:${brain.port}/mcp` } });
  const state = async () => (await s.get('/api/chatgpt')).json;
  assert.deepEqual(await state(), { running: false, code: null, ok: false, reason: 'SECOND_BRAIN_EXTRACTOR_TOKEN is not set' });
  fs.writeFileSync(path.join(s.home, 'extractor.token'), `${extractor}\n`);
  assert.deepEqual(await state(), { running: false, code: null, ok: true, last: null });
  const map = brain.log.append({ source: 'chatgpt', kind: 'extraction.chats', content: 'un mapa' }, 'extractor').episode;
  brain.log.append({ source: 'claude-code', kind: 'extraction.connectors', content: 'otro mapa' }, 'extractor');
  assert.equal((await state()).last, map.recordedAt);

  assert.deepEqual((await s.post('/api/chatgpt')).json, { running: true });
  assert.equal((await s.post('/api/chatgpt')).status, 409);
  assert.equal(s.asked.length, 1);
  assert.deepEqual([s.asked[0].SECOND_BRAIN_EXTRACTOR_TOKEN, s.asked[0].SECOND_BRAIN_AGENT_HOME], [extractor, s.home]);
  for (let i = 0; i < 100 && (await state()).running; i++) await delay(50);
  assert.deepEqual([(await state()).running, (await state()).code], [false, 0]);
  clean(s, extractor);
});

// Claude Desktop keeps the schedule of a task in its own state (Sprint 08, Batch 02, test 5): the web gives the text that
// a session of Claude Desktop pastes, and the session makes the task, or changes it, with the app's own tools.
test('the scheduled task of Claude is a text to paste, at the hour chosen, that makes the task or changes only what differs', async (t) => {
  const s = await setup(t);
  const text = async (query = '') => {
    const res = await s.get(`/api/tasks/claude${query}`);
    assert.equal(res.status, 200, res.text);
    return res.json.text as string;
  };
  const night = await text();
  for (const word of ['list_scheduled_tasks', 'create_scheduled_task', 'update_scheduled_task', 'second-brain', 'my_deposits', 'deposit', '0 23 * * *']) {
    assert.ok(night.includes(word), word);
  }
  assert.ok((await text('?at=07:05')).includes('5 7 * * *'));
  assert.ok((await text('?at=22:30')).includes('30 22 * * *'));
  for (const at of ['25:00', '7:05', '07:5', 'abc', '23:60', '']) {
    assert.equal((await s.get(`/api/tasks/claude?at=${at}`)).status, 400, at);
  }
  // Nothing is written: the web never touches the folder of Claude Desktop.
  assert.deepEqual(fs.readdirSync(s.home).filter((name) => name.includes('task')), []);
});

// ChatGPT makes and edits its tasks from a prompt (Sprint 08, Batch 02, test 3): the button launches the engine, which asks
// it in the Chrome of the user, and the page shows what ChatGPT says it did. One thing at a time in that Chrome.
test('the button of the task of ChatGPT launches the engine at the hour chosen, one at a time with the map, and shows what ChatGPT did', async (t) => {
  const s = await setup(t);
  const state = async () => (await s.get('/api/tasks/chatgpt')).json;
  assert.deepEqual(await state(), { running: false, code: null, said: null });
  for (const at of ['25:00', '7:05', 'abc', undefined]) assert.equal((await s.post('/api/tasks/chatgpt', { at })).status, 400, String(at));
  assert.deepEqual((await s.post('/api/tasks/chatgpt', { at: '07:05' })).json, { running: true });
  assert.equal((await s.post('/api/tasks/chatgpt', { at: '08:00' })).status, 409);
  assert.equal((await s.post('/api/chatgpt')).status, 409);
  assert.deepEqual(s.tasked.map(({ at, env }) => [at, env.SECOND_BRAIN_AGENT_HOME]), [['07:05', s.home]]);
  for (let i = 0; i < 100 && (await state()).running; i++) await delay(50);
  assert.deepEqual(await state(), { running: false, code: 0, said: 'Creada a las 07:05' });
  // And the other way round: while the map is asked, no task.
  assert.equal((await s.post('/api/chatgpt')).status, 202);
  assert.equal((await s.post('/api/tasks/chatgpt', { at: '07:05' })).status, 409);
});

test('the pending connections: the page lists them, and approves one with the name of its agent, or rejects it, through docker', async (t) => {
  const brain = await startServer();
  t.after(brain.stop);
  const s = await setup(t, { dockerPath: cliDocker(brain.dir) });
  const back = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const client = brain.log.oauth.register('ChatGPT', [back]);
  const open = () => brain.log.oauth.openRequest({ clientId: client.clientId, redirectUri: back, state: 's', codeChallenge: 'c'.repeat(43) });
  const [first, second] = [open(), open()];
  const listed = await s.get('/api/connections');
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(listed.json.list, [first, second].map((r) => ({ request: r.id, client: 'ChatGPT', domain: 'chatgpt.com', at: r.createdAt })));

  const approved = await s.post('/api/connections', { request: first.id, action: 'approve', agent: 'chatgpt-casa' });
  assert.deepEqual([approved.status, approved.json], [200, { done: `approved ${first.id} as chatgpt-casa` }]);
  assert.equal(brain.log.oauth.request(first.id)?.decision?.agent, 'chatgpt-casa');
  assert.equal((await s.post('/api/connections', { request: second.id, action: 'reject' })).status, 200);
  assert.equal(brain.log.oauth.request(second.id)?.decision?.agent, null);
  assert.deepEqual((await s.get('/api/connections')).json.list, []);

  // Decided once; a name the Brain would refuse is refused here, before docker.
  const again = await s.post('/api/connections', { request: first.id, action: 'reject' });
  assert.deepEqual([again.status, again.json.error], [409, `request ${first.id} was already decided`]);
  for (const body of [{ request: open().id, action: 'approve', agent: 'Mayúsculas' }, { request: 'x', action: 'borrar' }, { action: 'approve' }]) {
    assert.equal((await s.post('/api/connections', body)).status, 400, JSON.stringify(body));
  }
});

test('closing the server ends the worker it started', async (t) => {
  const s = await setup(t);
  await s.post('/api/worker', { action: 'start' });
  const [{ child }] = s.workers;
  for (let i = 0; i < 100 && !fs.existsSync(path.join(s.home, 'agent.jsonl')); i++) await delay(50);
  await s.web.stop();
  for (let i = 0; i < 100 && child.exitCode === null; i++) await delay(50);
  assert.equal(child.exitCode, 0);
});

test('closing the server ends the sleep with it, halfway', async (t) => {
  const s = await setup(t);
  await s.post('/api/sleep');
  await until(s, ({ facts }) => facts.length === 1);
  const pid = Number(fs.readFileSync(path.join(s.home, 'pid'), 'utf8'));
  assert.equal(isAlive(pid), true);
  await s.web.stop();
  await delay(200);
  assert.equal(isAlive(pid), false);
});

test('the tray lists the nodes that hang from doubts, read with read_structure and the token of brain', async (t) => {
  const asked: (string | undefined)[] = [];
  const brain = await startServer({ structure: async (node) => (asked.push(node), STRUCTURE) });
  t.after(brain.stop);
  const s = await setup(t, { env: { SECOND_BRAIN_URL: `http://127.0.0.1:${brain.port}/mcp` } });
  assert.deepEqual((await s.get('/api/doubts')).json, { ok: false, reason: 'SECOND_BRAIN_AGENT_TOKEN is not set' });
  fs.writeFileSync(path.join(s.home, 'brain.token'), `${brain.token}\n`);
  assert.deepEqual((await s.get('/api/doubts')).json, { ok: true, doubts: [{ id: 'duda/ana', name: '¿Quién es Ana?', episodes: [3, 4] }] });
  assert.deepEqual((await s.get('/api/structure')).json, STRUCTURE);
  // The Atlas draws what every node says too, and that comes only with a node: the root, for all of it.
  assert.deepEqual(asked, [undefined, 'me']);
  clean(s, brain.token);
});

// The page speaks English (2026-12-22). What the Brain wrote it shows as it came: the only Spanish left in web/ is the
// name that the projector gives to the root, «Tú», which the Atlas stands in for before the first cycle.
const BRAIN_NAMES: Record<string, string[]> = { 'atlas-tree.js': ["name: 'Tú'"] };
test('what the local web says is in English: no letter or sign of Spanish in web/*.html or web/*.js', () => {
  const dir = path.join(import.meta.dirname, '..', 'web');
  const files = fs.readdirSync(dir).filter((name) => /\.(?:html|js)$/.test(name));
  assert.deepEqual(files.toSorted(), ['app.js', 'atlas-markdown.js', 'atlas-tree.js', 'atlas.html', 'atlas.js', 'index.html']);
  let lines = 0;
  for (const name of files) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    if (name.endsWith('.html')) assert.match(text, /^<!DOCTYPE html>\n<html lang="en">\n/, name);
    text.split('\n').forEach((line, i) => {
      lines += 1;
      const left = (BRAIN_NAMES[name] ?? []).reduce((rest, kept) => rest.replaceAll(kept, ''), line);
      assert.doesNotMatch(left, /[áéíóúñÁÉÍÓÚÑ¿¡]/, `${name}:${i + 1}`);
    });
  }
  // Every line was read: the six files are some 1,600 lines.
  assert.ok(lines > 1500, String(lines));
});
