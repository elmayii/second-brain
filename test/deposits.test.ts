import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { deposit, myDeposits, shingles } from '../src/deposits.ts';
import { openLog } from '../src/log.ts';
import { request, startServer, tempDir } from './helpers.ts';

// Twenty words, and the same note with one sentence of five words changed: most of its pieces are already known.
const NOTE =
  'Mostrador cobra treinta y nueve euros al mes por tienda. El piloto empieza en enero con tres tiendas de Madrid y una de Valencia.';
const ONE_CHANGED =
  'Mostrador cobra treinta y nueve euros al mes por tienda. El piloto empieza en enero con tres tiendas de Madrid y dos de Sevilla.';
const PLUS_NEW =
  `${NOTE} Hetzner aloja el servidor de pruebas desde diciembre, con copias cada noche en otro centro de datos y un aviso por correo si falla alguna.`;

const note = (content: string, key: string, more: Record<string, unknown> = {}) => ({ content, scope: 'mostrador', title: 'Precios', key, ...more });

// Two agents of one Brain: each one its own token.
async function twoSources(t: TestContext) {
  const s = await startServer();
  t.after(s.stop);
  const claude = s.log.createToken('claude-ai').token;
  const chatgpt = s.log.createToken('chatgpt').token;
  return { ...s, claude, chatgpt };
}

