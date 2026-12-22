import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { brainClient } from '../src/brain-client.ts';
import { claudeAnswerer, claudeEngine, claudeProcessor } from '../src/claude.ts';
import type { Episode } from '../src/log.ts';
import { spoken } from '../src/method.ts';
import { since } from '../src/extraction.ts';
import { readCursor, saveCursor } from '../src/pass.ts';
import { dayOf as localDay, round, work } from '../src/worker.ts';
import type { Processor } from '../src/worker.ts';
import type { SearchHit, Structure } from '../src/projector.ts';
import { fakeClaude, inChrome } from './fake-claude.ts';
import type { Script } from './fake-claude.ts';
import { outAs } from '../scripts/public.ts';
import { callsOf, command, exported, facts, fakeProgram, leaveSession, request, sessionLine, tempDir, zipOf } from './helpers.ts';

// The same contract as test/e2e.test.ts, against the real container. It is not a *.test.ts file: npm test does not
// run it, npm run test:docker does.

// A project of its own on every run. The real project, second-brain, and its volumes belong to the user.
const PROJECT = `sbtest-${randomBytes(4).toString('hex')}`;
// Named in every command: without it compose would also look for a file in the parent directories.
const COMPOSE_FILE = path.join(import.meta.dirname, '..', 'compose.yaml');
// For the user alone: it is only read here, and no command that starts something ever gets it.
const BROWSER_FILE = path.join(import.meta.dirname, '..', 'compose.browser.yaml');
const MINUTE = 60_000;

let port = 0; // a free port of the host, published instead of 7420
let files = [COMPOSE_FILE]; // what the project is made of; a test adds one that turns the password of neo4j on
let password = ''; // the one cypher-shell needs while that file is there
let available = false; // the Docker daemon answers
let isolated = false; // the compose file was checked: no command of this run can reach anything outside PROJECT
let token = '';
let brainToken = ''; // the agent of the Brain: the only one whose events declare the structure
let extractorToken = ''; // the engine of the extraction, which writes what the AIs of the user answer
let episode: unknown;

function docker(args: string[], timeout = MINUTE, neo4jPassword?: string) {
  const { status, stdout, stderr, error } = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, SECOND_BRAIN_PORT: String(port), SECOND_BRAIN_NEO4J_PASSWORD: neo4jPassword },
  });
  return { status, stdout: stdout ?? '', stderr: `${stderr ?? ''}${error ? `\n${error.message}` : ''}` };
}

// Every compose command carries the project and the files, and none reads the .env of the user.
const composeArgs = (files: string[]) => ['compose', '--env-file', os.devNull, '-p', PROJECT, ...files.flatMap((file) => ['-f', file])];
const compose = (args: string[], timeout?: number) => docker([...composeArgs(files), ...args], timeout);

function ok(result: ReturnType<typeof docker>, what: string): string {
  assert.equal(result.status, 0, `${what} failed:\n${result.stderr.slice(-4000)}`);
  return result.stdout;
}

const resolved = () => JSON.parse(ok(compose(['config', '--format', 'json']), 'compose config'));

// Run before the first `up`, and required by every command that creates or removes something.
function assertIsolated(): void {
  assert.match(PROJECT, /^sbtest-[0-9a-f]{8}$/);
  assert.notEqual(port, 7420);
  const config = resolved();
  assert.equal(config.name, PROJECT);
  // A fixed name would make this run share the volume, the network, the container or the image of the real project.
  for (const kind of ['volumes', 'networks']) {
    for (const [key, { name }] of Object.entries<{ name: string }>(config[kind] ?? {})) assert.equal(name, `${PROJECT}_${key}`);
  }
  const services = Object.entries<{ container_name?: string; build?: unknown; image?: string; ports?: { host_ip?: string; published?: string }[] }>(
    config.services,
  );
  for (const [name, service] of services) {
    assert.equal(service.container_name, undefined);
    // An image built here takes the name of the project. A pulled one is shared with the real project: only pinned
    // by digest, so that no run can change the bytes the other gets.
    if (service.build === undefined) assert.match(String(service.image), /@sha256:[0-9a-f]{64}$/);
    else assert.equal(service.image, undefined);
    // Nothing is ever published outside the loopback of the host, never on another port than the free one, and
    // only by brain.
    for (const published of service.ports ?? []) {
      assert.equal(name, 'brain');
      assert.equal(published.host_ip, '127.0.0.1');
      assert.equal(published.published, String(port));
    }
  }
  isolated = true;
}

function up(...flags: string[]): void {
  assertIsolated();
  // The first build downloads the base image and the dependencies. A container that never gets healthy fails here
  // after three minutes, instead of being waited for.
  ok(compose(['up', '-d', '--wait', '--wait-timeout', '180', ...flags], 12 * MINUTE), 'compose up');
}

const containerId = (service = 'brain') => ok(compose(['ps', '-a', '-q', service]), 'compose ps').trim();

// The graph is only looked at from inside its container. The lines are the header and the rows.
function cypher(statement: string): string[] {
  const credentials = password ? ['-e', 'NEO4J_USERNAME=neo4j', '-e', `NEO4J_PASSWORD=${password}`] : [];
  return ok(compose(['exec', '-T', ...credentials, 'neo4j', 'cypher-shell', statement]), 'cypher-shell').trim().split('\n');
}

// The real client of the SDK, with the token of the run or the one of brain. From the host, Host carries the published
// port, which is not the 7420 the daemon listens on inside.
async function connect(t: TestContext, as = token) {
  // The docker commands block this process, and meanwhile brain closes the idle connections of an earlier client. A
  // turn of the event loop lets fetch see it, instead of sending the next request down a dead one.
  await sleep(50);
  const client = new Client({ name: 'docker-e2e', version: '0.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${as}` } },
    }),
  );
  return client;
}

const text = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as { text: string }[])[0].text;

before(async () => {
  // It fails, it does not skip: a gate that skips itself reports work that nobody ran.
  assert.equal(docker(['info']).status, 0, 'Docker daemon not available');
  available = true;
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  port = (probe.address() as AddressInfo).port;
  probe.close();
  await once(probe, 'close');
});

after(() => {
  if (!available) return;
  // Destructive: a test project, checked against the compose file, and nothing else.
  if (isolated && PROJECT.startsWith('sbtest-')) compose(['down', '-v', '--remove-orphans', '--rmi', 'local'], 3 * MINUTE);
  const label = `label=com.docker.compose.project=${PROJECT}`;
  assert.equal(ok(compose(['ls', '--all', '-q', '--filter', `name=${PROJECT}`]), 'compose ls').trim(), '', 'the test project is still there');
  assert.equal(ok(docker(['ps', '-a', '-q', '--filter', label]), 'docker ps').trim(), '', 'a test container is still there');
  assert.equal(ok(docker(['volume', 'ls', '-q', '--filter', label]), 'docker volume ls').trim(), '', 'a test volume is still there');
  assert.equal(ok(docker(['network', 'ls', '-q', '--filter', label]), 'docker network ls').trim(), '', 'a test network is still there');
  assert.equal(ok(docker(['image', 'ls', '-q', `${PROJECT}-brain`]), 'docker image ls').trim(), '', 'the test image is still there');
});

test('the container serves the same contract as the host process', { timeout: 15 * MINUTE }, async (t) => {
  up('--build');
  // The token command, inside the container, with the daemon running.
  token = ok(compose(['exec', '-T', 'brain', 'node', 'src/cli.ts', 'token', 'create', 'e2e']), 'token create').trim();
  assert.match(token, /^sb_[A-Za-z0-9_-]{43}$/);
  brainToken = ok(compose(['exec', '-T', 'brain', 'node', 'src/cli.ts', 'token', 'create', 'brain']), 'token create').trim();
  assert.match(brainToken, /^sb_[A-Za-z0-9_-]{43}$/);

  const client = await connect(t);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ['ask', 'deposit', 'get_answer', 'my_deposits', 'read_episodes', 'read_structure', 'search', 'write_event']);
  const written = JSON.parse(text(await client.callTool({ name: 'write_event', arguments: { kind: 'note', content: 'dentro del contenedor' } })));
  assert.equal(written.created, true);
  assert.equal(written.episode.agent, 'e2e');
  episode = written.episode;

  const listed = await request(port, { path: '/api/episodes', token });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json, { episodes: [episode] });
  assert.deepEqual(JSON.parse(text(await client.callTool({ name: 'read_episodes', arguments: { after: 0 } }))), { episodes: [episode] });

  assert.equal((await request(port, { path: '/api/episodes' })).status, 401);
  assert.equal((await request(port, { path: '/api/episodes', token, headers: { host: 'evil.com' } })).status, 403);
  assert.equal((await request(port, { path: '/api/episodes', token, headers: { host: `localhost:${port}` } })).status, 200);
  const health = await request(port, { path: '/api/health' });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });
});

test('the port is published on 127.0.0.1 only', () => {
  assert.equal(ok(compose(['port', 'brain', '7420']), 'compose port').trim(), `127.0.0.1:${port}`);
});

// The agent of the Brain runs on the host: the binary of Claude Code for Linux, some 400 MB, has nothing to do here.
test('the image of brain does not carry Claude Code', () => {
  const installed = ok(compose(['exec', '-T', 'brain', 'ls', 'node_modules/@anthropic-ai']), 'ls').trim().split('\n');
  assert.ok(installed.includes('claude-agent-sdk'), installed.join(' '));
  assert.deepEqual(
    installed.filter((name) => name.startsWith('claude-agent-sdk-')),
    [],
  );
});

test('the process does not run as root', () => {
  // The user of a new command in the container, and the owner of the daemon itself, which is process 1.
  const [user, daemon] = ok(compose(['exec', '-T', 'brain', 'sh', '-c', 'id -u; stat -c %u /proc/1']), 'compose exec').trim().split('\n');
  assert.match(user, /^[1-9]\d*$/);
  assert.equal(daemon, user);
});

test('the daemon says where it listens and warns about the address', () => {
  const logs = ok(compose(['logs', '--no-log-prefix', 'brain']), 'compose logs');
  assert.match(logs, /^Second Brain listening on http:\/\/0\.0\.0\.0:7420$/m);
  // Inside the container it has to listen on every address: the warning is for whoever publishes the port.
  assert.match(logs, /^warning: listening on 0\.0\.0\.0; publish this port on 127\.0\.0\.1 only$/m);
});

test('the log survives a new container', { timeout: 10 * MINUTE }, async () => {
  const first = containerId();
  // A stop is a SIGTERM to the daemon: it closes the log and leaves with 0, it is not killed after the grace period.
  ok(compose(['stop', 'brain'], 2 * MINUTE), 'compose stop');
  assert.equal(ok(docker(['inspect', '--format', '{{.State.ExitCode}}', first]), 'docker inspect').trim(), '0');
  up('--force-recreate');
  assert.notEqual(containerId(), first);
  // The episode and the token live in the volume, not in the container.
  const listed = await request(port, { path: '/api/episodes', token });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json, { episodes: [episode] });
});

// From here on, neo4j: next to brain, on the internal network only.

test('neo4j is healthy next to brain, pinned by digest and not published', () => {
  for (const service of ['brain', 'neo4j']) {
    assert.equal(ok(docker(['inspect', '--format', '{{.State.Health.Status}}', containerId(service)]), 'docker inspect').trim(), 'healthy', service);
  }
  const config = resolved();
  const { neo4j } = config.services;
  // The tag says the exact version and the edition, and the digest pins the bytes.
  assert.match(neo4j.image, /^neo4j:\d+\.\d+\.\d+-community@sha256:[0-9a-f]{64}$/);
  assert.equal(neo4j.ports, undefined);
  assert.deepEqual(Object.keys(neo4j.networks), ['core']);
  assert.equal(config.networks.core.internal, true);
  // What compose answers for a port that is not published.
  assert.equal(ok(compose(['port', 'neo4j', '7474']), 'compose port').trim(), ':0');
});

test('no container has an anonymous volume', () => {
  // An anonymous volume carries no label of the project: once its container is removed, `down -v` does not find it.
  const ids = ok(docker(['ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`]), 'docker ps').trim().split('\n');
  const format = '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}';
  const volumes = ok(docker(['inspect', '--format', format, ...ids]), 'docker inspect').trim().split(/\s+/);
  assert.deepEqual(volumes.sort(), [`${PROJECT}_brain-data`, `${PROJECT}_neo4j-data`]);
});

test('cypher-shell answers inside the container, without credentials', () => {
  assert.deepEqual(cypher('RETURN 1'), ['1', '1']);
});

test('brain reaches the HTTP API of neo4j on the internal network', () => {
  // Run inside the brain container: neo4j publishes nothing, so this is the only way in.
  const script = `
    const call = async (path, body) => {
      const init = body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
      const res = await fetch('http://neo4j:7474' + path, init);
      return [res.status, await res.json()];
    };
    const query = (statement, parameters) => call('/db/neo4j/query/v2', { statement, parameters });
    console.log(JSON.stringify({
      discovery: await call('/'),
      answer: await query('RETURN $x AS x', { x: 42 }),
      syntax: await query('NOT CYPHER'),
      failed: await query('CREATE (p:Probe {id: $id}) RETURN 1 / $zero', { id: 'half', zero: 0 }),
      left: await query('MATCH (p:Probe {id: $id}) RETURN count(p)', { id: 'half' }),
    }));`;
  const api = JSON.parse(ok(compose(['exec', '-T', 'brain', 'node', '--input-type=module', '-e', script]), 'fetch from brain'));
  // The digest is what runs: the tag next to it must not say another version or another edition.
  const [, version] = /^neo4j:([\d.]+)-community@/.exec(resolved().services.neo4j.image) ?? [];
  assert.equal(api.discovery[0], 200);
  assert.equal(api.discovery[1].neo4j_version, version);
  assert.equal(api.discovery[1].neo4j_edition, 'community');
  assert.deepEqual([api.answer[0], api.answer[1].data], [202, { fields: ['x'], values: [[42]] }]);
  assert.equal(api.syntax[0], 400);
  assert.equal(api.syntax[1].errors[0].code, 'Neo.ClientError.Statement.SyntaxError');
  // A statement is one transaction: what it wrote before failing is gone. And an error found while it runs comes
  // inside a 202, so the status alone never says that a statement worked.
  assert.equal(api.failed[0], 202);
  assert.equal(api.failed[1].errors[0].code, 'Neo.ClientError.Statement.ArithmeticError');
  assert.deepEqual(api.left[1].data.values, [[0]]);
});

test('the graph survives a new neo4j container', { timeout: 10 * MINUTE }, () => {
  cypher("CREATE (:Probe {id: 'kept'})");
  const first = containerId('neo4j');
  up('--force-recreate', 'neo4j');
  assert.notEqual(containerId('neo4j'), first);
  // The node lives in the volume, not in the container.
  assert.deepEqual(cypher('MATCH (p:Probe) RETURN p.id'), ['p.id', '"kept"']);
});

test('without its volume neo4j starts empty, and brain keeps its log', { timeout: 10 * MINUTE }, async () => {
  assert.deepEqual(cypher('MATCH (p:Probe) RETURN count(p)'), ['count(p)', '1']);
  // Destructive too, under the same condition. The only volume removed by name is the graph, never the log of brain.
  assert.ok(isolated && PROJECT.startsWith('sbtest-'));
  ok(compose(['rm', '-s', '-f', 'neo4j'], 2 * MINUTE), 'compose rm');
  ok(docker(['volume', 'rm', `${PROJECT}_neo4j-data`]), 'docker volume rm');
  up();
  assert.deepEqual(cypher('MATCH (p:Probe) RETURN count(p)'), ['count(p)', '0']);
  // The episode and the token are in the other volume.
  const listed = await request(port, { path: '/api/episodes', token });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json, { episodes: [episode] });
});

// From here on, the projector: what brain writes in the graph on its own. Until now the log had a single episode.

// Runs the check again and again until it passes, or fails with its last error once the time is over.
async function eventually(ms: number, check: () => void | Promise<void>): Promise<void> {
  for (const deadline = Date.now() + ms; ; await sleep(300)) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() > deadline) throw err;
    }
  }
}

