import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { config } from '../src/config.ts';
import { openLog } from '../src/log.ts';
import { request, tempDir } from './helpers.ts';

const SRC = path.join(import.meta.dirname, '..', 'src');
// A test that hangs fails here, and its daemon is killed: no run leaves a process listening.
const TIMEOUT = 30_000;

// The real processes always get a temporary data directory and 127.0.0.1, whatever the shell of the developer exports.
const env = (dir: string, extra: Record<string, string> = {}) => ({
  ...process.env,
  SECOND_BRAIN_HOME: dir,
  SECOND_BRAIN_PORT: '0',
  SECOND_BRAIN_BIND: '127.0.0.1',
  SECOND_BRAIN_ALLOWED_HOSTS: '',
  SECOND_BRAIN_NEO4J_URL: '',
  SECOND_BRAIN_NEO4J_PASSWORD: '',
  ...extra,
});

// The real daemon, in its own process.
function spawnMain(t: TestContext, dir: string, extra?: Record<string, string>) {
  const child = spawn(process.execPath, [path.join(SRC, 'main.ts')], { env: env(dir, extra), stdio: ['ignore', 'pipe', 'pipe'] });
  // Registered before anything can fail.
  t.after(() => void child.kill('SIGKILL'));
  const output = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output.stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output.stderr += chunk));
  const exited = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
  return { child, output, exited };
}

// Waits for the first line of stdout: it is where the port of a daemon started on port 0 comes from.
async function startDaemon(t: TestContext, extra?: Record<string, string>) {
  const dir = tempDir();
  const daemon = spawnMain(t, dir, extra);
  const lines = readline.createInterface({ input: daemon.child.stdout });
  const first = await Promise.race([
    once(lines, 'line').then(([line]) => line as string),
    daemon.exited.then(([code]) => new Error(`the daemon exited with code ${code}: ${daemon.output.stderr}`)),
  ]);
  if (first instanceof Error) throw first;
  const port = /^Second Brain listening on http:\/\/127\.0\.0\.1:(\d+)$/.exec(first)?.[1];
  assert.ok(port, `unexpected first line of stdout: ${first}`);
  return { ...daemon, dir, port: Number(port) };
}

// The token command, in another process, on the data directory of the daemon.
function cli(dir: string, ...args: string[]) {
  return spawnSync(process.execPath, [path.join(SRC, 'cli.ts'), ...args], { env: env(dir), encoding: 'utf8' });
}

const note = (content: string) => JSON.stringify({ kind: 'note', content });

test('config defaults and validation', () => {
  const dir = tempDir();
  // Read from the code, without listening on 7420 and without creating the directory.
  const defaults = config({});
  assert.equal(defaults.port, 7420);
  assert.equal(defaults.bind, '127.0.0.1');
  assert.equal(defaults.allowedHosts, undefined);
  assert.ok(defaults.home.endsWith('.second-brain'));
  assert.deepEqual(
    config({ SECOND_BRAIN_HOME: dir, SECOND_BRAIN_PORT: '0', SECOND_BRAIN_BIND: '0.0.0.0', SECOND_BRAIN_ALLOWED_HOSTS: 'a:1, b:2,' }),
    { home: dir, port: 0, bind: '0.0.0.0', allowedHosts: ['a:1', 'b:2'] },
  );
  assert.equal(config({ SECOND_BRAIN_PORT: '65535' }).port, 65535);
  for (const port of ['abc', '70000', '65536', '-1', '1.5', ' 80', '0x50', '8e3']) {
    assert.throws(() => config({ SECOND_BRAIN_PORT: port }), { message: 'invalid SECOND_BRAIN_PORT' }, port);
  }
  // An empty variable counts as unset, as SECOND_BRAIN_HOME already did.
  assert.deepEqual(config({ SECOND_BRAIN_HOME: '', SECOND_BRAIN_PORT: '', SECOND_BRAIN_BIND: '', SECOND_BRAIN_ALLOWED_HOSTS: '' }), defaults);
  assert.equal(config({ SECOND_BRAIN_ALLOWED_HOSTS: ' , ' }).allowedHosts, undefined);
  // How long ask waits: whole seconds, up to 300. Without it the server takes 45.
  assert.equal(defaults.askWait, undefined);
  assert.equal(config({ SECOND_BRAIN_ASK_WAIT: '120' }).askWait, 120);
  assert.equal(config({ SECOND_BRAIN_ASK_WAIT: '0' }).askWait, 0);
  for (const wait of ['301', '-1', '1.5', 'abc', ' 5']) {
    assert.throws(() => config({ SECOND_BRAIN_ASK_WAIT: wait }), { message: 'invalid SECOND_BRAIN_ASK_WAIT' }, wait);
  }
  // The public host of the tunnel: a name, with a port only for Funnel's 8443 or 10000. Empty counts as unset.
  assert.equal(defaults.publicHost, undefined);
  assert.equal(config({ SECOND_BRAIN_PUBLIC_HOST: '' }).publicHost, undefined);
  assert.equal(config({ SECOND_BRAIN_PUBLIC_HOST: 'mac.tail1234.ts.net' }).publicHost, 'mac.tail1234.ts.net');
  assert.equal(config({ SECOND_BRAIN_PUBLIC_HOST: 'mac.tail1234.ts.net:8443' }).publicHost, 'mac.tail1234.ts.net:8443');
  for (const host of ['https://mac.tail1234.ts.net', 'mac.tail1234.ts.net/mcp', 'Mac.ts.net', ' mac.ts.net', 'mac.ts.net:', 'a,b']) {
    assert.throws(() => config({ SECOND_BRAIN_PUBLIC_HOST: host }), { message: 'invalid SECOND_BRAIN_PUBLIC_HOST' }, host);
  }
});