const post = (port: number, token: string, body: unknown) =>
  request(port, { method: 'POST', path: '/api/deposits', token, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function connect(t: TestContext, port: number, token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as { type: string; text: string }[];
  return { isError: result.isError === true, json: result.isError ? undefined : JSON.parse(content.text), text: content.text };
}

test('the pieces of a text: five words in a row, overlapping, after case, accents and signs are gone', () => {
  assert.deepEqual([...shingles('Mostrador cobra 39 €, al MES por tienda.')], [
    'mostrador cobra 39 al mes',
    'cobra 39 al mes por',
    '39 al mes por tienda',
  ]);
  assert.deepEqual([...shingles('Canción  número  ÚNO')], ['cancion numero uno']);
  assert.deepEqual([...shingles('¡¡!!')], []);
});

test('POST /api/deposits writes a deposit of the agent of the token, and its key again is same-key', async (t) => {
  const s = await twoSources(t);
  const first = await post(s.port, s.claude, note(NOTE, 'chat-1:2026-12-19:precios', { coveredUntil: '2026-12-19T20:00:00+01:00' }));
  assert.equal(first.status, 201);
  assert.equal(first.json.deposited, true);
  assert.equal(typeof first.json.hint, 'string');
  const { episode } = first.json;
  assert.equal(episode.agent, 'claude-ai');
  assert.equal(episode.source, 'claude-ai');
  assert.equal(episode.kind, 'deposit');
  assert.equal(episode.externalId, 'chat-1:2026-12-19:precios');
  assert.equal(episode.occurredAt, '2026-12-19T19:00:00.000Z');
  assert.deepEqual(episode.metadata, { scope: 'mostrador', title: 'Precios', coveredUntil: '2026-12-19T20:00:00+01:00' });

  const again = await post(s.port, s.claude, note('Otro texto distinto del todo', 'chat-1:2026-12-19:precios'));
  assert.equal(again.status, 200);
  assert.deepEqual([again.json.deposited, again.json.reason, again.json.known], [false, 'same-key', [episode.id]]);
  assert.ok(again.json.hint.length > 0);
});

test('a deposit cannot choose its source, and takes no field but its own', async (t) => {
  const s = await twoSources(t);
  const spoofed = await post(s.port, s.chatgpt, { ...note(NOTE, 'k'), source: 'claude-ai' });
  assert.equal(spoofed.status, 400);
  for (const missing of ['content', 'scope', 'title', 'key']) {
    const body: Record<string, unknown> = note(NOTE, 'k');
    delete body[missing];
    assert.equal((await post(s.port, s.chatgpt, body)).status, 400, missing);
  }
  assert.equal((await post(s.port, s.chatgpt, note(NOTE, 'k', { coveredUntil: '2026-12-19' }))).status, 400);
});

test('the same text from another source and with another key is same-text, through case, accents and a comma', async (t) => {
  const s = await twoSources(t);
  const first = await post(s.port, s.claude, note(NOTE, 'a'));
  const twin = await post(s.port, s.chatgpt, note(NOTE.replace('Madrid', 'Madríd,').toUpperCase(), 'b'));
  assert.equal(twin.status, 200);
  assert.deepEqual([twin.json.deposited, twin.json.reason, twin.json.known], [false, 'same-text', [first.json.episode.id]]);
});

// Twenty sentences, all different, and the same twenty with the tenth one changed.
const sentences = (from: number) =>
  Array.from({ length: 20 }, (_, i) => `En la semana ${from + i} el piloto de la tienda ${from + i} vendió ${(from + i) * 7} cajas de café.`);
const TWENTY = sentences(1).join(' ');
const TENTH_CHANGED = sentences(1)
  .map((sentence, i) => (i === 9 ? 'En la semana 10 el piloto de la tienda 10 cerró por obras en el local.' : sentence))
  .join(' ');

test('one sentence changed of twenty is mostly-known, with its share and the notes that hold it; a new paragraph as long goes in', async (t) => {
  const s = await twoSources(t);
  const first = await post(s.port, s.claude, note(TWENTY, 'a'));
  const longer = await post(s.port, s.chatgpt, note(`${TWENTY} ${sentences(101).join(' ')}`, 'b'));
  assert.deepEqual([longer.status, longer.json.deposited], [201, true]);

  const changed = await post(s.port, s.chatgpt, note(TENTH_CHANGED, 'c'));
  assert.equal(changed.status, 200);
  assert.deepEqual([changed.json.deposited, changed.json.reason], [false, 'mostly-known']);
  assert.ok(changed.json.share >= 0.9 && changed.json.share < 1, String(changed.json.share));
  // Both hold every known piece: the newest first.
  assert.deepEqual(changed.json.known, [longer.json.episode.id, first.json.episode.id]);
});

test('a short note with two words of twenty-four changed goes in: 17 of its 20 pieces known is 85 %', async (t) => {
  const s = await twoSources(t);
  await post(s.port, s.claude, note(NOTE, 'a'));
  const changed = await post(s.port, s.chatgpt, note(ONE_CHANGED, 'b'));
  assert.deepEqual([changed.status, changed.json.deposited], [201, true]);
});

test('a deposit of more than 30 days ago does not count', () => {
  const log = openLog(tempDir());
  const day = 24 * 60 * 60 * 1000;
  assert.equal(deposit(log, note(NOTE, 'a'), 'claude-ai').deposited, true);
  assert.equal(deposit(log, note(NOTE, 'b'), 'chatgpt', new Date(Date.now() + 29 * day)).deposited, false);
  assert.equal(deposit(log, note(NOTE, 'c'), 'chatgpt', new Date(Date.now() + 31 * day)).deposited, true);
  log.close();
});

test('my_deposits groups the deposits of the token by scope, and never sees those of another agent', async (t) => {
  const s = await twoSources(t);
  await post(s.port, s.claude, note(NOTE, 'a', { coveredUntil: '2026-12-18T23:00:00Z' }));
  await post(s.port, s.claude, note('Huerto Vivo arranca con dos clientes de prueba en febrero', 'b', { scope: 'huerto-vivo', title: 'Arranque' }));
  await post(s.port, s.claude, note(PLUS_NEW, 'c', { coveredUntil: '2026-12-19T23:00:00Z' }));
  // Another agent writes a deposit by hand, and says it comes from claude-ai: it is still not one of claude-ai.
  const forged = await request(s.port, {
    method: 'POST',
    path: '/api/episodes',
    token: s.chatgpt,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'deposit', source: 'claude-ai', content: 'forged', metadata: { scope: 'mostrador', title: 'x' }, externalId: 'z' }),
  });
  assert.equal(forged.status, 201);

  const mine = await request(s.port, { path: '/api/deposits/mine', token: s.claude });
  assert.equal(mine.status, 200);
  assert.ok(mine.json.hint.length > 0);
  const byScope = Object.fromEntries(mine.json.scopes.map((scope: { scope: string }) => [scope.scope, scope]));
  assert.deepEqual(Object.keys(byScope).sort(), ['huerto-vivo', 'mostrador']);
  assert.equal(byScope.mostrador.count, 2);
  assert.equal(byScope.mostrador.coveredUntil, '2026-12-19T23:00:00Z');
  assert.deepEqual(byScope.mostrador.latest.map((d: { key: string }) => d.key), ['c', 'a']);
  assert.equal(byScope['huerto-vivo'].coveredUntil, null);

  // Nobody asks for the deposits of another: the route takes no parameter, as the tool takes no argument.
  assert.equal((await request(s.port, { path: '/api/deposits/mine?agent=claude-ai', token: s.chatgpt })).status, 400);
  const theirs = await request(s.port, { path: '/api/deposits/mine', token: s.chatgpt });
  assert.deepEqual(theirs.json.scopes.map((scope: { count: number }) => scope.count), [1]);
  assert.deepEqual(theirs.json.scopes[0].latest.map((d: { key: string }) => d.key), ['z']);
});