// The properties of a node or of a relationship, by name. cypher-shell escapes only the quotes of a text, also inside a
// list: the rest of what JSON needs is done here and in dump().
const escaped = (value: string) => String.raw`replace(replace(${value}, '\\', '\\\\'), '\n', '\\n')`;
const properties = (x: string) => String.raw`COLLECT { UNWIND keys(${x}) AS key RETURN [key, CASE
  WHEN ${x}[key] IS :: STRING THEN ${escaped(`${x}[key]`)}
  WHEN ${x}[key] IS :: LIST<STRING> THEN [item IN ${x}[key] | ${escaped('item')}]
  ELSE ${x}[key] END] ORDER BY key }`;

// The whole graph, sorted: every node with its labels and its properties, and every relationship with its two ends.
const dump = () =>
  cypher(`MATCH (n) RETURN [labels(n), ${properties('n')}] AS line
          UNION ALL MATCH (a)-[r]->(b) RETURN [labels(a), a.id, type(r), ${properties('r')}, labels(b), b.id] AS line`)
    .slice(1)
    .sort()
    .map((line) => JSON.parse(line.replace(/[\x00-\x1f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)));

// The whole log, a page of 500 at a time, the most the API gives.
async function episodes(): Promise<Episode[]> {
  const log: Episode[] = [];
  for (;;) {
    const listed = await request(port, { path: `/api/episodes?after=${log.at(-1)?.id ?? 0}&limit=500`, token });
    assert.equal(listed.status, 200);
    log.push(...listed.json.episodes);
    if (listed.json.episodes.length < 500) return log;
  }
}

// What the structure is in the graph so far, as dump() gives it: the root, which the projector makes on its own, and
// what each test adds. Which origins hang from what is for each test to say: it depends on what was placed by then.
const node = (id: string, type: string, name: string, optional: Record<string, unknown> = {}) => [
  ['StructureNode'],
  Object.entries({ id, name, type, ...optional }).sort(([a], [b]) => (a < b ? -1 : 1)),
];
const structure: unknown[] = [node('me', 'user', 'Tú')];
const contains = (parent: string, child: string) => [['StructureNode'], parent, 'CONTAINS', [], ['StructureNode'], child];
// Every relation is born proposed, with its reason if it brought one.
const relation = (from: string, to: string, type: string, status = 'proposed', reason?: string) => [
  ['StructureNode'],
  from,
  'RELATION',
  [...(reason === undefined ? [] : [['reason', reason]]), ['status', status], ['type', type]],
  ['StructureNode'],
  to,
];
// What the graph had and has no more: the parent a node left, a node before it was invalidated, a relation before its verdict.
function replace(before: unknown, after: unknown): void {
  const i = structure.findIndex((line) => JSON.stringify(line) === JSON.stringify(before));
  assert.notEqual(i, -1, JSON.stringify(before));
  structure[i] = after;
}
const origins = (id: string, ...episodes: Episode[]) => episodes.map((episode) => [['StructureNode'], id, 'HAS_EPISODE', [], ['Episode'], episode.id]);
// The reason each episode that placed nothing keeps in the graph, by its id. Like what hangs, each test says it.
const reasons = new Map<number, string>();
const because = (reason: string, ...episodes: Episode[]) => episodes.forEach((episode) => reasons.set(episode.id, reason));
// What the graph says of each of these episodes, in the order of their ids: its reason, or NULL.
const unplacedOf = (episodes: Episode[]) => cypher(`MATCH (e:Episode) WHERE e.id IN [${episodes.map((e) => e.id)}] RETURN e.unplaced ORDER BY e.id`).slice(1);

// The graph is the log: a node for each episode with these six properties, its title if it has one and its reason if it
// placed nothing, the cursor on the last one, the structure that was declared, and nothing else.
async function assertProjected(): Promise<void> {
  const log = await episodes();
  const nodes = log.map(({ agent, id, kind, occurredAt, recordedAt, source, metadata }) => [
    ['Episode'],
    Object.entries({
      agent,
      id,
      kind,
      occurredAt,
      recordedAt,
      source,
      ...(typeof metadata?.title === 'string' && { title: metadata.title }),
      ...(reasons.has(id) && { unplaced: reasons.get(id) }),
    }),
  ]);
  const byText = (a: unknown, b: unknown) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
  assert.deepEqual(dump().sort(byText), [...nodes, ...structure, [['Projector'], [['cursor', log.at(-1)?.id]]]].sort(byText));
}

const post = (body: object, as = token) => request(port, { method: 'POST', path: '/api/episodes', token: as, body: JSON.stringify(body) });

// What brain said since its container was created, and what of that came from the projector.
const output = () => ok(compose(['logs', '--no-log-prefix', 'brain']), 'compose logs');
const said = () => output().split('\n').filter((line) => line.startsWith('projector: '));
const STOPPED = /^projector: cannot write to neo4j \([\w.]+\), will keep trying$/;
const BACK = 'projector: writing to neo4j again';

test('every episode of the log becomes a node, and nothing else does', { timeout: 5 * MINUTE }, async (t) => {
  const client = await connect(t);
  const written = await client.callTool({
    name: 'write_event',
    arguments: { kind: 'note', content: 'contenido-mcp', occurredAt: '2026-12-06T09:30:00+01:00', metadata: { clave: 'metadato-mcp' } },
  });
  assert.equal(JSON.parse(text(written)).created, true);
  const posted = await post({ kind: 'comillas "dobles" \'simples\' `graves`\n{llaves} \\ $x', source: 'jira', content: 'contenido-api', externalId: 'J-1' });
  assert.equal(posted.status, 201);
  assert.equal(posted.json.source, 'jira');
  // The same event again is the same episode: there is no second node either.
  assert.equal((await post({ kind: 'note', source: 'jira', content: 'otro', externalId: 'J-1' })).status, 200);
  await eventually(10_000, assertProjected);
  assert.equal((await episodes()).length, 3);
  for (const episode of await episodes()) {
    assert.deepEqual((await request(port, { path: `/api/episodes/${episode.id}`, token })).json, episode);
  }
  assert.deepEqual(cypher("SHOW CONSTRAINTS YIELD type, labelsOrTypes, properties RETURN type + ' ' + labelsOrTypes[0] + '.' + properties[0] AS c ORDER BY c"), [
    'c',
    '"UNIQUENESS Episode.id"',
    '"UNIQUENESS Projector.cursor"',
    '"UNIQUENESS StructureNode.id"',
  ]);
  // The root, made by the projector on an empty graph, without any event.
  assert.deepEqual(cypher('MATCH (n:StructureNode) RETURN n.id, n.type, n.name'), ['n.id, n.type, n.name', '"me", "user", "Tú"']);
});

test('with neo4j stopped brain answers the same, and the projector catches up', { timeout: 10 * MINUTE }, async (t) => {
  const before = said().length;
  ok(compose(['stop', 'neo4j'], 2 * MINUTE), 'compose stop');
  const client = await connect(t);
  const written = JSON.parse(text(await client.callTool({ name: 'write_event', arguments: { kind: 'note', content: 'contenido-parado' } })));
  assert.equal(written.created, true);
  assert.equal((await post({ kind: 'mark', content: 'contenido-parado-api' })).status, 201);
  const log = await episodes();
  assert.equal(log.length, 5);
  assert.deepEqual(log[3], written.episode);
  assert.deepEqual(JSON.parse(text(await client.callTool({ name: 'read_episodes', arguments: { after: 0 } }))), { episodes: log });
  const health = await request(port, { path: '/api/health' });
  assert.deepEqual([health.status, health.json], [200, { ok: true }]);
  assert.equal(ok(docker(['inspect', '--format', '{{.State.Health.Status}}', containerId()]), 'docker inspect').trim(), 'healthy');
  // Stopping takes ten seconds, and the projector tries once a second: one line all the same.
  assert.match(said().slice(before).join('\n'), STOPPED);

  ok(compose(['start', '--wait', '--wait-timeout', '180', 'neo4j'], 4 * MINUTE), 'compose start');
  await eventually(30_000, assertProjected);
  await eventually(5_000, () => assert.equal(said().slice(before + 1).join('\n'), BACK));
});

test('the structure written with neo4j stopped is applied when it is back, like any other event', { timeout: 10 * MINUTE }, async (t) => {
  const before = said().length;
  ok(compose(['stop', 'neo4j'], 2 * MINUTE), 'compose stop');
  const client = await connect(t);
  const [first, second] = await declare(client, ['note', undefined, 'contenido-origen'], ['note', undefined, 'contenido-origen']);
  // A galaxy, a leaf from two origins and a relation, declared by brain: all of them reach the projector after the failure.
  const written = await declare(
    await connect(t, brainToken),
    ['structure.node', { node: 'stopped', type: 'galaxy', parent: 'me', episodes: [first.id] }, 'Declarado con neo4j parado'],
    ['structure.node', { node: 'stopped/leaf', type: 'leaf', parent: 'stopped', episodes: [first.id, second.id] }, 'Hoja declarada con neo4j parado'],
    ['structure.relation', { from: 'stopped/leaf', to: 'stopped', type: 'part of' }],
  );
  const read = await client.callTool({ name: 'read_episodes', arguments: { after: first.id - 1 } });
  assert.deepEqual(JSON.parse(text(read)), { episodes: [first, second, ...written] });
  assert.match(said().slice(before).join('\n'), STOPPED);

  ok(compose(['start', '--wait', '--wait-timeout', '180', 'neo4j'], 4 * MINUTE), 'compose start');
  structure.push(node('stopped', 'galaxy', 'Declarado con neo4j parado'), node('stopped/leaf', 'leaf', 'Hoja declarada con neo4j parado'));
  structure.push(contains('me', 'stopped'), contains('stopped', 'stopped/leaf'), relation('stopped/leaf', 'stopped', 'part of'));
  structure.push(...origins('stopped', first), ...origins('stopped/leaf', first, second));
  await eventually(30_000, assertProjected);
  await eventually(5_000, () => assert.equal(said().slice(before + 1).join('\n'), BACK));
});

test('with neo4j paused every request has a time limit, and the projector catches up', { timeout: 10 * MINUTE }, async () => {
  const before = said().length;
  ok(compose(['pause', 'neo4j']), 'compose pause');
  assert.equal((await post({ kind: 'note', content: 'contenido-en-pausa' })).status, 201);
  assert.equal((await request(port, { path: '/api/health' })).status, 200);
  await eventually(15_000, () => assert.match(said().slice(before).join('\n'), /^projector: cannot write to neo4j \(TimeoutError\), will keep trying$/));
  ok(compose(['unpause', 'neo4j']), 'compose unpause');
  await eventually(30_000, assertProjected);
  await eventually(5_000, () => assert.equal(said().slice(before + 1).join('\n'), BACK));
});

test('an episode that neo4j rejects is not skipped', { timeout: 5 * MINUTE }, async () => {
  const before = said().length;
  // No valid episode is rejected, so this takes a rule that is not ours: never twice the same kind at the same time.
  cypher('CREATE CONSTRAINT foreign_rule FOR (e:Episode) REQUIRE (e.kind, e.occurredAt) IS UNIQUE');
  const twice = { kind: 'twice', occurredAt: '2026-12-06T09:30:00Z' };
  const last = (await post({ ...twice, content: 'contenido-aceptado' })).json.id;
  assert.equal((await post({ ...twice, content: 'contenido-rechazado' })).json.id, last + 1);
  assert.equal((await post({ kind: 'note', content: 'contenido-en-cola' })).json.id, last + 2);
  // Only the code: the message of neo4j quotes the values it was sent.
  const line = 'projector: cannot write to neo4j (Neo.ClientError.Schema.ConstraintValidationFailed), will keep trying';
  await eventually(10_000, () => assert.equal(said().slice(before).join('\n'), line));
  await sleep(2500);
  assert.equal(said().slice(before).join('\n'), line);
  assert.deepEqual(cypher('MATCH (p:Projector), (e:Episode) RETURN p.cursor, max(e.id)').slice(1), [`${last}, ${last}`]);
  assert.equal((await request(port, { path: '/api/health' })).status, 200);
  cypher('DROP CONSTRAINT foreign_rule');
  await eventually(10_000, assertProjected);
  await eventually(5_000, () => assert.equal(said().slice(before + 1).join('\n'), BACK));
});

test('a write that finds another cursor than the one it read does nothing', { timeout: 5 * MINUTE }, async () => {
  // Another transaction takes the first episode away and sends the cursor back to the start. It is left open while
  // brain, which still sees the old cursor, tries to write a new episode, and committed under that write. If the
  // write went ahead, the cursor would be on the last episode and the first one would never come back. The others are
  // applied a second time, over the nodes they already have.
  const script = `
    const query = async (path, statement) => {
      const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ statement }) };
      const body = await (await fetch('http://neo4j:7474/db/neo4j/query/v2/tx' + path, init)).json();
      if (body.errors) throw new Error(JSON.stringify(body.errors));
      return body;
    };
    const { transaction } = await query('', 'MATCH (p:Projector), (e:Episode {id: 1}) SET p.cursor = 0 DELETE e');
    const headers = { Authorization: 'Bearer ' + process.env.TOKEN };
    const written = await fetch('http://127.0.0.1:7420/api/episodes', { method: 'POST', headers, body: '{"kind":"note","content":"contenido-cruzado"}' });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const waiting = await (await fetch('http://neo4j:7474/db/neo4j/query/v2', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statement: "SHOW TRANSACTIONS YIELD status WHERE status STARTS WITH 'Blocked' RETURN count(*)" }),
    })).json();
    await query('/' + transaction.id + '/commit', 'RETURN 1');
    console.log(JSON.stringify({ written: written.status, waiting: waiting.data.values }));`;
  const run = compose(['exec', '-T', '-e', `TOKEN=${token}`, 'brain', 'node', '--input-type=module', '-e', script]);
  // The write of brain was there, waiting for the lock: without it this test would prove nothing.
  assert.deepEqual(JSON.parse(ok(run, 'crossed writes')), { written: 201, waiting: [[1]] });
  await eventually(10_000, assertProjected);
});

// From here on, the title and the structure: what the projector takes from an episode besides its six properties.

// Writes the events in order, and gives back their episodes.
async function declare(client: Client, ...events: [kind: string, metadata?: Record<string, unknown>, content?: string][]): Promise<Episode[]> {
  const written: Episode[] = [];
  for (const [kind, metadata, content = 'contenido-estructura'] of events) {
    const { episode, created } = JSON.parse(text(await client.callTool({ name: 'write_event', arguments: { kind, content, metadata } })));
    assert.equal(created, true);
    written.push(episode);
  }
  return written;
}

// An episode in the raw, for a node to come from.
const origin = async (t: TestContext) => (await declare(await connect(t), ['note', undefined, 'contenido-origen']))[0];

test('the title of an episode goes to the graph as it is, if it is a text', { timeout: 5 * MINUTE }, async (t) => {
  const odd = 'titulo "dobles" \'simples\' `graves` {llaves: $x}\n\\ $x MATCH (n) DETACH DELETE n';
  const byMcp = await declare(
    await connect(t),
    ['note', { title: odd }, 'contenido-titulo'],
    ['note', { title: '' }, 'contenido-titulo'],
    ['note', { title: 7 }],
    ['note', { title: ['titulo-en-lista'] }],
    ['note', { title: { text: 'titulo-en-objeto' } }],
    ['note', { title: null }],
    ['note', {}],
  );
  const byApi = await post({ kind: 'note', content: 'contenido-titulo', metadata: { title: odd } });
  assert.equal(byApi.status, 201);
  // assertProjected() looks at every property, title included: one that should not be there would be seen.
  await eventually(10_000, assertProjected);
  const ids = [...byMcp, byApi.json].map((episode) => episode.id);
  assert.deepEqual(cypher(`MATCH (e:Episode) WHERE e.id IN [${ids}] RETURN e.title = '' OR e.title STARTS WITH 'titulo ' ORDER BY e.id`).slice(1), [
    'TRUE',
    'TRUE',
    'NULL',
    'NULL',
    'NULL',
    'NULL',
    'NULL',
    'TRUE',
  ]);
});

test('brain declares a galaxy under the root and a leaf under it, each from its origins', { timeout: 5 * MINUTE }, async (t) => {
  const [first, second] = await declare(await connect(t), ['note', { title: 'titulo-origen' }, 'contenido-origen'], ['note', undefined, 'contenido-origen']);
  const leaf = { text: 'texto-de-la-hoja', saidBy: 'user', memory: 'decision', url: 'https://example.com/hoja', tags: ['etiqueta-a', 'etiqueta-b'] };
  const written = await declare(
    await connect(t, brainToken),
    ['structure.node', { node: 'g', type: 'galaxy', parent: 'me', episodes: [first.id] }, 'Galaxia'],
    ['structure.node', { node: 'g/hoja', type: 'leaf', parent: 'g', episodes: [first.id, second.id], ...leaf }, 'Hoja'],
  );
  structure.push(node('g', 'galaxy', 'Galaxia'), node('g/hoja', 'leaf', 'Hoja', leaf), contains('me', 'g'), contains('g', 'g/hoja'));
  structure.push(...origins('g', first), ...origins('g/hoja', first, second));
  await eventually(10_000, assertProjected);
  assert.deepEqual(cypher("MATCH (n:StructureNode {id: 'g/hoja'}) RETURN size(keys(n))"), ['size(keys(n))', '8']);
  // What hangs from a node is where it comes from. The declarations hang from nothing.
  assert.deepEqual(cypher(`MATCH (e:Episode) WHERE e.id IN [${written.map((episode) => episode.id)}] RETURN COUNT { (e)--() }`).slice(1), ['0', '0']);
});

test('a node goes under its parent, with as many levels as it takes', { timeout: 5 * MINUTE }, async (t) => {
  const from = await origin(t);
  const levels: [string, string, string, string][] = [
    ['p', 'project', 'me', 'Second Brain'],
    ['p/tech', 'area', 'p', 'Parte técnica'],
    ['p/tasks', 'area', 'p', 'Tareas'],
    ['p/tech/projector', 'module', 'p/tech', 'Proyector'],
    ['p/tech/projector/cursor', 'piece', 'p/tech/projector', 'Cursor del proyector'],
  ];
  await declare(
    await connect(t, brainToken),
    ...levels.map(([id, type, parent, name]): [string, Record<string, unknown>, string] => ['structure.node', { node: id, type, parent, episodes: [from.id] }, name]),
  );
  for (const [id, type, parent, name] of levels) structure.push(node(id, type, name), contains(parent, id), ...origins(id, from));
  await eventually(10_000, assertProjected);
  const below = "MATCH path = (:StructureNode {id: 'me'})-[:CONTAINS*]->(n) WHERE n.id STARTS WITH 'p' RETURN n.id, length(path) ORDER BY length(path), n.id";
  assert.deepEqual(cypher(below), [
    'n.id, length(path)',
    '"p", 1',
    '"p/tasks", 2',
    '"p/tech", 2',
    '"p/tech/projector", 3',
    '"p/tech/projector/cursor", 4',
  ]);
});

test('only brain declares: the same events written by another agent place nothing', { timeout: 5 * MINUTE }, async (t) => {
  const from = await origin(t);
  const events: [string, Record<string, unknown>, string?][] = [
    ['structure.node', { node: 'writer', type: 'area', parent: 'g', episodes: [from.id] }, 'Solo lo coloca brain'],
    ['structure.relation', { from: 'g', to: 'p', type: 'written by brain' }],
  ];
  because('not-brain', ...(await declare(await connect(t), ...events)));
  await eventually(10_000, assertProjected);
  await declare(await connect(t, brainToken), ...events);
  structure.push(node('writer', 'area', 'Solo lo coloca brain'), contains('g', 'writer'), ...origins('writer', from), relation('g', 'p', 'written by brain'));
  await eventually(10_000, assertProjected);
});

test('structure.relation relates two nodes, once for each type, the root too', { timeout: 5 * MINUTE }, async (t) => {
  const brain = await connect(t, brainToken);
  const from = await origin(t);
  const depends = { from: 'a', to: 'b', type: 'depends on' };
  const [, , , again] = await declare(
    brain,
    ['structure.node', { node: 'a', type: 'task', parent: 'p/tasks', episodes: [from.id] }, 'Tarea A'],
    ['structure.node', { node: 'b', type: 'task', parent: 'p/tasks', episodes: [from.id] }, 'Tarea B'],
    ['structure.relation', depends],
    ['structure.relation', depends],
  );
  because('already-declared', again);
  structure.push(node('a', 'task', 'Tarea A'), node('b', 'task', 'Tarea B'), contains('p/tasks', 'a'), contains('p/tasks', 'b'));
  structure.push(...origins('a', from), ...origins('b', from), relation('a', 'b', 'depends on'));
  await eventually(10_000, assertProjected);
  const types = () => cypher("MATCH (:StructureNode {id: 'a'})-[r:RELATION]->(:StructureNode {id: 'b'}) RETURN r.type ORDER BY r.type");
  assert.deepEqual(types(), ['r.type', '"depends on"']);
  const [, , , itself] = await declare(
    brain,
    ['structure.relation', { ...depends, type: 'blocks' }],
    // The other way round is another relation. Relations need not be a tree: a node can be at both ends, and in another galaxy.
    ['structure.relation', { from: 'b', to: 'a', type: 'depends on' }],
    ['structure.relation', { from: 'a', to: 'a', type: 'depends on' }],
    ['structure.relation', { from: 'a', to: 'a', type: 'depends on' }],
    ['structure.relation', { from: 'p/tech/projector/cursor', to: 'g/hoja', type: 'part of' }],
    ['structure.relation', { from: 'a', to: 'me', type: 'for' }],
    ['structure.relation', { from: 'me', to: 'g', type: 'cares about' }],
  );
  because('already-declared', itself);
  structure.push(relation('a', 'b', 'blocks'), relation('b', 'a', 'depends on'), relation('a', 'a', 'depends on'));
  structure.push(relation('p/tech/projector/cursor', 'g/hoja', 'part of'), relation('a', 'me', 'for'), relation('me', 'g', 'cares about'));
  await eventually(10_000, assertProjected);
  assert.deepEqual(types(), ['r.type', '"blocks"', '"depends on"']);
});

test('metadata.node hangs no episode from a node, whoever writes it, and an episode in the raw has no reason', { timeout: 5 * MINUTE }, async (t) => {
  const from = await origin(t);
  const looksLike = { node: 'raw', type: 'area', parent: 'g', episodes: [from.id] };
  const written = [
    ...(await declare(await connect(t), ['note', { node: 'g' }, 'contenido-nombra-un-nodo'])),
    ...(await declare(await connect(t, brainToken), ['note', { node: 'g' }, 'contenido-nombra-un-nodo'])),
    // The kind is compared as it is: these are not structure, even written by brain.
    ...(await declare(await connect(t, brainToken), ['structure', looksLike], ['Structure.node', looksLike])),
  ];
  await eventually(10_000, assertProjected);
  const ids = written.map((episode) => episode.id);
  assert.deepEqual(cypher(`MATCH (e:Episode) WHERE e.id IN [${ids}] RETURN e.id, COUNT { (e)--() } ORDER BY e.id`).slice(1), ids.map((id) => `${id}, 0`));
  assert.deepEqual(unplacedOf(written), ['NULL', 'NULL', 'NULL', 'NULL']);
});

test('applied a second time, what was placed and what was not leave the same graph', { timeout: 5 * MINUTE }, async (t) => {
  const from = await origin(t);
  const written = await declare(
    await connect(t, brainToken),
    // Before their parent and their end: applied again over a graph that has them, they would be placed.
    ['structure.node', { node: 'twice/child', type: 'area', parent: 'twice', episodes: [from.id] }, 'Antes que su padre'],
    ['structure.relation', { from: 'twice', to: 'g', type: 'before its end' }],
    ['structure.node', { node: 'twice', type: 'area', parent: 'g', episodes: [from.id] }, 'Dos veces'],
    ['structure.node', { node: 'twice', type: 'otro-tipo', parent: 'me', episodes: [from.id] }],
    ['structure.relation', { from: 'twice', to: 'g', type: 'after its end' }],
  );
  structure.push(node('twice', 'area', 'Dos veces'), contains('g', 'twice'), ...origins('twice', from), relation('twice', 'g', 'after its end'));
  because('unknown-parent', written[0]);
  because('unknown-node', written[1]);
  // The one that made the node, applied again, finds it there: it is still not already-declared.
  because('already-declared', written[3]);
  const expected = ['"unknown-parent"', '"unknown-node"', 'NULL', '"already-declared"', 'NULL'];
  await eventually(10_000, assertProjected);
  assert.deepEqual(unplacedOf(written), expected);
  const graph = dump();
  cypher(`MATCH (p:Projector) SET p.cursor = ${written[0].id - 1}`);
  await eventually(10_000, () => assert.deepEqual(dump(), graph));
  assert.deepEqual(unplacedOf(written), expected);
});

test('a node hangs from its origins in the same write that moves the cursor past its declaration', { timeout: 5 * MINUTE }, async (t) => {
  // Another transaction locks one of the origins, and is left open while brain declares a node from it. Hanging the
  // origin waits for that lock. If it went in a write of its own, after the cursor, the cursor would already be past a
  // node that hangs from nothing. The lock goes before the five seconds a request of brain may take.
  const from = await origin(t);
  await eventually(10_000, assertProjected);
  const metadata = { node: 'locked', type: 'area', parent: 'g', episodes: [from.id] };
  const body = JSON.stringify({ kind: 'structure.node', content: 'Colgado tras un bloqueo', metadata });
  const script = `
    const query = async (path, statement, parameters) => {
      const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ statement, parameters }) };
      const body = await (await fetch('http://neo4j:7474/db/neo4j/query/v2' + path, init)).json();
      if (body.errors) throw new Error(JSON.stringify(body.errors));
      return body;
    };
    const { transaction } = await query('/tx', 'MATCH (e:Episode {id: $id}) SET e.locked = true REMOVE e.locked', { id: ${from.id} });
    const headers = { Authorization: 'Bearer ' + process.env.TOKEN };
    const episode = await (await fetch('http://127.0.0.1:7420/api/episodes', { method: 'POST', headers, body: ${JSON.stringify(body)} })).json();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const waiting = await query('', "SHOW TRANSACTIONS YIELD status WHERE status STARTS WITH 'Blocked' RETURN count(*)");
    const seen = await query('', 'MATCH (p:Projector) RETURN p.cursor, COUNT { (:Episode {id: $id}) }', { id: episode.id });
    await query('/tx/' + transaction.id + '/commit', 'RETURN 1');
    console.log(JSON.stringify({ episode, waiting: waiting.data.values, seen: seen.data.values }));`;
  const run = compose(['exec', '-T', '-e', `TOKEN=${brainToken}`, 'brain', 'node', '--input-type=module', '-e', script]);
  const { episode, waiting, seen } = JSON.parse(ok(run, 'locked origin'));
  assert.equal(episode.agent, 'brain');
  // The write of brain was there, waiting for the lock, and nothing of it could be seen: not the cursor, not the episode.
  assert.deepEqual(waiting, [[1]]);
  assert.deepEqual(seen, [[episode.id - 1, 0]]);
  structure.push(node('locked', 'area', 'Colgado tras un bloqueo'), contains('g', 'locked'), ...origins('locked', from));
  await eventually(10_000, assertProjected);
});

test('what is not placed changes nothing, and holds nothing back', { timeout: 5 * MINUTE }, async (t) => {
  const brain = await connect(t, brainToken);
  const from = await origin(t);
  const [first] = await declare(brain, ['structure.node', { node: 'loose', type: 'area', parent: 'g', episodes: [from.id] }, 'Suelto']);
  // Each case knows the id its own event gets: nobody else writes meanwhile. And each says the reason it keeps.
  const cases: [string, (id: number) => [string, Record<string, unknown>]][] = [
    ['unknown-parent', () => ['structure.node', { node: 'ghost/child', type: 'area', parent: 'ghost', episodes: [from.id] }]], // a parent nobody placed
    // Declared already, with another type, another name, another parent and another origin, which is there.
    ['already-declared', (id) => ['structure.node', { node: 'loose', type: 'otro-tipo', parent: 'me', episodes: [id - 1] }]],
    ['already-declared', () => ['structure.node', { node: 'me', type: 'otro-tipo', parent: 'g', episodes: [from.id] }]], // the root, too
    ['missing-origin', () => ['structure.node', { node: 'ghost', type: 'area', parent: 'me', episodes: [Number.MAX_SAFE_INTEGER] }]], // after the last episode
    ['missing-origin', (id) => ['structure.node', { node: 'ghost', type: 'area', parent: 'me', episodes: [id] }]], // its own episode
    ['missing-origin', (id) => ['structure.node', { node: 'ghost', type: 'area', parent: 'me', episodes: [from.id, id + 1] }]], // one there, one after it
    ['retired', () => ['structure.contains', { parent: 'g', child: 'loose' }]], // between two placed nodes
    ['unknown-node', () => ['structure.relation', { from: 'ghost', to: 'loose', type: 'depends on' }]], // from a node nobody placed
    ['unknown-node', () => ['structure.relation', { from: 'loose', to: 'ghost', type: 'depends on' }]], // to one
    ['already-declared', () => ['structure.relation', { from: 'a', to: 'b', type: 'depends on' }]], // there already
    ['malformed', () => ['structure.node', { node: 'ghost', type: 'area' }]], // the shape of the Sprint 02
    ['malformed', () => ['structure.node', { node: 'ghost', type: 'area', parent: 'me', episodes: [from.id], saidBy: 'User' }]],
    ['malformed', () => ['structure.relation', { from: 'loose', to: 'p' }]],
  ];
  // Fifteen times each. A write that gave no row back would still be there, and the projector would take the cursor for
  // another one's and wait for the next cycle: an episode per second, and any of these kinds alone would be late.
  const events: [string, Record<string, unknown>, string?][] = [];
  const expected: string[] = [];
  for (let round = 0; round < 15; round++) {
    for (const [reason, make] of cases) {
      events.push(make(first.id + 1 + events.length));
      expected.push(reason);
    }
  }
  const written = await declare(brain, ...events, ['structure.node', { node: 'ghost', type: 'area', parent: 'me', episodes: [from.id] }, 'Colocado tarde']);
  assert.equal(written.at(-1)?.id, first.id + written.length);
  expected.forEach((reason, i) => because(reason, written[i]));
  const read = await brain.callTool({ name: 'read_episodes', arguments: { after: first.id, limit: 500 } });
  assert.deepEqual(JSON.parse(text(read)), { episodes: written });
  // Nothing looks back: the node that was missing is there now, and what needed it before stays out. What was declared
  // first keeps its type, its name, its parent and its origin, and nothing that was not placed hangs anything.
  structure.push(node('loose', 'area', 'Suelto'), contains('g', 'loose'), ...origins('loose', from));
  structure.push(node('ghost', 'area', 'Colocado tarde'), contains('me', 'ghost'), ...origins('ghost', from));
  await eventually(10_000, assertProjected);
  assert.deepEqual(unplacedOf(written), [...expected.map((reason) => `"${reason}"`), 'NULL']);
});

test('when several reasons hold, the first one stays: who, then the shape, then the graph', { timeout: 5 * MINUTE }, async (t) => {
  const missing = Number.MAX_SAFE_INTEGER;
  const byBrain = await declare(
    await connect(t, brainToken),
    // Declared already, under a parent nobody placed, from an origin that is not in the log.
    ['structure.node', { node: 'g', type: 'area', parent: 'nobody', episodes: [missing] }],
    // Its parent nobody placed, and its origin not in the log.
    ['structure.node', { node: 'order', type: 'area', parent: 'nobody', episodes: [missing] }],
    // Out of shape, and everything else wrong too.
    ['structure.node', { node: 'g', type: '', parent: 'nobody', episodes: [missing] }],
    // Retired, and out of shape.
    ['structure.contains', { parent: 'G' }],
  );
  // Another agent: retired and out of shape, or with a node that is there already.
  const byOther = await declare(await connect(t), ['structure.contains', { parent: 'G' }], ['structure.node', { node: 'g', type: '' }]);
  because('already-declared', byBrain[0]);
  because('unknown-parent', byBrain[1]);
  because('malformed', byBrain[2]);
  because('retired', byBrain[3]);
  because('not-brain', ...byOther);
  await eventually(10_000, assertProjected);
  assert.deepEqual(unplacedOf([...byBrain, ...byOther]), ['"already-declared"', '"unknown-parent"', '"malformed"', '"retired"', '"not-brain"', '"not-brain"']);
});

test('a declaration that neo4j rejects leaves nothing behind, and is not skipped', { timeout: 5 * MINUTE }, async (t) => {
  const before = said().length;
  const from = await origin(t);
  // As with the episodes, a rule that is not ours: never twice the same name.
  cypher('CREATE CONSTRAINT foreign_name FOR (n:StructureNode) REQUIRE n.name IS UNIQUE');
  const written = await declare(
    await connect(t, brainToken),
    ['structure.node', { node: 'name/first', type: 'area', parent: 'g', episodes: [from.id] }, 'contenido-nombre-repetido'],
    ['structure.node', { node: 'name/second', type: 'area', parent: 'name/first', episodes: [from.id] }, 'contenido-nombre-repetido'],
  );
  // Only the code: the message of neo4j quotes the name.
  const line = 'projector: cannot write to neo4j (Neo.ClientError.Schema.ConstraintValidationFailed), will keep trying';
  await eventually(10_000, () => assert.equal(said().slice(before).join('\n'), line));
  // The episode of the declaration and the cursor were in the same write.
  assert.deepEqual(cypher('MATCH (p:Projector), (e:Episode) RETURN p.cursor, max(e.id)').slice(1), [`${written[0].id}, ${written[0].id}`]);
  cypher('DROP CONSTRAINT foreign_name');
  structure.push(node('name/first', 'area', 'contenido-nombre-repetido'), node('name/second', 'area', 'contenido-nombre-repetido'));
  structure.push(contains('g', 'name/first'), contains('name/first', 'name/second'), ...origins('name/first', from), ...origins('name/second', from));
  await eventually(10_000, assertProjected);
  await eventually(5_000, () => assert.equal(said().slice(before + 1).join('\n'), BACK));
});

test('an event out of shape declares nothing, and the cursor goes past it', { timeout: 5 * MINUTE }, async (t) => {
  const from = await origin(t);
  const good = { node: 'bad', type: 'area', parent: 'g', episodes: [from.id] };
  const brain = await connect(t, brainToken);
  const malformed = await declare(
    brain,
    ['structure.node'],
    ['structure.node', { node: 'bad', type: 'area' }],
    ...Object.keys(good).map((key): [string, Record<string, unknown>] => ['structure.node', { ...good, [key]: undefined }]),
    ['structure.node', { ...good, node: 'Bad' }],
    ['structure.node', { ...good, node: 'a'.repeat(129) }],
    ['structure.node', { ...good, parent: { id: 'g' } }],
    ['structure.node', { ...good, type: 7 }],
    ['structure.node', { ...good, episodes: [] }],
    ['structure.node', { ...good, episodes: [0] }],
    ['structure.node', { ...good, episodes: ['1'] }],
    ['structure.node', { ...good, episodes: [1.5] }],
    ['structure.node', { ...good, episodes: from.id }],
    ['structure.node', { ...good, text: '' }],
    ['structure.node', { ...good, saidBy: 'AI' }],
    ['structure.node', { ...good, memory: 'Decision' }],
    ['structure.node', { ...good, url: 'example.com/x' }],
    ['structure.node', { ...good, tags: [] }],
    ['structure.node', { ...good, tags: [''] }],
    ['structure.node', { ...good, tags: 'etiqueta' }],
    ['structure.relation'],
    ['structure.relation', { from: 'g', to: 'p' }],
    ['structure.relation', { from: 'g', to: 'p', type: '' }],
    ['structure.relation', { from: 'g', to: 'p', type: ['depends on'] }],
    ['structure.relation', { from: 'G', to: 'p', type: 'depends on' }],
    ['structure.other', { ...good, child: 'p', from: 'g', to: 'p' }],
  );
  because('malformed', ...malformed);
  // Retired comes before the shape.
  because('retired', ...(await declare(brain, ['structure.contains', { parent: 'g' }])));
  await eventually(10_000, assertProjected);
});

const cypherText = '"dobles" \'simples\' `graves` {llaves: $x}\n\\ \\n $x \'}) MATCH (n) DETACH DELETE n //';
// Every control character, the separators that some readers take for a new line, and characters of one to four bytes.
const controls = `${Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join('')}\x7f\x85  ﻿ ñ 日本 👩‍🚀`;

test('the texts of a node are kept as they are, and none of them stops the projector', { timeout: 5 * MINUTE }, async (t) => {
  const before = said().length;
  const from = await origin(t);
  // The longest name there can be, 1 MiB, with a type that takes almost all that is left of a request.
  const [longType, longName] = ['x'.repeat(1_000_000), 'é'.repeat(524_288)];
  const id = 'a'.repeat(128);
  const under = (parent: string) => ({ parent, episodes: [from.id] });
  // What a leaf may carry besides its name and its type, with the same characters.
  const odd = (value: string) => ({ text: value, tags: [value, 'MATCH (n) DETACH DELETE n'], url: `https://example.com/?q=${value}` });
  const half = { from: 'text/half', to: id, type: 'media \ud800 pareja' };
  const written = await declare(
    await connect(t, brainToken),
    ['structure.node', { node: 'text', type: 'group', ...under('me') }, 'Textos'],
    ['structure.node', { node: 'text/cypher', type: cypherText, ...under('text'), ...odd(cypherText) }, cypherText],
    ['structure.node', { node: 'text/match', type: 'MATCH (n) DETACH DELETE n', ...under('text') }, 'MATCH (n) DETACH DELETE n'],
    ['structure.node', { node: 'text/controls', type: controls, ...under('text'), ...odd(controls) }, controls],
    ['structure.node', { node: id, type: 'area', ...under('text'), extra: { deep: [null, { x: 1.5 }] } }, 'Identificador largo'],
    ['structure.node', { node: 'text/long', type: longType, ...under(id) }, longName],
    // Half of a pair is not a character. The log keeps it in metadata, and neo4j writes a question mark instead.
    ['structure.node', { node: 'text/half', type: 'media \ud800 pareja', ...under('text') }, 'Media pareja'],
    // The type of a relation is as free, and one that neo4j changes is still the same one the second time.
    ['structure.relation', { from: 'text/cypher', to: 'text/match', type: cypherText }],
    ['structure.relation', { from: 'text/cypher', to: 'text/match', type: 'MATCH (n) DETACH DELETE n' }],
    ['structure.relation', { from: 'text/controls', to: 'text/match', type: controls }],
    ['structure.relation', { from: 'text/long', to: id, type: longType }],
    ['structure.relation', half],
    ['structure.relation', half],
  );
  because('already-declared', written.at(-1) as Episode);
  structure.push(
    node('text', 'group', 'Textos'),
    node('text/cypher', cypherText, cypherText, odd(cypherText)),
    node('text/match', 'MATCH (n) DETACH DELETE n', 'MATCH (n) DETACH DELETE n'),
    node('text/controls', controls, controls, odd(controls)),
    node(id, 'area', 'Identificador largo'),
    node('text/long', longType, longName),
    node('text/half', 'media ? pareja', 'Media pareja'),
    contains('me', 'text'),
    ...['text/cypher', 'text/match', 'text/controls', id, 'text/half'].map((child) => contains('text', child)),
    contains(id, 'text/long'),
    ...['text', 'text/cypher', 'text/match', 'text/controls', id, 'text/long', 'text/half'].flatMap((placed) => origins(placed, from)),
    relation('text/cypher', 'text/match', cypherText),
    relation('text/cypher', 'text/match', 'MATCH (n) DETACH DELETE n'),
    relation('text/controls', 'text/match', controls),
    relation('text/long', id, longType),
    relation('text/half', id, 'media ? pareja'),
  );
  await eventually(10_000, assertProjected);
  assert.deepEqual(said().slice(before), []);
});

// From here on, the structure changes with time: a node moves, a node is invalidated, a relation is decided. Nothing is
// deleted: the graph keeps what holds now, and the log, everything before it.

// Declares each node under its parent, all of them from the same origin, and says what the graph gets.
async function place(client: Client, from: Episode, ...placed: [id: string, parent: string][]): Promise<void> {
  const nodes = placed.map(([id, parent]): [string, Record<string, unknown>, string] => [
    'structure.node',
    { node: id, type: 'area', parent, episodes: [from.id] },
    `Nodo ${id}`,
  ]);
  await declare(client, ...nodes);
  for (const [id, parent] of placed) structure.push(node(id, 'area', `Nodo ${id}`), contains(parent, id), ...origins(id, from));
}

test('a node moves to another parent, and takes with it everything it contains', { timeout: 5 * MINUTE }, async (t) => {
  const brain = await connect(t, brainToken);
  // An identifier says nothing of the parent: move/b is a galaxy.
  await place(brain, await origin(t), ['move', 'me'], ['move/a', 'move'], ['move/b', 'me'], ['move/x', 'move/a'], ['move/x/1', 'move/x'], ['move/x/2', 'move/x']);
  await eventually(10_000, assertProjected);
  const below = "MATCH path = (:StructureNode {id: 'me'})-[:CONTAINS*]->(n) WHERE n.id STARTS WITH 'move/x' RETURN n.id, length(path) ORDER BY n.id";
  assert.deepEqual(cypher(below).slice(1), ['"move/x", 3', '"move/x/1", 4', '"move/x/2", 4']);
  await declare(brain, ['structure.move', { node: 'move/x', parent: 'move/b' }]);
  replace(contains('move/a', 'move/x'), contains('move/b', 'move/x'));
  await eventually(10_000, assertProjected);
  assert.deepEqual(cypher(below).slice(1), ['"move/x", 2', '"move/x/1", 3', '"move/x/2", 3']);
  // Under the root too: it becomes a galaxy.
  await declare(brain, ['structure.move', { node: 'move/x/2', parent: 'me' }]);
  replace(contains('move/x', 'move/x/2'), contains('me', 'move/x/2'));
  await eventually(10_000, assertProjected);
  assert.deepEqual(cypher(below).slice(1), ['"move/x", 2', '"move/x/1", 3', '"move/x/2", 1']);
});

test('a node is invalidated where it is, and what it contains is still valid', { timeout: 5 * MINUTE }, async (t) => {
  const brain = await connect(t, brainToken);
  const from = await origin(t);
  await place(brain, from, ['old', 'me'], ['old/1', 'old'], ['old/2', 'old'], ['new', 'me']);
  // With a date of its own, which is not when the log took it: the invalidation is dated with it.
  const metadata = { node: 'old', reason: 'motivo-de-la-invalidacion', replacement: 'new' };
  const written = await post({ kind: 'structure.invalidate', content: 'Lo sustituye new', occurredAt: '2026-12-01T10:00:00+01:00', metadata }, brainToken);
  assert.deepEqual([written.status, written.json.occurredAt], [201, '2026-12-01T09:00:00.000Z']);
  const invalidated = { invalidatedAt: '2026-12-01T09:00:00.000Z', invalidatedReason: 'motivo-de-la-invalidacion', replacedBy: 'new' };
  replace(node('old', 'area', 'Nodo old'), node('old', 'area', 'Nodo old', invalidated));
  await eventually(10_000, assertProjected);
  // What it contains can leave it for its replacement, and something new can still go inside it.
  await declare(brain, ['structure.move', { node: 'old/1', parent: 'new' }]);
  replace(contains('old', 'old/1'), contains('new', 'old/1'));
  await place(brain, from, ['old/3', 'old']);
  await eventually(10_000, assertProjected);
  const which = 'MATCH (n:StructureNode) WHERE n.invalidatedAt IS NOT NULL RETURN n.id, n.invalidatedAt, n.invalidatedReason, n.replacedBy ORDER BY n.id';
  assert.deepEqual(cypher(which).slice(1), ['"old", "2026-12-01T09:00:00.000Z", "motivo-de-la-invalidacion", "new"']);
});

test('a node is revised: it says what the revision brings, and keeps the rest and its origins', { timeout: 5 * MINUTE }, async (t) => {
  const brain = await connect(t, brainToken);
  const [first, second] = [await origin(t), await origin(t)];
  const group = { idea: 'idea-del-grupo', body: '**Idea central.** `x` {y: $z}\n\n- [[says/leaf]]' };
  const leaf = { text: 'texto-de-says', body: '**Sin cerrar.** "Primer" informe', saidBy: 'user', tags: ['etiqueta-says'] };
  const written = await declare(
    brain,
    // Before the node is there: applied again over a graph that has it, it would do something.
    ['structure.revise', { node: 'says/leaf', episodes: [first.id], body: 'cuerpo-antes-de-tiempo' }],
    ['structure.node', { node: 'says', type: 'group', parent: 'me', episodes: [first.id], ...group }, 'Grupo says'],
    ['structure.node', { node: 'says/leaf', type: 'leaf', parent: 'says', episodes: [first.id], ...leaf }, 'Hoja says'],
  );
  because('unknown-node', written[0]);
  structure.push(node('says', 'group', 'Grupo says', group), contains('me', 'says'), ...origins('says', first));
  structure.push(node('says/leaf', 'leaf', 'Hoja says', leaf), contains('says', 'says/leaf'), ...origins('says/leaf', first));
  await eventually(10_000, assertProjected);

  await declare(
    brain,
    // Each of the three alone, with an origin it had and one it had not, and the same name or another one.
    ['structure.revise', { node: 'says/leaf', episodes: [first.id, second.id], body: '**Conclusión.** Segundo informe' }, 'Hoja says'],
    ['structure.revise', { node: 'says', episodes: [second.id], idea: 'idea-nueva-del-grupo' }, 'Grupo says, con otro nombre'],
    ['structure.revise', { node: 'says/leaf', episodes: [second.id], text: 'texto-nuevo-de-says' }, 'Hoja says'],
  );
  replace(node('says/leaf', 'leaf', 'Hoja says', leaf), node('says/leaf', 'leaf', 'Hoja says', { ...leaf, text: 'texto-nuevo-de-says', body: '**Conclusión.** Segundo informe' }));
  replace(node('says', 'group', 'Grupo says', group), node('says', 'group', 'Grupo says, con otro nombre', { ...group, idea: 'idea-nueva-del-grupo' }));
  structure.push(...origins('says/leaf', second), ...origins('says', second));
  await eventually(10_000, assertProjected);

  // Applied a second time, the same graph.
  const graph = dump();
  cypher(`MATCH (p:Projector) SET p.cursor = ${written[0].id - 1}`);
  await eventually(10_000, () => assert.deepEqual(dump(), graph));
});

test('a relation is born proposed, and a verdict accepts it or rejects it, once', { timeout: 5 * MINUTE }, async (t) => {
  const brain = await connect(t, brainToken);
  await declare(
    brain,
    ['structure.relation', { from: 'a', to: 'b', type: 'accepted later', reason: 'motivo-de-la-propuesta' }],
    ['structure.relation', { from: 'b', to: 'a', type: 'rejected later' }],
  );
  structure.push(relation('a', 'b', 'accepted later', 'proposed', 'motivo-de-la-propuesta'), relation('b', 'a', 'rejected later'));
  await eventually(10_000, assertProjected);
  await declare(
    brain,
    ['structure.verdict', { from: 'a', to: 'b', type: 'accepted later', status: 'accepted', reason: 'motivo-del-si' }],
    ['structure.verdict', { from: 'b', to: 'a', type: 'rejected later', status: 'rejected', reason: 'motivo-del-no' }],
  );
  // The reason of the state it is in, and only that one: the one before is in the log. A rejected one stays in the graph.
  replace(relation('a', 'b', 'accepted later', 'proposed', 'motivo-de-la-propuesta'), relation('a', 'b', 'accepted later', 'accepted', 'motivo-del-si'));
  replace(relation('b', 'a', 'rejected later'), relation('b', 'a', 'rejected later', 'rejected', 'motivo-del-no'));
  await eventually(10_000, assertProjected);
  const decided = "MATCH (from:StructureNode)-[r:RELATION]->(to) WHERE r.status <> 'proposed' RETURN from.id, r.type, to.id, r.status, r.reason ORDER BY r.status";
  assert.deepEqual(cypher(decided).slice(1), ['"a", "accepted later", "b", "accepted", "motivo-del-si"', '"b", "rejected later", "a", "rejected", "motivo-del-no"']);
});

test('only brain revises, moves, invalidates and decides', { timeout: 5 * MINUTE }, async (t) => {
  // Each of them, written by brain, would change the graph.
  const written = await declare(
    await connect(t),
    ['structure.revise', { node: 'says', episodes: [1], body: 'cuerpo-de-otro-agente' }],
    ['structure.move', { node: 'move/x', parent: 'move/a' }],
    ['structure.invalidate', { node: 'new', reason: 'motivo-de-otro-agente', replacement: 'old' }],
    ['structure.verdict', { from: 'b', to: 'a', type: 'depends on', status: 'accepted', reason: 'motivo-de-otro-agente' }],
  );
  because('not-brain', ...written);
  await eventually(10_000, assertProjected);
});

test('what does not revise, move, invalidate or decide changes nothing, and holds nothing back', { timeout: 5 * MINUTE }, async (t) => {
  const cases: [string, [string, Record<string, unknown>]][] = [
    ['root', ['structure.revise', { node: 'me', episodes: [1], body: 'cuerpo' }]],
    ['unknown-node', ['structure.revise', { node: 'ghost/revised', episodes: [1], body: 'cuerpo' }]],
    ['already-invalidated', ['structure.revise', { node: 'old', episodes: [1], body: 'cuerpo' }]],
    // A good origin and one that is not there: not even its name changes.
    ['missing-origin', ['structure.revise', { node: 'says', episodes: [1, Number.MAX_SAFE_INTEGER], body: 'cuerpo' }]],
    ['malformed', ['structure.revise', { node: 'says', body: 'cuerpo' }]],
    ['root', ['structure.move', { node: 'me', parent: 'move/b' }]],
    ['unknown-node', ['structure.move', { node: 'ghost/moved', parent: 'move/b' }]],
    ['unknown-parent', ['structure.move', { node: 'move/x', parent: 'ghost/parent' }]],
    ['already-there', ['structure.move', { node: 'move/x', parent: 'move/b' }]],
    ['cycle', ['structure.move', { node: 'move/x', parent: 'move/x' }]], // into itself
    ['cycle', ['structure.move', { node: 'move/x', parent: 'move/x/1' }]], // into what it contains
    ['root', ['structure.invalidate', { node: 'me', reason: 'motivo' }]],
    ['unknown-node', ['structure.invalidate', { node: 'ghost/invalidated', reason: 'motivo' }]],
    // Once is all: the first invalidation stays, with its date, its reason and its replacement.
    ['already-invalidated', ['structure.invalidate', { node: 'old', reason: 'otro-motivo', replacement: 'old/2' }]],
    ['unknown-replacement', ['structure.invalidate', { node: 'old/2', reason: 'motivo', replacement: 'ghost/replacement' }]],
    ['malformed', ['structure.invalidate', { node: 'old/2', reason: 'motivo', replacement: 'old/2' }]],
    ['malformed', ['structure.invalidate', { node: 'old/2' }]],
    // A relation moves on once, from proposed to accepted or rejected, and never back.
    ['already-decided', ['structure.verdict', { from: 'a', to: 'b', type: 'accepted later', status: 'rejected', reason: 'motivo' }]],
    ['unknown-relation', ['structure.verdict', { from: 'a', to: 'b', type: 'nobody proposed it', status: 'accepted', reason: 'motivo' }]],
    ['malformed', ['structure.verdict', { from: 'b', to: 'a', type: 'depends on', status: 'proposed', reason: 'motivo' }]],
    // The rejected one is still there: it cannot be proposed again.
    ['already-declared', ['structure.relation', { from: 'b', to: 'a', type: 'rejected later' }]],
  ];
  // Fifteen times each, as with the declarations, and after them a move that does something.
  const events = Array.from({ length: 15 }, () => cases.map(([, event]) => event)).flat();
  const written = await declare(await connect(t, brainToken), ...events, ['structure.move', { node: 'old/2', parent: 'new' }]);
  const expected = written.slice(0, -1).map((episode, i) => {
    because(cases[i % cases.length][0], episode);
    return `"${cases[i % cases.length][0]}"`;
  });
  replace(contains('old', 'old/2'), contains('new', 'old/2'));
  await eventually(10_000, assertProjected);
  assert.deepEqual(unplacedOf(written), [...expected, 'NULL']);
});

test('when several reasons hold to revise, move, invalidate or decide, the first one stays', { timeout: 5 * MINUTE }, async (t) => {
  const cases: [string, [string, Record<string, unknown>]][] = [
    ['root', ['structure.revise', { node: 'me', episodes: [Number.MAX_SAFE_INTEGER] }]],
    ['unknown-node', ['structure.revise', { node: 'ghost/revised', episodes: [Number.MAX_SAFE_INTEGER] }]],
    ['already-invalidated', ['structure.revise', { node: 'old', episodes: [Number.MAX_SAFE_INTEGER] }]],
    ['malformed', ['structure.move', { node: 'me' }]], // the shape before the root
    ['root', ['structure.move', { node: 'me', parent: 'ghost/parent' }]], // the root before the parent
    ['unknown-node', ['structure.move', { node: 'ghost/moved', parent: 'ghost/parent' }]], // the node before the parent
    ['malformed', ['structure.invalidate', { node: 'me', reason: 'motivo', replacement: 'me' }]],
    ['root', ['structure.invalidate', { node: 'me', reason: 'motivo', replacement: 'ghost/replacement' }]],
    ['already-invalidated', ['structure.invalidate', { node: 'old', reason: 'motivo', replacement: 'ghost/replacement' }]],
    ['malformed', ['structure.verdict', { from: 'ghost/a', to: 'ghost/b', type: 'x', status: 'proposed', reason: 'motivo' }]],
  ];
  const byBrain = await declare(await connect(t, brainToken), ...cases.map(([, event]) => event));
  // Who comes before anything else.
  const byOther = await declare(await connect(t), ['structure.verdict', { from: 'ghost/a', status: 'proposed' }]);
  byBrain.forEach((episode, i) => because(cases[i][0], episode));
  because('not-brain', ...byOther);
  await eventually(10_000, assertProjected);
  assert.deepEqual(unplacedOf([...byBrain, ...byOther]), [...cases.map(([reason]) => `"${reason}"`), '"not-brain"']);
});

test('applied a second time, moves, invalidations and verdicts leave the same graph', { timeout: 5 * MINUTE }, async (t) => {
  const from = await origin(t);
  const move = ['structure.move', { node: 'again/x', parent: 'again' }] as [string, Record<string, unknown>];
  const invalidate = ['structure.invalidate', { node: 'again', reason: 'motivo-de-again', replacement: 'again/x' }] as [string, Record<string, unknown>];
  const verdict = ['structure.verdict', { from: 'again', to: 'again/x', type: 'twice', status: 'accepted', reason: 'motivo-del-si' }] as [string, Record<string, unknown>];
  const written = await declare(
    await connect(t, brainToken),
    ['structure.node', { node: 'again', type: 'area', parent: 'me', episodes: [from.id] }, 'Nodo again'],
    // Before what they need: applied again over a graph that has it, they would do something.
    move,
    invalidate,
    verdict,
    ['structure.node', { node: 'again/x', type: 'area', parent: 'me', episodes: [from.id] }, 'Nodo again/x'],
    ['structure.relation', { from: 'again', to: 'again/x', type: 'twice' }],
    // Applied again over the graph they left, these would find it done.
    move,
    invalidate,
    verdict,
  );
  const invalidated = { invalidatedAt: written[7].occurredAt, invalidatedReason: 'motivo-de-again', replacedBy: 'again/x' };
  structure.push(node('again', 'area', 'Nodo again', invalidated), contains('me', 'again'), ...origins('again', from));
  structure.push(node('again/x', 'area', 'Nodo again/x'), contains('again', 'again/x'), ...origins('again/x', from));
  structure.push(relation('again', 'again/x', 'twice', 'accepted', 'motivo-del-si'));
  because('unknown-node', written[1]);
  because('unknown-replacement', written[2]);
  because('unknown-relation', written[3]);
  const expected = ['NULL', '"unknown-node"', '"unknown-replacement"', '"unknown-relation"', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL'];
  await eventually(10_000, assertProjected);
  assert.deepEqual(unplacedOf(written), expected);
  const graph = dump();
  cypher(`MATCH (p:Projector) SET p.cursor = ${written[0].id - 1}`);
  await eventually(10_000, () => assert.deepEqual(dump(), graph));
  assert.deepEqual(unplacedOf(written), expected);
});

// From here on, the structure as an agent reads it, with GET /api/structure and read_structure.

// What the read has to give, taken from the graph with cypher-shell and not with the code under test: every node with
// its parent and its origins, every relation with its state, every episode that placed nothing, and the cursor. From a
// node, only that one and everything in it, with their bodies.
function structureInGraph(from?: string): Structure {
  const lines = dump() as unknown[][];
  const all = (label: string) =>
    lines.filter((line) => line.length === 2 && (line[0] as string[])[0] === label).map((line) => Object.fromEntries(line[1] as [string, unknown][]));
  const links = (type: string) => lines.filter((line) => line[2] === type) as [string[], string, string, [string, unknown][], string[], unknown][];
  const parentOf = new Map(links('CONTAINS').map(([, parent, , , , child]) => [child, parent]));
  const within = (id?: string): boolean => id !== undefined && (id === from || within(parentOf.get(id)));
  const originsOf = Map.groupBy(links('HAS_EPISODE'), ([, id]) => id);
  // Only what is there: the graph has no property for what was not declared.
  const given = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
  const by =
    (...keys: string[]) =>
    (a: Record<string, unknown>, b: Record<string, unknown>) =>
      keys.map((key) => (a[key] === b[key] ? 0 : (a[key] as string) < (b[key] as string) ? -1 : 1)).find((order) => order !== 0) ?? 0;
  return {
    cursor: all('Projector')[0].cursor as number,
    nodes: all('StructureNode')
      .filter(({ id }) => from === undefined || within(id as string))
      .sort(by('id'))
      .map(({ id, type, name, text, idea, body, saidBy, memory, url, tags, invalidatedAt, invalidatedReason, replacedBy }) => ({
        id,
        type,
        name,
        parent: parentOf.get(id as string) ?? null,
        episodes: (originsOf.get(id as string) ?? []).map(([, , , , , episode]) => episode as number).sort((a, b) => a - b),
        ...given({ text, idea, body: from === undefined ? undefined : body, saidBy, memory, url, tags }),
        ...(invalidatedAt !== undefined && { invalidated: given({ at: invalidatedAt, reason: invalidatedReason, replacedBy }) }),
      })),
    relations: links('RELATION')
      .map(([, from, , properties, , to]) => ({ from, to, ...Object.fromEntries(properties) }))
      .sort(by('from', 'to', 'type')),
    unplaced: all('Episode')
      .filter(({ unplaced }) => unplaced !== undefined)
      .map(({ id, kind, unplaced }) => ({ episode: id, kind, code: unplaced }))
      .sort(by('episode')),
  };
}

test('an agent reads the structure of the graph, the same by mcp and by http, with any token', { timeout: 5 * MINUTE }, async (t) => {
  await eventually(10_000, assertProjected);
  const http = await request(port, { path: '/api/structure', token });
  assert.equal(http.status, 200);
  assert.deepEqual(http.json, structureInGraph());
  assert.deepEqual(cypher('MATCH (p:Projector) RETURN p.cursor').slice(1), [String(http.json.cursor)]);
  // The same JSON, to the byte, by MCP and by HTTP, with the token of the run and with the one of brain.
  for (const as of [token, brainToken]) {
    const read = await (await connect(t, as)).callTool({ name: 'read_structure', arguments: {} });
    assert.equal(read.isError, undefined);
    assert.equal(text(read), http.text);
    assert.equal((await request(port, { path: '/api/structure', token: as })).text, http.text);
  }
  const byId = new Map(http.json.nodes.map((node) => [node.id, node]));
  // The root is the only null. A node has only what was declared, and an invalidated one says so.
  assert.equal(JSON.stringify(byId.get('me')), '{"id":"me","type":"user","name":"Tú","parent":null,"episodes":[]}');
  const nulls: string[] = [];
  JSON.parse(http.text, (key, value) => (value === null && nulls.push(key), value));
  assert.deepEqual(nulls, ['parent']);
  assert.deepEqual(Object.keys(byId.get('move/x') ?? {}), ['id', 'type', 'name', 'parent', 'episodes']);
  assert.deepEqual(byId.get('old')?.invalidated, { at: '2026-12-01T09:00:00.000Z', reason: 'motivo-de-la-invalidacion', replacedBy: 'new' });
  // The texts come back as they were written.
  for (const [id, value] of [['text/cypher', cypherText], ['text/controls', controls]]) {
    const { type, name, text, tags, url } = byId.get(id) ?? {};
    assert.deepEqual({ type, name, text, tags, url }, { type: value, name: value, text: value, tags: [value, 'MATCH (n) DETACH DELETE n'], url: `https://example.com/?q=${value}` });
  }
  assert.ok(http.json.relations.some((relation) => relation.type === controls));
});

test('an agent reads what the nodes say from a node down, and never without asking for one', { timeout: 5 * MINUTE }, async (t) => {
  await eventually(10_000, assertProjected);
  const client = await connect(t);
  const ask = async (node: string) => {
    const http = await request(port, { path: `/api/structure?node=${encodeURIComponent(node)}`, token });
    assert.equal(http.status, 200);
    assert.equal(text(await client.callTool({ name: 'read_structure', arguments: { node } })), http.text);
    return http;
  };
  const whole = await request(port, { path: '/api/structure', token });
  assert.ok(!whole.text.includes('"body"'));
  assert.equal(whole.json.nodes.find((node: { id: string }) => node.id === 'says')?.idea, 'idea-nueva-del-grupo');
  // From the root, every node. From another, that one and what it contains. The rest of the answer is the same.
  const all = await ask('me');
  assert.deepEqual(all.json, structureInGraph('me'));
  assert.deepEqual(all.json.nodes.map(({ body, ...node }) => node), whole.json.nodes);
  const says = await ask('says');
  assert.deepEqual(says.json, structureInGraph('says'));
  assert.deepEqual(says.json.nodes.map(({ id, body }) => [id, body]), [
    ['says', '**Idea central.** `x` {y: $z}\n\n- [[says/leaf]]'],
    ['says/leaf', '**Conclusión.** Segundo informe'],
  ]);
  for (const nobody of ['nobody', 'No Es Un Id', "me'}) DETACH DELETE n //"]) assert.deepEqual((await ask(nobody)).json, { ...whole.json, nodes: [] });
  await assertProjected();
});

test('search finds a leaf by a word only its report has, with its path, never an invalidated one, and signs break nothing', { timeout: 5 * MINUTE }, async (t) => {
  const brain = await connect(t, brainToken);
  const from = await origin(t);
  const leaf = { body: 'Informe con la palabra zarzaparrilla, que no tiene ningún otro nodo vigente' };
  const gone = { body: 'zarzaparrilla también aquí' };
  const written = await declare(
    brain,
    ['structure.node', { node: 'search', type: 'area', parent: 'me', episodes: [from.id] }, 'Área search'],
    ['structure.node', { node: 'search/leaf', type: 'leaf', parent: 'search', episodes: [from.id], ...leaf }, 'Hoja search'],
    ['structure.node', { node: 'search/gone', type: 'leaf', parent: 'search', episodes: [from.id], ...gone }, 'Hoja invalidada'],
    ['structure.invalidate', { node: 'search/gone', reason: 'motivo-search' }],
  );
  structure.push(node('search', 'area', 'Área search'), contains('me', 'search'), ...origins('search', from));
  structure.push(node('search/leaf', 'leaf', 'Hoja search', leaf), contains('search', 'search/leaf'), ...origins('search/leaf', from));
  const invalidated = { ...gone, invalidatedAt: written[3].occurredAt, invalidatedReason: 'motivo-search' };
  structure.push(node('search/gone', 'leaf', 'Hoja invalidada', invalidated), contains('search', 'search/gone'), ...origins('search/gone', from));
  await eventually(10_000, assertProjected);

  // Neo4j fills the index in the background: what was just written is found a moment later.
  let found: { status: number; text: string; json: { nodes: SearchHit[] } } | undefined;
  await eventually(30_000, async () => {
    found = await request(port, { path: '/api/search?q=zarzaparrilla', token });
    assert.equal(found.status, 200, found.text);
    assert.deepEqual(found.json.nodes.map(({ id }) => id), ['search/leaf']);
  });
  const [hit] = found!.json.nodes;
  assert.deepEqual([hit.type, hit.name, hit.path], ['leaf', 'Hoja search', ['Tú', 'Área search']]);
  assert.ok(hit.score > 0);
  assert.ok(!found!.text.includes('"body"'));
  const client = await connect(t);
  assert.equal(text(await client.callTool({ name: 'search', arguments: { q: 'zarzaparrilla' } })), found!.text);
  // What a client writes is only text: no sign is syntax, and none of them is an error.
  for (const q of ['"(*:~ AND', '\\', ')))', 'zarzaparrilla~ OR *', "x' }) DETACH DELETE n //", '+-&&||!(){}[]^"~*?:/']) {
    const res = await request(port, { path: `/api/search?q=${encodeURIComponent(q)}`, token });
    assert.equal(res.status, 200, q);
  }
  assert.deepEqual((await request(port, { path: '/api/search?q=zarzaparrilla~%20OR%20*', token })).json.nodes.map(({ id }: SearchHit) => id), ['search/leaf']);
  await assertProjected();
});

test('with neo4j stopped or paused the structure is unavailable and the rest answers, and with it back it is read again', { timeout: 10 * MINUTE }, async (t) => {
  const before = said().length;
  const started = () => ok(docker(['inspect', '--format', '{{.Id}} {{.State.StartedAt}}', containerId()]), 'docker inspect');
  const brain = started();
  // Each surface says the same, and nothing more. What each one took is given back.
  async function unavailable(): Promise<number[]> {
    let asked = Date.now();
    const res = await request(port, { path: '/api/structure', token });
    const http = Date.now() - asked;
    assert.deepEqual([res.status, res.text], [503, '{"error":"structure unavailable"}']);
    const client = await connect(t);
    asked = Date.now();
    const read = await client.callTool({ name: 'read_structure', arguments: {} });
    const mcp = Date.now() - asked;
    assert.deepEqual([read.isError, text(read)], [true, 'structure unavailable']);
    return [http, mcp];
  }
  const readable = async () => {
    const res = await request(port, { path: '/api/structure', token });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, structureInGraph());
  };

  // If a check below fails, neo4j is not left stopped or paused for the tests after this one, nor for the cleanup.
  t.after(() => {
    compose(['unpause', 'neo4j']);
    compose(['start', '--wait', '--wait-timeout', '180', 'neo4j'], 4 * MINUTE);
  });
  ok(compose(['stop', 'neo4j'], 2 * MINUTE), 'compose stop');
  await unavailable();
  assert.equal((await request(port, { path: '/api/health' })).text, '{"ok":true}');
  const written = await (await connect(t)).callTool({ name: 'write_event', arguments: { kind: 'note', content: 'contenido-sin-estructura' } });
  assert.equal(JSON.parse(text(written)).created, true);
  ok(compose(['start', '--wait', '--wait-timeout', '180', 'neo4j'], 4 * MINUTE), 'compose start');
  await eventually(30_000, assertProjected);
  await eventually(10_000, readable);

  // A paused neo4j takes the connection and never answers: the read is given up on at its time limit.
  ok(compose(['pause', 'neo4j']), 'compose pause');
  for (const took of await unavailable()) assert.ok(took <= 6000, `${took} ms`);
  await eventually(15_000, () => assert.match(said().slice(before).join('\n'), /\(TimeoutError\)/));
  ok(compose(['unpause', 'neo4j']), 'compose unpause');
  await eventually(30_000, readable);
  assert.equal(started(), brain);
  // Only the projector said anything: two failures, and two times back.
  await eventually(5_000, () => {
    const lines = said().slice(before);
    assert.equal(lines.length, 4, lines.join('\n'));
    assert.match(lines[0], STOPPED);
    assert.match(lines[2], /^projector: cannot write to neo4j \(TimeoutError\), will keep trying$/);
    assert.deepEqual([lines[1], lines[3]], [BACK, BACK]);
  });
});

// From here on, the agent of the Brain: the worker from the host, with a model of its own, against this project.

/** The day of the quotes of an episode: the local day it was written, as a report says it. */
const dayOf = ({ recordedAt }: Episode) => {
  const when = new Date(recordedAt);
  return spoken(`${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`);
};

test('a round of the worker places a leaf under a group that is there and a doubt, and the next one writes nothing for a note it takes for known', { timeout: 5 * MINUTE }, async (t) => {
  const brain = brainClient({ SECOND_BRAIN_URL: `http://127.0.0.1:${port}/mcp`, SECOND_BRAIN_AGENT_TOKEN: brainToken });
  t.after(() => brain.close());
  const home = tempDir();
  const [origin] = await declare(await connect(t), ['note', undefined, 'contenido-para-el-agente']);
  // A galaxy of its own, declared by brain: the leaf needs a group that is there.
  await declare(await connect(t, brainToken), ['structure.node', { node: 'agente', type: 'galaxy', parent: 'me', episodes: [origin.id] }, 'Galaxia del agente']);
  // From the end of the log: what the tests above wrote is not news for this one.
  saveCursor(home, (await episodes()).at(-1)!.id);
  const runs: Parameters<Processor>[0][] = [];
  const answering = (...operations: object[]): Processor => async (run) => (runs.push(run), { operations });
  const written = async (after: Episode) => (await episodes()).filter((episode) => episode.id > after.id && episode.agent === 'brain');

  const [note] = await declare(await connect(t), ['note', undefined, 'El agente ordena las notas.']);
  const body = `**Conclusión.** Ordena las notas.\n\n> «El agente ordena las notas.» — la IA, ${dayOf(note)}`;
  await round({ brain, home, model: answering({ op: 'leaf', id: 'agente/hoja', parent: 'agente', name: 'Hoja del agente', text: 'Ordena', body }, { op: 'doubt', name: 'Duda del agente' }) });
  assert.deepEqual([runs[0].episode.id, runs[0].day], [note.id, dayOf(note)]);
  // The tray goes before its first doubt.
  assert.deepEqual(
    (await written(note)).map(({ source, kind, content, externalId }) => [source, kind, content, externalId]),
    [
      ['brain', 'structure.node', 'Hoja del agente', `worker:${note.id}:1`],
      ['brain', 'structure.node', 'Bandeja de dudas', `worker:${note.id}:0`],
      ['brain', 'structure.node', 'Duda del agente', `worker:${note.id}:2`],
    ],
  );
  structure.push(
    node('agente', 'galaxy', 'Galaxia del agente'),
    contains('me', 'agente'),
    ...origins('agente', origin),
    node('agente/hoja', 'leaf', 'Hoja del agente', { text: 'Ordena', body, saidBy: 'ai' }),
    contains('agente', 'agente/hoja'),
    ...origins('agente/hoja', note),
    node('doubts', 'group', 'Bandeja de dudas'),
    contains('me', 'doubts'),
    ...origins('doubts', note),
    node('doubts/duda-del-agente', 'leaf', 'Duda del agente', { saidBy: 'inferred' }),
    contains('doubts', 'doubts/duda-del-agente'),
    ...origins('doubts/duda-del-agente', note),
  );
  await eventually(10_000, assertProjected);

  const [known] = await declare(await connect(t), ['note', undefined, 'El agente ordena las notas, otra vez.']);
  await round({ brain, home, model: answering({ op: 'nothing', reason: 'Ya está en agente/hoja' }) });
  assert.equal(runs[1].episode.id, known.id);
  assert.deepEqual(await written(known), []);
  assert.ok(readCursor(home) >= known.id);
  assert.ok(facts(home).some(({ fact, reason }) => fact === 'nothing' && reason === 'Ya está en agente/hoja'));
});

test('a note deposited by the MCP of this Brain becomes a leaf, processed by the worker with Claude Code as its model', { timeout: 5 * MINUTE }, async (t) => {
  const home = tempDir();
  saveCursor(home, (await episodes()).at(-1)!.id);
  const deposited = JSON.parse(text(await (await connect(t)).callTool({ name: 'deposit', arguments: { content: 'Las notas depositadas llegan al grafo.', scope: 'agente', title: 'Depósitos', key: 'docker-1' } })));
  assert.equal(deposited.deposited, true);
  const dep: Episode = deposited.episode;
  const body = `**Conclusión.** Llegan al grafo.\n\n> «Las notas depositadas llegan al grafo.» — la IA, ${dayOf(dep)}`;
  const claude = fakeClaude(tempDir(), {
    start: { tools: ['mcp__brain__search', 'mcp__brain__read_structure', 'mcp__brain__read_episodes', 'StructuredOutput'] },
    reads: [['search', '{"q":"agente"}']],
    result: { structured_output: { operations: [{ op: 'leaf', id: 'agente/depositos', parent: 'agente', name: 'Depósitos', text: 'Llegan al grafo', body }] } },
  });
  const env = { SECOND_BRAIN_URL: `http://127.0.0.1:${port}/mcp`, SECOND_BRAIN_AGENT_TOKEN: brainToken, SECOND_BRAIN_AGENT_HOME: home, SECOND_BRAIN_CLAUDE_PATH: claude.path, HOME: home, PATH: '/usr/bin:/bin' };
  const brain = brainClient(env);
  const stop = new AbortController();
  const working = work({ brain, answer: claudeAnswerer(env), model: claudeProcessor(env), run: claudeEngine(env), home, signal: stop.signal, every: 100 });
  t.after(async () => {
    stop.abort();
    await working;
    await brain.close();
  });
  // The worker processes what arrived at its start.
  let leaf: Episode | undefined;
  await eventually(30_000, async () => {
    leaf = (await episodes()).find(({ externalId }) => externalId === `worker:${dep.id}:1`);
    assert.ok(leaf);
  });
  assert.deepEqual([leaf!.agent, leaf!.kind, leaf!.content, (leaf!.metadata as Record<string, unknown>).saidBy], ['brain', 'structure.node', 'Depósitos', 'ai']);
  // The search went through the server of its process to this Brain.
  const [{ messages }] = claude.launches();
  const [found] = messages
    .filter(({ type, response }) => type === 'control_response' && response.response?.mcp_response)
    .slice(1)
    .map(({ response }) => JSON.parse(response.response.mcp_response.result.content[0].text));
  assert.ok(found.nodes.some(({ id }: SearchHit) => id === 'agente'));
  structure.push(node('agente/depositos', 'leaf', 'Depósitos', { text: 'Llegan al grafo', body, saidBy: 'ai' }), contains('agente', 'agente/depositos'), ...origins('agente/depositos', dep));
  await eventually(10_000, assertProjected);
  assert.ok(!JSON.stringify(claude.launches()).includes(brainToken));
});

test('a question by the MCP of this Brain is answered by the worker of the Mac, which searches, opens a node and cites it', { timeout: 5 * MINUTE }, async (t) => {
  const home = tempDir();
  const claude = fakeClaude(tempDir(), {
    start: { tools: ['mcp__brain__search', 'mcp__brain__read_structure', 'mcp__brain__read_episodes', 'StructuredOutput'] },
    reads: [
      ['search', '{"q":"zarzaparrilla"}'],
      ['read_structure', '{"node":"search/leaf"}'],
    ],
    result: { structured_output: { answer: 'La zarzaparrilla está en la hoja search.', nodes: ['search/leaf', 'no-existe'] } },
  });
  const env = {
    SECOND_BRAIN_URL: `http://127.0.0.1:${port}/mcp`,
    SECOND_BRAIN_AGENT_TOKEN: brainToken,
    SECOND_BRAIN_AGENT_HOME: home,
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    HOME: home,
    PATH: '/usr/bin:/bin',
  };
  const brain = brainClient(env);
  const stop = new AbortController();
  saveCursor(home, (await episodes()).at(-1)!.id);
  const working = work({ brain, answer: claudeAnswerer(env), model: claudeProcessor(env), run: claudeEngine(env), home, signal: stop.signal, every: 100 });
  t.after(async () => {
    stop.abort();
    await working;
    await brain.close();
  });
  // Once it has claimed, the Brain takes it as running, and ask waits for its answer.
  await eventually(10_000, () => assert.ok(fs.readFileSync(path.join(home, 'agent.jsonl'), 'utf8').includes('worker-started')));
  await sleep(500);
  const asked = JSON.parse(text(await (await connect(t)).callTool({ name: 'ask', arguments: { question: '¿Dónde está la zarzaparrilla?' } })));
  assert.deepEqual([asked.answered, asked.answer, asked.nodes], [true, 'La zarzaparrilla está en la hoja search.', ['search/leaf']]);
  const [{ messages }] = claude.launches();
  const [found] = messages
    .filter(({ type, response }) => type === 'control_response' && response.response?.mcp_response)
    .slice(1)
    .map(({ response }) => JSON.parse(response.response.mcp_response.result.content[0].text));
  assert.deepEqual(found.nodes.map(({ id }: SearchHit) => id), ['search/leaf']);
  // The question and its answer stay in log.db, and nothing of them goes to the graph.
  await assertProjected();
});

// From here on, the engine of the extraction: its command on the host, with a fake Claude Code, against this project.

test('what the AIs of the user answer, ChatGPT in its browser, Claude from its export, the sessions of Claude Code and its connectors, reaches this Brain, the answers raw and the chats whole, and each one is a loose episode with its title', { timeout: 5 * MINUTE }, async (t) => {
  extractorToken = ok(compose(['exec', '-T', 'brain', 'node', 'src/cli.ts', 'token', 'create', 'extractor']), 'token create').trim();
  const before = (await episodes()).at(-1)!;
  const answer = (source: string) => `{"proyectos": [{"nombre": "contenido-extraido-${source}"}]}`;
  const claude = fakeClaude(tempDir(), {
    in: {
      'extract-chatgpt': inChrome({ result: { structured_output: { session: true, answered: true, answer: answer('chatgpt') } } }),
      'extract-connectors': {
        servers: [{ name: 'claude.ai Notion', status: 'pending', source: 'claudeai' }],
        start: { tools: ['mcp__claude_ai_Notion__notion-search', 'StructuredOutput'], mcp_servers: [{ name: 'claude.ai Notion', status: 'connected', source: 'claudeai' }] },
        result: { structured_output: { answer: answer('claude-code') } },
      },
    },
  });
  // Made up: the export of Claude, and a session of Claude Code in the fake HOME. The real ~/.claude is never read.
  const zip = zipOf({ 'conversations.json': JSON.stringify([exported('chat-del-motor', 'Un chat', 'una pregunta')]) });
  const home = tempDir();
  const tmp = tempDir();
  fs.writeFileSync(path.join(home, 'connectors.json'), '["mcp__claude_ai_Notion__notion-search"]');
  leaveSession(home, 'sesion-del-motor', [sessionLine('sesion-del-motor', 1, 'otra pregunta')]);
  const env = {
    SECOND_BRAIN_URL: `http://127.0.0.1:${port}/mcp`,
    SECOND_BRAIN_EXTRACTOR_TOKEN: extractorToken,
    SECOND_BRAIN_AGENT_HOME: home,
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    HOME: home,
    PATH: '/usr/bin:/bin',
    TMPDIR: tmp,
  };
  assert.deepEqual(await command('extract.ts', env, 'chats'), { code: 0, stdout: '', stderr: '' });
  const wrote = (source: string) => ({ code: 0, stdout: `${source}: 1 chats written, 0 already there, 0 waiting for your review, 0 over the limit of the log\n`, stderr: '' });
  assert.deepEqual(await command('extract.ts', env, 'claude-export', zip), wrote('claude'));
  assert.deepEqual(await command('extract.ts', env, 'connectors'), { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await command('extract.ts', env, 'sessions'), wrote('claude-code-sessions'));
  // Only ChatGPT and the connectors took a Claude Code, and the copy of the export is gone.
  assert.equal(claude.launches().length, 2);
  assert.deepEqual(fs.readdirSync(tmp), []);

  const written = (await episodes()).filter((episode) => episode.id > before.id);
  assert.deepEqual(
    written.map(({ agent, source, kind, content, metadata }) => [agent, source, kind, content, metadata]).sort(),
    [
      ['extractor', 'chatgpt', 'extraction.chats', answer('chatgpt'), { title: 'Mapa de chats de ChatGPT' }],
      ['extractor', 'claude', 'chat', '## tú, 2026-03-04 10:01\n\nuna pregunta', { title: 'Un chat', chat: 'chat-del-motor', messages: 1, url: 'https://claude.ai/chat/chat-del-motor' }],
      ['extractor', 'claude-code', 'extraction.connectors', answer('claude-code'), { title: 'Mapa de conectores' }],
      ['extractor', 'claude-code-sessions', 'chat', '## tú, 2026-03-04 10:01\n\notra pregunta', { title: 'Sin título', chat: 'sesion-del-motor', messages: 1, project: '-Users-ana-proyecto' }],
    ],
  );
  // assertProjected() sees every property: each one an (:Episode) with its title, without a reason, and the structure as
  // it was. And none hangs from a node.
  await eventually(10_000, assertProjected);
  assert.deepEqual(cypher(`MATCH (e:Episode) WHERE e.id IN [${written.map((e) => e.id)}] AND (EXISTS { ()--(e) } OR e.unplaced IS NOT NULL) RETURN count(e)`), [
    'count(e)',
    '0',
  ]);
  assert.ok(!JSON.stringify(claude.launches()).includes(extractorToken));
});

// From here on, the heavy sleep: its command on the host, with a fake Claude Code, against this project.

test('the heavy sleep takes two chats from their files to a project with its reports and its suns: the review, the projects, the approval; launched again it writes nothing twice, and starts a new one once it had finished', { timeout: 5 * MINUTE }, async (t) => {
  const home = tempDir();
  const tmp = tempDir();
  // Made up: a ZIP of the export, a session of Claude Code in the fake HOME, and connectors.json.
  const zip = zipOf({ 'conversations.json': JSON.stringify([exported('chat-del-sueno', 'Un chat del sueño', 'una pregunta')]) });
  const secrets = Array(5).fill('contraseña').join(' ');
  const session = leaveSession(home, 'sesion-del-sueno', [sessionLine('sesion-del-sueno', 1, secrets)]);
  const before = fs.readFileSync(session, 'utf8');
  fs.writeFileSync(path.join(home, 'connectors.json'), '["mcp__claude_ai_Notion__notion-search"]');
  // From the end of the log, with a note after it: the sleep leaves it for the worker, and its cursor where it was.
  const last = (await episodes()).at(-1)!.id;
  saveCursor(home, last);
  assert.equal((await post({ kind: 'note', content: 'una nota' })).status, 201);
  const log = async () => (await episodes()).filter((episode) => episode.id > last + 1);

  const answer = (source: string) => `{"proyectos": [{"nombre": "contenido-del-sueno-${source}"}]}`;
  // The sleep never asks ChatGPT: the export, the sessions and the connectors are written, in that order, the next ids.
  const [fromExport, fromSessions] = [last + 2, last + 3];
  const ofMethod = (answer: object): Script => ({ servers: [], start: { tools: ['StructuredOutput'], mcp_servers: [] }, result: { structured_output: answer } });
  const texts = {
    'sueno/tecnica/pregunta': '**Conclusión.** Preguntas algo.\n\n> «una pregunta» — tú, 4 mar 2026',
    'sueno/tecnica/claves': '**Sin cerrar.** Solo lo mencionas.',
    'sueno/tecnica': '**Idea central.** [[sueno/tecnica/pregunta]] va antes que [[sueno/tecnica/claves]].',
    sueno: '**Idea central.** Todo está en [[sueno/tecnica]].',
  };
  const written = (...ids: (keyof typeof texts)[]) => ids.map((id) => ({ id, body: texts[id] }));
  // One fake for the whole sleep, which takes its script by the name of its working directory.
  const scripts = (chatgpt: boolean): Script => ({
    in: {
      'extract-chatgpt': inChrome({ result: { structured_output: chatgpt ? { session: true, answered: true, answer: answer('chatgpt') } : { session: false } } }),
      'extract-connectors': {
        servers: [{ name: 'claude.ai Notion', status: 'pending', source: 'claudeai' }],
        start: { tools: ['mcp__claude_ai_Notion__notion-search', 'StructuredOutput'], mcp_servers: [{ name: 'claude.ai Notion', status: 'connected', source: 'claudeai' }] },
        result: { structured_output: { answer: answer('claude-code') } },
      },
      'method-projects': ofMethod({ projects: [{ id: 'sueno', name: 'Proyecto del sueño', project: true, chats: [fromExport, fromSessions] }] }),
      'method-read': ofMethod({
        data: [
          { what: 'Preguntas algo', who: 'tú', day: '2026-03-04', episode: fromExport, quote: 'una pregunta' },
          { what: 'Nombras las claves', who: 'tú', day: '2026-03-04', episode: fromSessions, quote: 'contraseña contraseña' },
        ],
        traits: [],
      }),
      'method-tree': ofMethod({
        nodes: [
          { id: 'sueno/tecnica', type: 'group', parent: 'sueno', name: 'Parte técnica', saidBy: 'inferred', data: [] },
          { id: 'sueno/tecnica/pregunta', type: 'leaf', parent: 'sueno/tecnica', name: 'La pregunta', text: 'Preguntas algo', saidBy: 'user', memory: 'episodic', data: [1] },
          { id: 'sueno/tecnica/claves', type: 'leaf', parent: 'sueno/tecnica', name: 'Las claves', text: 'Las nombras', saidBy: 'user', data: [2] },
        ],
        relations: [{ from: 'sueno/tecnica/claves', to: 'sueno/tecnica/pregunta', type: 'ejemplo de', reason: 'Una sale de la otra' }],
        doubts: [{ name: '¿De quién son?', text: 'No lo dices', data: [2] }],
        ...{ changes: [], moves: [], invalidations: [] },
      }),
      'method-reports': ofMethod({ texts: written('sueno/tecnica/pregunta', 'sueno/tecnica/claves') }),
      'method-suns': ofMethod({ texts: written('sueno/tecnica', 'sueno').map((text) => ({ ...text, idea: `Idea de ${text.id}` })) }),
    },
  });
  const dir = tempDir();
  const claude = fakeClaude(dir, scripts(false));
  const env = {
    SECOND_BRAIN_URL: `http://127.0.0.1:${port}/mcp`,
    SECOND_BRAIN_EXTRACTOR_TOKEN: extractorToken,
    SECOND_BRAIN_AGENT_TOKEN: brainToken,
    SECOND_BRAIN_AGENT_HOME: home,
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    HOME: home,
    PATH: '/usr/bin:/bin',
    TMPDIR: tmp,
  };
  const sleeping = () => command('sleep.ts', env, zip);
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(home, name), 'utf8'));
  const slept = () => facts(home).filter(({ fact }) => fact === 'slept').at(-1);
  // The launches, by their working directory. None for the chats: the code reads them.
  let seen = 0;
  const launched = () => {
    const all = claude.launches().map(({ cwd }) => path.basename(cwd));
    const since = all.slice(seen);
    seen = all.length;
    return since;
  };
  const fields = (list: Episode[]) => list.map(({ agent, source, kind, content, externalId }) => [agent, source, kind, content, externalId]);
  const waiting = 'projects: waiting for your review, in the web or in projects.json. Launch the sleep again when they are approved\n';

  // 0. The review: the session names credentials, and the user says that it goes.
  const review = await command('extract.ts', env, 'review', zip);
  const { id, last: message, verdict } = JSON.parse(review.stdout);
  assert.deepEqual([review.code, id, verdict], [0, 'sesion-del-sueno', 'waiting']);
  fs.writeFileSync(path.join(home, 'chats.json'), JSON.stringify({ [id]: message }));

  // 1. Every source is written, and the projects wait: no structure yet. ChatGPT is not asked.
  assert.deepEqual(await sleeping(), { code: 0, stdout: 'slept: waiting-projects\n', stderr: waiting });
  const { start } = read('sleep.json');
  const first = await log();
  assert.deepEqual(fields(first), [
    ['extractor', 'claude', 'chat', '## tú, 2026-03-04 10:01\n\nuna pregunta', 'chat:chat-del-sueno:chat-del-sueno-1'],
    ['extractor', 'claude-code-sessions', 'chat', `## tú, 2026-03-04 10:01\n\n${secrets}`, 'chat:sesion-del-sueno:sesion-del-sueno-1'],
    ['extractor', 'claude-code', 'extraction.connectors', answer('claude-code'), `sleep:${start}`],
  ]);
  assert.deepEqual(launched(), ['extract-connectors', 'method-projects']);
  const proposed = read('projects.json');
  assert.deepEqual([proposed.approved, proposed.projects], [false, [{ id: 'sueno', name: 'Proyecto del sueño', project: true, chats: ['chat-del-sueno', 'sesion-del-sueno'] }]]);
  assert.ok(proposed.none.some((chat: string) => chat.startsWith('map:claude-code:')));
  assert.equal(readCursor(home), last);

  // 2. Approved: the project is read, ordered and written, and the note is left for the worker. The sleep finishes.
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ ...proposed, approved: true }));
  assert.deepEqual(await sleeping(), { code: 0, stdout: 'slept: consumed\n', stderr: '' });
  assert.deepEqual(launched(), ['method-read', 'method-tree', 'method-reports', 'method-suns', 'method-suns']);
  const declared = (await log()).slice(first.length);
  const event = (n: number) => `method:${start}:sueno:1:${n}`;
  assert.deepEqual(fields(declared), [
    ['brain', 'brain', 'structure.node', 'Proyecto del sueño', event(0)],
    ['brain', 'brain', 'structure.node', 'Parte técnica', event(1)],
    ['brain', 'brain', 'structure.node', 'La pregunta', event(2)],
    ['brain', 'brain', 'structure.node', 'Las claves', event(3)],
    ['brain', 'brain', 'structure.relation', 'ejemplo de', event(4)],
    ['brain', 'brain', 'structure.node', '¿De quién son?', event(5)],
    ['brain', 'brain', 'structure.revise', 'Proyecto del sueño', event(6)],
  ]);
  assert.equal(readCursor(home), last);
  const { at, ...summary } = slept();
  const one = { wrote: 1, already: 0, waiting: 0, large: 0 };
  assert.deepEqual(summary, {
    fact: 'slept',
    start,
    fresh: false,
    sources: { chatgpt: 'off', claude: 'done', 'claude-code-sessions': 'done', 'claude-code': 'done' },
    chats: {},
    method: { projects: 1, failed: 0, events: 7, nodes: 5, doubts: 1, calls: 5 },
    ending: 'consumed',
  });
  assert.deepEqual(facts(home).find(({ fact }) => fact === 'slept')!.chats, { claude: one, 'claude-code-sessions': one });
  const { quotes, removed, empty, faults, unplaced } = facts(home).find(({ fact }) => fact === 'project')!;
  assert.deepEqual([quotes, removed, empty, faults, unplaced], [1, 0, 0, 0, {}]);
  const [chat, secret] = first;
  const sun = (id: 'sueno' | 'sueno/tecnica') => ({ idea: `Idea de ${id}`, body: texts[id] });
  const doubt = 'doubts/sueno/de-quien-son';
  structure.push(
    node('sueno', 'galaxy', 'Proyecto del sueño', sun('sueno')),
    contains('me', 'sueno'),
    ...origins('sueno', chat, secret),
    node('sueno/tecnica', 'group', 'Parte técnica', { ...sun('sueno/tecnica'), saidBy: 'inferred' }),
    contains('sueno', 'sueno/tecnica'),
    ...origins('sueno/tecnica', chat, secret),
    node('sueno/tecnica/pregunta', 'leaf', 'La pregunta', { text: 'Preguntas algo', body: texts['sueno/tecnica/pregunta'], saidBy: 'user', memory: 'episodic' }),
    contains('sueno/tecnica', 'sueno/tecnica/pregunta'),
    ...origins('sueno/tecnica/pregunta', chat),
    node('sueno/tecnica/claves', 'leaf', 'Las claves', { text: 'Las nombras', body: texts['sueno/tecnica/claves'], saidBy: 'user' }),
    contains('sueno/tecnica', 'sueno/tecnica/claves'),
    ...origins('sueno/tecnica/claves', secret),
    relation('sueno/tecnica/claves', 'sueno/tecnica/pregunta', 'ejemplo de', 'proposed', 'Una sale de la otra'),
    node(doubt, 'leaf', '¿De quién son?', { text: 'No lo dices', saidBy: 'inferred' }),
    contains('doubts', doubt),
    ...origins(doubt, secret),
  );
  await eventually(10_000, assertProjected);

  assert.deepEqual([read('sleep.json').finished, fs.existsSync(path.join(home, 'work'))], [true, false]);

  // 3. ChatGPT, asked by hand for what is new since its last map, the one that a test above left: the button of the web.
  fakeClaude(dir, scripts(true));
  const whole = await episodes();
  const [lastMap] = whole.filter(({ source, kind }) => source === 'chatgpt' && kind === 'extraction.chats').reverse();
  assert.deepEqual(await command('extract.ts', env, 'chats', '--new'), { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(launched(), ['extract-chatgpt']);
  const [{ messages }] = claude.launches().slice(-1);
  assert.ok(messages[0].request.systemPrompt[0].includes(` https://chatgpt.com/?q=${encodeURIComponent(since(localDay(new Date(lastMap.recordedAt))))}\n`));
  const fromChatGPT = (await episodes()).slice(whole.length);
  assert.deepEqual(fields(fromChatGPT), [['extractor', 'chatgpt', 'extraction.chats', answer('chatgpt'), null]]);

  // 4. Launched again, a new sleep: the connectors answer again, with another externalId, no chat is written twice, and
  // ChatGPT is not asked. Its map is a chat of its own, and it is proposed; the cursor of the worker stays where it was.
  assert.deepEqual(await sleeping(), { code: 0, stdout: 'slept: waiting-projects\n', stderr: waiting });
  assert.deepEqual(launched(), ['extract-connectors', 'method-projects']);
  const next = read('sleep.json').start;
  assert.ok(next > start, `${next} > ${start}`);
  assert.deepEqual(fields((await episodes()).slice(whole.length + 1)), [['extractor', 'claude-code', 'extraction.connectors', answer('claude-code'), `sleep:${next}`]]);
  assert.deepEqual([slept().fresh, slept().sources, slept().ending], [true, { chatgpt: 'off', claude: 'already', 'claude-code-sessions': 'already', 'claude-code': 'wrote' }, 'waiting-projects']);
  const again = read('projects.json');
  assert.deepEqual(again.projects, proposed.projects);
  assert.ok(again.none.includes(`map:chatgpt:${fromChatGPT[0].id}`));
  assert.equal(readCursor(home), last);

  // 5. Approved as it came, of no project, nothing is read: the sleep ends, and what it kept of the method goes.
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ ...again, approved: true }));
  assert.deepEqual(await sleeping(), { code: 0, stdout: 'slept: consumed\n', stderr: '' });
  assert.deepEqual(launched(), []);
  assert.deepEqual([read('sleep.json').finished, fs.existsSync(path.join(home, 'work'))], [true, false]);

  await eventually(10_000, assertProjected);
  // The session is as it was, nothing was left in the temporary folder, and no token went to Claude Code.
  assert.equal(fs.readFileSync(session, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.ok(!JSON.stringify(claude.launches()).includes(extractorToken));
  assert.ok(!JSON.stringify(claude.launches()).includes(brainToken));
});