test('end to end: MCP write, API read, MCP read', { timeout: TIMEOUT }, async (t) => {
  const daemon = await startDaemon(t);
  // Created with the daemon already running (plan, H8).
  const created = cli(daemon.dir, 'token', 'create', 'e2e');
  assert.equal(created.status, 0, created.stderr);
  const token = created.stdout.trim();

  const client = new Client({ name: 'e2e', version: '0.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const text = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as { text: string }[])[0].text;

  const written = JSON.parse(text(await client.callTool({ name: 'write_event', arguments: { kind: 'note', content: 'de punta a punta' } })));
  assert.equal(written.created, true);
  assert.equal(written.episode.agent, 'e2e');
  assert.equal(written.episode.content, 'de punta a punta');

  const listed = await request(daemon.port, { path: '/api/episodes', token });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json, { episodes: [written.episode] });

  const read = JSON.parse(text(await client.callTool({ name: 'read_episodes', arguments: {} })));
  assert.deepEqual(read, { episodes: [written.episode] });

  assert.ok(fs.existsSync(path.join(daemon.dir, 'log.db')));
  // The line with the port is all the daemon says.
  assert.equal(daemon.output.stdout, `Second Brain listening on http://127.0.0.1:${daemon.port}\n`);
  assert.equal(daemon.output.stderr, '');
});

test('a token revoked with the CLI stops working without a restart', { timeout: TIMEOUT }, async (t) => {
  const daemon = await startDaemon(t);
  const token = cli(daemon.dir, 'token', 'create', 'e2e').stdout.trim();
  assert.equal((await request(daemon.port, { path: '/api/episodes', token })).status, 200);
  const revoked = cli(daemon.dir, 'token', 'revoke', '1');
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal(revoked.stdout, 'revoked 1\n');
  // The very next request, to the same process (Review Focus 3).
  assert.equal((await request(daemon.port, { path: '/api/episodes', token })).status, 401);
  assert.equal(daemon.child.exitCode, null);
});

test('SECOND_BRAIN_ALLOWED_HOSTS replaces the default list', { timeout: TIMEOUT }, async (t) => {
  const daemon = await startDaemon(t, { SECOND_BRAIN_ALLOWED_HOSTS: 'brain:7420, other:1' });
  const health = (host?: string) => request(daemon.port, { path: '/api/health', headers: host === undefined ? {} : { host } });
  assert.equal((await health('brain:7420')).status, 200);
  assert.equal((await health('other:1')).status, 200);
  assert.equal((await health()).status, 403);
});

test('SIGTERM closes cleanly', { skip: process.platform === 'win32', timeout: TIMEOUT }, async (t) => {
  const daemon = await startDaemon(t);
  const token = cli(daemon.dir, 'token', 'create', 'e2e').stdout.trim();
  // A client stuck in the middle of a request must not hold the shutdown back.
  const stuck = net.connect(daemon.port, '127.0.0.1');
  t.after(() => void stuck.destroy());
  stuck.on('error', () => {}); // the daemon cuts it on its way out
  stuck.write(`POST /api/episodes HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nAuthorization: Bearer ${token}\r\nContent-Length: 100\r\n\r\n{`);
  const posted = await request(daemon.port, { method: 'POST', path: '/api/episodes', token, body: note('antes de parar') });
  assert.equal(posted.status, 201);
  daemon.child.kill('SIGTERM');
  assert.deepEqual(await daemon.exited, [0, null]);
  assert.equal(daemon.output.stderr, '');
  // A closed log leaves no WAL behind: the database was closed, not just abandoned.
  assert.deepEqual(fs.readdirSync(daemon.dir), ['log.db']);
  const log = openLog(daemon.dir);
  assert.deepEqual(log.list({}), [posted.json]);
  log.close();
});

test('SIGINT closes cleanly too', { skip: process.platform === 'win32', timeout: TIMEOUT }, async (t) => {
  const daemon = await startDaemon(t);
  daemon.child.kill('SIGINT');
  assert.deepEqual(await daemon.exited, [0, null]);
  assert.equal(daemon.output.stderr, '');
});

test('port in use: exit 1 with a clear message', { timeout: TIMEOUT }, async (t) => {
  const blocker = net.createServer().listen(0, '127.0.0.1');
  t.after(() => void blocker.close());
  await once(blocker, 'listening');
  const { port } = blocker.address() as AddressInfo;
  const daemon = spawnMain(t, tempDir(), { SECOND_BRAIN_PORT: String(port) });
  assert.deepEqual(await daemon.exited, [1, null]);
  // The whole of stderr: one line, no stack trace (Review Focus 4).
  assert.equal(daemon.output.stderr, `port ${port} is already in use\n`);
  assert.equal(daemon.output.stdout, '');
});

// From here on, the projector. No test imitates Neo4j: these are the cases where nothing answers.

test('config: SECOND_BRAIN_NEO4J_URL is an http:// URL or nothing', () => {
  assert.equal(config({}).neo4jUrl, undefined);
  assert.equal(config({ SECOND_BRAIN_NEO4J_URL: '' }).neo4jUrl, undefined);
  assert.equal(config({ SECOND_BRAIN_NEO4J_URL: 'http://neo4j:7474' }).neo4jUrl, 'http://neo4j:7474');
  // fetch takes no URL with credentials in it, so one would never work.
  for (const url of ['neo4j:7474', 'neo4j', 'https://neo4j:7474', 'bolt://neo4j:7687', 'http://', 'http://u:secret@neo4j:7474', 'http://u@neo4j:7474', ' ']) {
    assert.throws(() => config({ SECOND_BRAIN_NEO4J_URL: url }), { message: 'invalid SECOND_BRAIN_NEO4J_URL' }, url);
  }
});

test('config: SECOND_BRAIN_NEO4J_PASSWORD is taken as it comes, and an empty one is none', () => {
  assert.equal(config({}).neo4jPassword, undefined);
  assert.equal(config({ SECOND_BRAIN_NEO4J_PASSWORD: '' }).neo4jPassword, undefined);
  assert.equal(config({ SECOND_BRAIN_NEO4J_PASSWORD: ' con: espacios ' }).neo4jPassword, ' con: espacios ');
});

test('an invalid SECOND_BRAIN_NEO4J_URL: the process does not start', { timeout: TIMEOUT }, async (t) => {
  const dir = path.join(tempDir(), 'home');
  const daemon = spawnMain(t, dir, { SECOND_BRAIN_NEO4J_URL: 'http://u:secret@neo4j:7474' });
  assert.deepEqual(await daemon.exited, [1, null]);
  assert.equal(daemon.output.stdout, '');
  assert.match(daemon.output.stderr, /^Error: invalid SECOND_BRAIN_NEO4J_URL$/m);
  assert.doesNotMatch(daemon.output.stderr, /secret/);
  assert.equal(fs.existsSync(dir), false);
});

// What a client gets from each surface, without the two things that change from one daemon to another.
async function answers(t: TestContext, { dir, port }: { dir: string; port: number }) {
  const token = cli(dir, 'token', 'create', 'e2e').stdout.trim();
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  const all = [
    await client.callTool({ name: 'write_event', arguments: { kind: 'note', content: 'sin grafo', occurredAt: '2026-12-06T09:30:00Z' } }),
    await client.callTool({ name: 'read_episodes', arguments: {} }),
    await client.callTool({ name: 'read_structure', arguments: {} }),
    ...(await Promise.all(['/api/episodes', '/api/episodes/1', '/api/health', '/api/structure'].map((path) => request(port, { path, token })))).map(
      ({ status, json }) => ({ status, json }),
    ),
  ];
  return JSON.parse(JSON.stringify(all).replace(/(recordedAt\\?":\\?")[^"\\]+/g, '$1-'));
}

test('without SECOND_BRAIN_NEO4J_URL the structure is unavailable, by mcp and by http, and nothing is said', { timeout: TIMEOUT }, async (t) => {
  const daemon = await startDaemon(t);
  const token = cli(daemon.dir, 'token', 'create', 'e2e').stdout.trim();
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  // The tool is there all the same: what a client sees does not depend on neo4j.
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ['ask', 'deposit', 'get_answer', 'my_deposits', 'read_episodes', 'read_structure', 'search', 'write_event']);
  const read = await client.callTool({ name: 'read_structure', arguments: {} });
  assert.deepEqual([read.isError, read.content], [true, [{ type: 'text', text: 'structure unavailable' }]]);
  const res = await request(daemon.port, { path: '/api/structure', token });
  assert.deepEqual([res.status, res.text], [503, '{"error":"structure unavailable"}']);
  // Search too: there is no index to look in.
  const search = await client.callTool({ name: 'search', arguments: { q: 'x' } });
  assert.deepEqual([search.isError, search.content], [true, [{ type: 'text', text: 'structure unavailable' }]]);
  const found = await request(daemon.port, { path: '/api/search?q=x', token });
  assert.deepEqual([found.status, found.text], [503, '{"error":"structure unavailable"}']);
  assert.equal((await request(daemon.port, { path: '/api/health' })).text, '{"ok":true}');
  assert.equal(daemon.output.stderr, '');
});

test('with neo4j down the daemon answers the same, says it once and stops with 0', { timeout: TIMEOUT }, async (t) => {
  const closed = net.createServer().listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const { port } = closed.address() as AddressInfo;
  closed.close();
  await once(closed, 'close');

  const daemon = await startDaemon(t, { SECOND_BRAIN_NEO4J_URL: `http://127.0.0.1:${port}` });
  assert.deepEqual(await answers(t, daemon), await answers(t, await startDaemon(t)));
  const said = 'projector: cannot write to neo4j (ECONNREFUSED), will keep trying\n';
  // Several cycles: the projector tries once a second.
  await sleep(3500);
  assert.equal(daemon.output.stderr, said);

  // And it is still trying: whatever opens that port gets a connection, and another one after it fails.
  const listener = net.createServer((socket) => void socket.destroy()).listen(port, '127.0.0.1');
  t.after(() => void listener.close());
  await once(listener, 'connection');
  await once(listener, 'connection');
  assert.equal(daemon.output.stderr, said);

  daemon.child.kill('SIGTERM');
  assert.deepEqual(await daemon.exited, [0, null]);
  assert.equal(daemon.output.stdout, `Second Brain listening on http://127.0.0.1:${daemon.port}\n`);
  assert.equal(daemon.output.stderr, said);
  assert.deepEqual(fs.readdirSync(daemon.dir), ['log.db']);
});

test('a neo4j that never answers is given up on, and holds nothing back', { timeout: TIMEOUT }, async (t) => {
  // What a paused container does: the connection is accepted and nothing comes back.
  const sockets: net.Socket[] = [];
  const listener = net.createServer((socket) => void sockets.push(socket.on('error', () => {}))).listen(0, '127.0.0.1');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    listener.close();
  });
  await once(listener, 'listening');
  const first = once(listener, 'connection');
  const daemon = await startDaemon(t, { SECOND_BRAIN_NEO4J_URL: `http://127.0.0.1:${(listener.address() as AddressInfo).port}` });
  await first;
  const token = cli(daemon.dir, 'token', 'create', 'e2e').stdout.trim();
  assert.equal((await request(daemon.port, { method: 'POST', path: '/api/episodes', token, body: note('mientras tanto') })).status, 201);
  assert.equal((await request(daemon.port, { path: '/api/health' })).status, 200);
  assert.equal(daemon.output.stderr, '');
  // A second connection: the first request was cut at its time limit, and that counts as a failure like any other.
  await once(listener, 'connection');
  assert.equal(daemon.output.stderr, 'projector: cannot write to neo4j (TimeoutError), will keep trying\n');
  // With the second one still waiting. Docker gives the daemon a few seconds before it kills it.
  const asked = Date.now();
  daemon.child.kill('SIGTERM');
  assert.deepEqual(await daemon.exited, [0, null]);
  assert.ok(Date.now() - asked < 2000);
  assert.deepEqual(fs.readdirSync(daemon.dir), ['log.db']);
});