test('my_deposits keeps the last five of a scope, newest first', () => {
  const log = openLog(tempDir());
  for (let i = 1; i <= 7; i++) deposit(log, note(`Nota número ${i} sobre un tema distinto cada vez ${'x'.repeat(i)}`, `k${i}`), 'claude-ai');
  const [mostrador] = myDeposits(log, 'claude-ai').scopes;
  assert.equal(mostrador.count, 7);
  assert.deepEqual(mostrador.latest.map((d) => d.key), ['k7', 'k6', 'k5', 'k4', 'k3']);
  log.close();
});

test('without a token, deposits and my_deposits are 401; the routes take only their methods', async (t) => {
  const s = await twoSources(t);
  assert.equal((await request(s.port, { method: 'POST', path: '/api/deposits', body: '{}' })).status, 401);
  assert.equal((await request(s.port, { path: '/api/deposits/mine' })).status, 401);
  const get = await request(s.port, { path: '/api/deposits', token: s.claude });
  assert.deepEqual([get.status, get.headers.allow], [405, 'POST']);
  const postMine = await request(s.port, { method: 'POST', path: '/api/deposits/mine', token: s.claude, body: '{}' });
  assert.deepEqual([postMine.status, postMine.headers.allow], [405, 'GET']);
});

test('deposit and my_deposits over MCP give what the API gives, and my_deposits is read-only', async (t) => {
  const s = await twoSources(t);
  const claude = await connect(t, s.port, s.claude);
  const { tools } = await claude.listTools();
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(Object.keys(byName.deposit.inputSchema.properties ?? {}), ['content', 'scope', 'title', 'key', 'coveredFrom', 'coveredUntil']);
  assert.deepEqual(byName.deposit.inputSchema.required, ['content', 'scope', 'title', 'key']);
  assert.equal(byName.my_deposits.annotations?.readOnlyHint, true);
  assert.notEqual(byName.deposit.annotations?.readOnlyHint, true);

  const first = await call(claude, 'deposit', note(NOTE, 'a'));
  assert.equal(first.isError, false);
  assert.equal(first.json.deposited, true);
  assert.equal(first.json.episode.agent, 'claude-ai');
  const twin = await call(await connect(t, s.port, s.chatgpt), 'deposit', note(NOTE, 'b'));
  assert.deepEqual([twin.isError, twin.json.deposited, twin.json.reason], [false, false, 'same-text']);
  const again = await call(claude, 'deposit', note('Otro texto', 'a'));
  assert.deepEqual([again.json.reason, again.json.known], ['same-key', [first.json.episode.id]]);
  const bad = await call(claude, 'deposit', { content: NOTE });
  assert.equal(bad.isError, true);

  const mine = await call(claude, 'my_deposits', {});
  assert.deepEqual(mine.json.scopes.map((scope: { count: number }) => scope.count), [1]);
  const chatgpt = await connect(t, s.port, s.chatgpt);
  assert.equal((await call(chatgpt, 'my_deposits', { agent: 'claude-ai' })).isError, true);
  const theirs = await call(chatgpt, 'my_deposits', {});
  assert.deepEqual(theirs.json.scopes, []);
});