test('without its volume the graph is built again from the log, the same', { timeout: 10 * MINUTE }, async () => {
  // The whole of it, with what the tests above declared: four levels under the root, relations, origins, titles, tags,
  // the reasons of what placed nothing, what moved, what was invalidated and the state of each relation.
  await assertProjected();
  for (const type of ['CONTAINS', 'RELATION', 'HAS_EPISODE']) assert.ok(structure.some((line) => (line as unknown[])[2] === type), type);
  const graph = dump();
  for (const key of ['"title"', '"tags"', '"idea"', '"body"', '"invalidatedAt"', '"replacedBy"', '"accepted"', '"rejected"']) {
    assert.ok(graph.some((line) => JSON.stringify(line).includes(key)), key);
  }
  // No node is an orphan, also after the moves: the root is the only one without a parent, none has two, none is inside
  // itself, and all the others come from somewhere.
  assert.deepEqual(cypher('MATCH (n:StructureNode) WHERE NOT EXISTS { ()-[:CONTAINS]->(n) } RETURN n.id'), ['n.id', '"me"']);
  assert.deepEqual(cypher('MATCH (n:StructureNode) WHERE COUNT { ()-[:CONTAINS]->(n) } > 1 RETURN count(n)'), ['count(n)', '0']);
  assert.deepEqual(cypher('MATCH (n)-[:CONTAINS*1..]->(n) RETURN count(n)'), ['count(n)', '0']);
  assert.deepEqual(cypher("MATCH (n:StructureNode) WHERE n.id <> 'me' AND NOT EXISTS { (n)-[:HAS_EPISODE]->() } RETURN count(n)"), ['count(n)', '0']);
  // Every reason is there to be built again, and only what says it is about the structure has one.
  assert.deepEqual(cypher('MATCH (e:Episode) WHERE e.unplaced IS NOT NULL RETURN DISTINCT e.unplaced ORDER BY e.unplaced').slice(1), [
    '"already-decided"',
    '"already-declared"',
    '"already-invalidated"',
    '"already-there"',
    '"cycle"',
    '"malformed"',
    '"missing-origin"',
    '"not-brain"',
    '"retired"',
    '"root"',
    '"unknown-node"',
    '"unknown-parent"',
    '"unknown-relation"',
    '"unknown-replacement"',
  ]);
  assert.deepEqual(cypher("MATCH (e:Episode) WHERE e.unplaced IS NOT NULL AND NOT e.kind STARTS WITH 'structure.' RETURN count(e)"), ['count(e)', '0']);
  const log = await episodes();
  const started = () => ok(docker(['inspect', '--format', '{{.Id}} {{.State.StartedAt}}', containerId()]), 'docker inspect');
  const brain = started();
  assert.ok(isolated && PROJECT.startsWith('sbtest-'));
  ok(compose(['rm', '-s', '-f', 'neo4j'], 2 * MINUTE), 'compose rm');
  ok(docker(['volume', 'rm', `${PROJECT}_neo4j-data`]), 'docker volume rm');
  up();
  await eventually(60_000, () => assert.deepEqual(dump(), graph));
  assert.deepEqual(await episodes(), log);
  // brain was neither restarted nor told.
  assert.equal(started(), brain);
});

// From here on, the password of neo4j. Only the file of the browser asks for one.

// With a space and a letter of two bytes: the health check passes it through a shell, and brain encodes it.
const PASSWORD = `contraseña ${randomBytes(8).toString('hex')}`;
const WRONG = randomBytes(16).toString('hex');

// What the project becomes with the file of the browser. `config` only reads: it starts nothing.
const browser = (neo4jPassword?: string) => docker([...composeArgs([COMPOSE_FILE, BROWSER_FILE]), 'config', '--format', 'json'], MINUTE, neo4jPassword);

// Turns the password on as that file does, with another one made out of it, outside the repo: the same settings and the
// same health check, and nothing published.
function askForPassword(brainPassword: string): void {
  const { neo4j } = JSON.parse(ok(browser(PASSWORD), 'compose config')).services;
  const services = {
    brain: { environment: { SECOND_BRAIN_NEO4J_PASSWORD: brainPassword } },
    neo4j: { environment: neo4j.environment, healthcheck: neo4j.healthcheck },
  };
  const file = path.join(tempDir(), 'compose.password.yaml');
  fs.writeFileSync(file, JSON.stringify({ services })); // JSON is YAML too
  files = [COMPOSE_FILE, file];
  password = PASSWORD;
}

// Not as it is, and not as it travels. A new container starts its output again, so this goes before each one is replaced.
function assertPasswordUnsaid(): void {
  const logs = output();
  for (const secret of [PASSWORD, WRONG]) {
    for (const form of [secret, Buffer.from(`neo4j:${secret}`).toString('base64')]) assert.ok(!logs.includes(form), form);
  }
}

test('the file of the browser publishes neo4j on 127.0.0.1 only, and takes a password from outside the repo', () => {
  for (const missing of [undefined, '']) {
    const { status, stderr } = browser(missing);
    assert.notEqual(status, 0);
    assert.match(stderr, /SECOND_BRAIN_NEO4J_PASSWORD/);
  }
  const config = ok(browser(PASSWORD), 'compose config');
  const { brain, neo4j } = JSON.parse(config).services;
  // The page and the data, each on its own number: neo4j tells the browser to look for the data on 7687.
  assert.deepEqual(
    neo4j.ports.map(({ host_ip, published, target }: Record<string, unknown>) => [host_ip, published, target]),
    [['127.0.0.1', '7474', 7474], ['127.0.0.1', '7687', 7687]],
  );
  // And nothing else is different, the ports of brain and the volumes among the rest.
  const normal = resolved().services;
  assert.deepEqual(brain, { ...normal.brain, environment: { ...normal.brain.environment, SECOND_BRAIN_NEO4J_PASSWORD: PASSWORD } });
  assert.deepEqual(neo4j, {
    ...normal.neo4j,
    environment: { ...normal.neo4j.environment, NEO4J_AUTH: `neo4j/${PASSWORD}` },
    healthcheck: { ...normal.neo4j.healthcheck, test: neo4j.healthcheck.test },
    networks: { ...normal.neo4j.networks, edge: null },
    ports: neo4j.ports,
  });
  // Those two places, and no other: the health check finds the password inside the container.
  assert.equal(config.split(PASSWORD).length - 1, 2);
  // In the file there is only the name of the variable, without a value to fall back on.
  const settings = [...fs.readFileSync(BROWSER_FILE, 'utf8').matchAll(/^ *(\w*(?:AUTH|PASSWORD)): "(.*)"$/gm)].map(([, name, value]) => [
    name,
    value.replace(/\$\{SECOND_BRAIN_NEO4J_PASSWORD:\?[^}]+\}/, '<password>'),
  ]);
  assert.deepEqual(settings, [['SECOND_BRAIN_NEO4J_PASSWORD', '<password>'], ['NEO4J_AUTH', 'neo4j/<password>']]);
});

test('with a password brain keeps writing in the graph, and nobody gets in without it', { timeout: 10 * MINUTE }, async () => {
  askForPassword(PASSWORD);
  // It waits for both to be healthy, and the health check of neo4j needs the password too.
  up();
  const { status, stderr } = compose(['exec', '-T', 'neo4j', 'cypher-shell', 'RETURN 1']);
  assert.notEqual(status, 0);
  assert.match(stderr, /unauthorized/);
  assert.equal((await post({ kind: 'note', content: 'contenido-con-clave' })).status, 201);
  await eventually(30_000, assertProjected);
  assertPasswordUnsaid();
});

test('with a password that neo4j rejects brain answers the same, and does not say it', { timeout: 10 * MINUTE }, async () => {
  askForPassword(WRONG);
  up('brain');
  const line = 'projector: cannot write to neo4j (Neo.ClientError.Security.Unauthorized), will keep trying';
  await eventually(10_000, () => assert.equal(said().join('\n'), line));
  assert.equal((await post({ kind: 'note', content: 'contenido-sin-clave' })).status, 201);
  assert.equal((await request(port, { path: '/api/health' })).status, 200);
  // After the third attempt neo4j answers with another error for a few seconds. It is still the same failure.
  await sleep(5000);
  assert.equal(said().join('\n'), line);
  assertPasswordUnsaid();
});

test('with compose.yaml alone again there is no password, and the graph is still there', { timeout: 10 * MINUTE }, async () => {
  files = [COMPOSE_FILE];
  password = '';
  up();
  // Also what was written while neo4j rejected the password.
  await eventually(30_000, assertProjected);
});

test('with neo4j already stopped brain still stops with 0, and it never said what it keeps', { timeout: 5 * MINUTE }, async () => {
  // The content, which is also the name of a node, the text of a leaf, the title of an episode and the reason of a change.
  const contents = (await episodes())
    .flatMap(({ content, metadata }) => [content, metadata?.text, metadata?.title, metadata?.reason])
    .filter((value): value is string => typeof value === 'string' && value !== '');
  for (const value of ['Second Brain', 'contenido-estructura', 'texto-de-la-hoja', 'titulo-origen', 'motivo-del-si']) assert.ok(contents.includes(value), value);
  ok(compose(['stop', 'neo4j'], 2 * MINUTE), 'compose stop');
  ok(compose(['stop'], 2 * MINUTE), 'compose stop');
  assert.equal(ok(docker(['inspect', '--format', '{{.State.ExitCode}}', containerId()]), 'docker inspect').trim(), '0');

  // Every time neo4j went away, one line; every time it came back, another.
  for (const [i, line] of said().entries()) assert.match(line, i % 2 === 0 ? STOPPED : /^projector: writing to neo4j again$/);
  // Without its first line: the name of the daemon is also the name of a node.
  const logs = output().replace(/^Second Brain listening on .*$/gm, '');
  for (const secret of [token, brainToken, extractorToken, PASSWORD, ...contents, 'metadato-mcp']) assert.ok(!logs.includes(secret), secret);
});

// npm run setup as a person who comes from the public repo runs it: from a copy of the public tree, with a HOME made
// here, in a project of its own and on a free port. Its Claude Code is a fake that writes down what it is asked.
test('setup --yes, from a copy of the public tree, leaves the Brain answering, its three tokens valid and Claude Code connected; again, it writes nothing', { timeout: 15 * MINUTE }, async (t) => {
  const root = path.join(import.meta.dirname, '..');
  const project = `sbtest-${randomBytes(4).toString('hex')}`;
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const free = (probe.address() as AddressInfo).port;
  probe.close();
  await once(probe, 'close');

  // The public tree as the next commit would make it: what git sees, picked and named by the closed list.
  const copy = tempDir();
  const seen = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).stdout.split('\0');
  for (const file of seen.filter((file) => file && outAs(file) && fs.existsSync(path.join(root, file)))) {
    fs.mkdirSync(path.dirname(path.join(copy, outAs(file)!)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(copy, outAs(file)!));
  }
  assert.ok(fs.existsSync(path.join(copy, 'LICENSE')) && !fs.existsSync(path.join(copy, 'AGENTS.md')) && !fs.existsSync(path.join(copy, 'docs', 'develop')));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'));
  const home = tempDir();
  const bin = tempDir();
  fakeProgram(bin, 'claude', `if (args[1] === 'get') process.exitCode = 1;`);
  // Only what is named here: docker finds its context in the folder of its configuration, which the HOME made here has not.
  const env = {
    HOME: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG || path.join(os.homedir(), '.docker'),
    COMPOSE_PROJECT_NAME: project,
    SECOND_BRAIN_PORT: String(free),
  };
  const inCopy = (args: string[], timeout = MINUTE) => {
    const { status, stdout, stderr } = spawnSync('docker', args, { cwd: copy, env, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 });
    return { status, stdout: stdout ?? '', stderr: stderr ?? '' };
  };

  // Its project, and nothing else, before setup touches anything.
  const config = JSON.parse(ok(inCopy(['compose', 'config', '--format', 'json']), 'compose config'));
  assert.equal(config.name, project);
  for (const [key, { name }] of Object.entries<{ name: string }>(config.volumes)) assert.equal(name, `${project}_${key}`);
  assert.notEqual(free, 7420);
  t.after(() => {
    // Destructive: the project of this test, checked above, and nothing else.
    if (project.startsWith('sbtest-')) inCopy(['compose', '-p', project, 'down', '-v', '--remove-orphans', '--rmi', 'local'], 3 * MINUTE);
    const label = `label=com.docker.compose.project=${project}`;
    for (const kind of ['container', 'volume', 'network']) assert.equal(ok(docker([kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '-q', '--filter', label]), `docker ${kind} ls`).trim(), '', `a ${kind} of ${project} is still there`);
    assert.equal(ok(docker(['image', 'ls', '-q', `${project}-brain`]), 'docker image ls').trim(), '', 'the image of the test is still there');
  });

  const setup = () => spawnSync(process.execPath, [path.join(copy, 'scripts', 'setup.ts'), '--yes'], { env, encoding: 'utf8', timeout: 12 * MINUTE, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const first = setup();
  assert.equal(first.status, 0, `${first.stdout.slice(-2000)}\n${first.stderr.slice(-2000)}`);
  assert.ok(first.stdout.includes(`Done. The Brain answers on http://127.0.0.1:${free}.`), first.stdout);
  assert.deepEqual((await request(free, { path: '/api/health' })).json, { ok: true });

  // The three tokens: two in their files, and the one of claude-code, only in what Claude Code was asked.
  const agentHome = path.join(home, '.second-brain-agent');
  const tokens: Record<string, string> = Object.fromEntries(['brain', 'extractor'].map((agent) => [agent, fs.readFileSync(path.join(agentHome, `${agent}.token`), 'utf8').trim()]));
  const asked = callsOf(bin).map(({ args }) => args);
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[0], ['mcp', 'get', 'second-brain']);
  assert.deepEqual(asked[1].slice(0, -1), ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'second-brain', `http://127.0.0.1:${free}/mcp`, '--header']);
  tokens['claude-code'] = asked[1].at(-1)!.replace(/^Authorization: Bearer /, '');
  for (const [agent, token] of Object.entries(tokens)) {
    assert.match(token, /^sb_[A-Za-z0-9_-]{43}$/, agent);
    const { status, json } = await request(free, { method: 'POST', path: '/api/episodes', token, body: JSON.stringify({ kind: 'note', content: `de ${agent}` }) });
    assert.equal(status, 201, agent);
    assert.equal(json.agent, agent);
  }
  const listed = () => ok(inCopy(['compose', 'exec', '-T', 'brain', 'node', 'src/cli.ts', 'token', 'list']), 'token list');
  assert.deepEqual(listed().trim().split('\n').map((line) => line.split(/\s+/)[1]), ['brain', 'extractor', 'claude-code']);
  assert.equal(fs.statSync(path.join(copy, '.env')).mode & 0o777, 0o600);
  // --yes leaves the agents alone. The docker of Docker Desktop writes its own log in this HOME: it is not of setup.
  for (const dir of [['Library', 'LaunchAgents'], ['.config', 'systemd']]) assert.equal(fs.existsSync(path.join(home, ...dir)), false, dir.join('/'));

  // Again: it finds the install, says so, and nothing changes.
  const snapshot = () => [fs.readdirSync(agentHome), fs.readFileSync(path.join(copy, '.env'), 'utf8'), ...['brain', 'extractor'].map((agent) => fs.readFileSync(path.join(agentHome, `${agent}.token`), 'utf8')), listed(), callsOf(bin).length];
  const before = snapshot();
  const again = setup();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^There is an install already, so setup writes nothing:$/m);
  assert.deepEqual(snapshot(), before);
});
