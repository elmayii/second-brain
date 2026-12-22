import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Structure } from '../src/projector.ts';
import { occurredAtAccepted, occurredAtRejected, request, startServer } from './helpers.ts';

// The real client of the SDK, over HTTP, with the token in every request (plan, H5).
async function connect(t: TestContext, port: number, token?: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: 'test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }), ...headers } },
  });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  assert.equal(content.length, 1);
  assert.equal(content[0].type, 'text');
  assert.equal(result.structuredContent, undefined);
  const isError = result.isError === true;
  return { isError, text: content[0].text, json: isError ? undefined : JSON.parse(content[0].text) };
}

const ids = (episodes: { id: number }[]) => episodes.map((episode) => episode.id);

// What a client that does not use the SDK sends: one JSON-RPC message per POST.
const rpc = (port: number, token: string, message: object, headers: Record<string, string> = {}) =>
  request(port, {
    method: 'POST',
    path: '/mcp',
    token,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(message),
  });

test('initialize says what the Brain is and when to ask and deposit, every tool says what it does, and the ones that only read say so', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const instructions = client.getInstructions() ?? '';
  for (const tool of ['ask', 'deposit', 'my_deposits']) assert.match(instructions, new RegExp(`\\b${tool}\\b`), tool);
  assert.match(instructions, /<chat>:<date>:<topic>/);
  assert.match(instructions, /whole conversation/);
  const { tools } = await client.listTools();
  for (const tool of tools) assert.ok((tool.description ?? '').length > 40, tool.name);
  assert.deepEqual(tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name).sort(), [
    'ask',
    'get_answer',
    'my_deposits',
    'read_episodes',
    'read_structure',
    'search',
  ]);
  assert.match(tools.find((tool) => tool.name === 'write_event')!.description!, /use deposit/);
});

test('an answer that leaves the next step to the AI says what it is: a deposit taken or refused, a question with no answer yet, and my_deposits', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const note = { content: 'Se decidió cobrar antes de preparar el pedido.', scope: 'tienda', title: 'Cobros', key: 'chat:2026-12-20:cobros' };
  const hints = [
    (await call(client, 'deposit', note)).json,
    (await call(client, 'deposit', note)).json,
    (await call(client, 'ask', { question: '¿Qué decidí sobre los cobros?' })).json,
    (await call(client, 'my_deposits', {})).json,
  ].map(({ hint }) => hint);
  assert.equal(hints.length, 4);
  for (const hint of hints) assert.ok(typeof hint === 'string' && hint.length > 20, hint);
});

test('lists exactly write_event, read_episodes, read_structure, deposit, my_deposits, search, ask and get_answer, with descriptions', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['ask', 'deposit', 'get_answer', 'my_deposits', 'read_episodes', 'read_structure', 'search', 'write_event']);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.equal(
    byName.write_event.description,
    "Record something that happened in the user's Second Brain log: a message, an action you took. Events are permanent: to correct one, write a new one. For a note of what was said or decided in a conversation, use deposit instead.",
  );
  assert.equal(
    byName.read_episodes.description,
    "Read episodes from the user's Second Brain log, newest first. Filter by source, kind or text (q); pass after=<id> to read forward from an id.",
  );
  // The same fields as the API, and nothing else: neither tool takes an agent.
  assert.deepEqual(Object.keys(byName.write_event.inputSchema.properties ?? {}), [
    'source',
    'kind',
    'content',
    'occurredAt',
    'metadata',
    'externalId',
  ]);
  assert.deepEqual(byName.write_event.inputSchema.required, ['kind', 'content']);
  assert.deepEqual(Object.keys(byName.read_episodes.inputSchema.properties ?? {}), ['after', 'source', 'kind', 'q', 'limit']);
  assert.equal(byName.read_episodes.inputSchema.required, undefined);
  assert.equal(
    byName.read_structure.description,
    "Read the structure of the user's Second Brain as it is now: every node with its parent, its fields and the episodes it comes from, every relation with its status, and why a structure event placed nothing. With node, only that node and everything in it, each with its body: the report of a leaf, or the text at the centre of a group. cursor is the last episode it includes.",
  );
  assert.deepEqual(byName.read_structure.inputSchema.properties, { node: { type: 'string', minLength: 1 } });
  assert.equal(byName.read_structure.inputSchema.required, undefined);
  // Published as plain integers, which is what an agent shows its model: turning null away did not change them.
  const published = byName.read_episodes.inputSchema.properties;
  assert.deepEqual(published?.after, { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(published?.limit, { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  assert.deepEqual(client.getServerVersion(), { name: 'second-brain', version: '0.1.0' });
  assert.deepEqual(client.getServerCapabilities(), { tools: { listChanged: true } });
});

test('write_event stores and the episode is readable by the API', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const { isError, json } = await call(client, 'write_event', { kind: 'note', content: 'hola' });
  assert.equal(isError, false);
  assert.deepEqual(Object.keys(json), ['episode', 'created']);
  assert.equal(json.created, true);
  assert.equal(json.episode.agent, 'tester');
  assert.equal(json.episode.source, 'tester');
  assert.equal(json.episode.content, 'hola');
  assert.deepEqual(json.episode, s.log.get(json.episode.id));
  const listed = await request(s.port, { path: '/api/episodes?source=tester', token: s.token });
  assert.deepEqual(listed.json.episodes, [json.episode]);
});

test('write_event keeps an explicit source', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const { json } = await call(client, 'write_event', {
    source: 'jira',
    kind: 'event',
    content: 'x',
    occurredAt: '2026-12-01T10:00:00+02:00',
    metadata: { key: 'SB-1' },
    externalId: 'SB-1',
  });
  assert.equal(json.episode.source, 'jira');
  assert.equal(json.episode.agent, 'tester');
  assert.equal(json.episode.occurredAt, '2026-12-01T08:00:00.000Z');
  assert.deepEqual(json.episode.metadata, { key: 'SB-1' });
  assert.equal(json.episode.externalId, 'SB-1');
});

test('write_event takes occurredAt with seconds and a zone written Z or ±hh:mm', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  for (const [occurredAt, utc] of occurredAtAccepted) {
    const { isError, json } = await call(client, 'write_event', { kind: 'note', content: 'x', occurredAt });
    assert.equal(isError, false, occurredAt);
    assert.equal(json.created, true, occurredAt);
    assert.equal(json.episode.occurredAt, utc, occurredAt);
  }
  for (const occurredAt of occurredAtRejected) {
    const { isError, text } = await call(client, 'write_event', { kind: 'note', content: 'x', occurredAt });
    assert.equal(isError, true, occurredAt);
    assert.match(text, /occurredAt/, occurredAt); // turned away for its occurredAt: a failure inside the tool is an error too
  }
  assert.equal(s.log.list({}).length, occurredAtAccepted.length); // a rejected value stores nothing
});

test('write_event is idempotent on (source, externalId)', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const first = await call(client, 'write_event', { kind: 'note', content: 'v1', externalId: 'journal-1' });
  const second = await call(client, 'write_event', { kind: 'note', content: 'v2', externalId: 'journal-1' });
  assert.equal(first.json.created, true);
  assert.equal(second.isError, false);
  assert.equal(second.json.created, false);
  assert.deepEqual(second.json.episode, first.json.episode);
  assert.equal(s.log.list({}).length, 1);
});

test('each token writes as its own agent', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const tester = await connect(t, s.port, s.token);
  const other = await connect(t, s.port, s.log.createToken('other').token);
  // Interleaved on purpose: the agent of a call is the token of that request, never the last one seen.
  const a = await call(other, 'write_event', { kind: 'note', content: 'a' });
  const b = await call(tester, 'write_event', { kind: 'note', content: 'b' });
  const c = await call(other, 'write_event', { kind: 'note', content: 'c' });
  assert.deepEqual(
    [a, b, c].map((r) => [r.json.episode.agent, r.json.episode.source]),
    [
      ['other', 'other'],
      ['tester', 'tester'],
      ['other', 'other'],
    ],
  );
});

test('read_episodes applies the same filters as the API', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  s.log.append({ source: 'manual', kind: 'note', content: 'Compra pan' }, 'tester');
  s.log.append({ source: 'jira', kind: 'event', content: 'Ticket 100% listo' }, 'tester');
  s.log.append({ source: 'jira', kind: 'note', content: 'reunión con mamá' }, 'other');
  const client = await connect(t, s.port, s.token);
  const read = async (args: Record<string, unknown>) => {
    const { isError, json } = await call(client, 'read_episodes', args);
    assert.equal(isError, false);
    assert.deepEqual(Object.keys(json), ['episodes']);
    return json.episodes;
  };
  assert.deepEqual(ids(await read({})), [3, 2, 1]);
  assert.deepEqual(ids(await read({ after: 1 })), [2, 3]);
  assert.deepEqual(ids(await read({ kind: 'note' })), [3, 1]);
  assert.deepEqual(ids(await read({ source: 'jira', limit: 1 })), [3]);
  assert.deepEqual(ids(await read({ q: '100%' })), [2]);
  assert.deepEqual(ids(await read({ q: 'MAMÁ' })), [3]);
  assert.deepEqual(ids(await read({ after: 0, limit: 2 })), [1, 2]);
  // Every agent reads the whole log: there is no filter by agent.
  assert.deepEqual(await read({ after: 2 }), [s.log.get(3)]);
  const api = await request(s.port, { path: '/api/episodes?after=1&kind=note', token: s.token });
  assert.deepEqual(await read({ after: 1, kind: 'note' }), api.json.episodes);
});

test('read_episodes: a parameter sent as null is an error, after too', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  for (const content of ['a', 'b', 'c']) s.log.append({ kind: 'note', content }, 'tester');
  const client = await connect(t, s.port, s.token);
  for (const field of ['after', 'source', 'kind', 'q', 'limit']) {
    assert.equal((await call(client, 'read_episodes', { [field]: null })).isError, true, field);
  }
  // Left out, the newest come first. To read from the start the cursor is 0, never null.
  assert.deepEqual(ids((await call(client, 'read_episodes', {})).json.episodes), [3, 2, 1]);
  assert.deepEqual(ids((await call(client, 'read_episodes', { after: 0 })).json.episodes), [1, 2, 3]);
});

test('invalid input is a tool error, not a crash', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  for (const args of [
    { kind: 'note', content: '' },
    { content: 'x' },
    { kind: 'note', content: 'x', occurredAt: '2026-12-01T10:00:00' },
    { kind: 'note', content: 'x', extra: 1 }, // strict, as the API
    { kind: 'note', content: 'x', agent: 'root' }, // the author is the token, never an argument
    { kind: 'note', content: 'é'.repeat(524_289) },
  ]) {
    const result = await call(client, 'write_event', args);
    assert.equal(result.isError, true, JSON.stringify(args).slice(0, 80));
    assert.notEqual(result.text, '');
  }
  assert.match((await call(client, 'write_event', { content: 'x' })).text, /kind/);
  for (const args of [{ limit: 0 }, { after: -1 }, { foo: 1 }, { agent: 'tester' }]) {
    assert.equal((await call(client, 'read_episodes', args)).isError, true, JSON.stringify(args));
  }
  assert.equal((await call(client, 'nope', {})).isError, true);
  assert.equal(s.log.list({}).length, 0);
  // The same client keeps working after every error.
  assert.equal((await call(client, 'write_event', { kind: 'note', content: 'x' })).json.created, true);
});

test('a failure inside a tool is a tool error, and the server keeps working', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const list = t.mock.method(s.log, 'list', () => {
    throw new Error('boom');
  });
  const failed = await call(client, 'read_episodes', {});
  assert.equal(failed.isError, true);
  assert.equal(failed.text, 'boom');
  list.mock.restore();
  assert.equal((await call(client, 'read_episodes', {})).isError, false);
});

test('no token, an unknown one or a revoked one: the client cannot connect', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const revoked = s.log.createToken('victus');
  s.log.revokeToken(revoked.id);
  for (const token of [undefined, 'sb_unknownunknownunknownunknownunknownunknown12', revoked.token]) {
    await assert.rejects(connect(t, s.port, token), { code: 401 });
  }
  assert.ok(await connect(t, s.port, s.token));
});

test('a token revoked while the client is connected stops working at once', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const { id, token } = s.log.createToken('victus');
  const client = await connect(t, s.port, token);
  assert.equal((await call(client, 'write_event', { kind: 'note', content: 'antes' })).json.episode.agent, 'victus');
  s.log.revokeToken(id);
  // There is no session to trust: every request is authenticated again (Review Focus 3).
  await assert.rejects(call(client, 'write_event', { kind: 'note', content: 'después' }), { code: 401 });
  await assert.rejects(client.listTools(), { code: 401 });
  assert.equal(s.log.list({}).length, 1);
});

test('foreign Origin on /mcp is 403', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
  };
  const foreign: Record<string, string>[] = [{ origin: 'http://evil.com' }, { origin: 'null' }, { host: 'evil.com' }];
  for (const headers of foreign) {
    const res = await rpc(s.port, s.token, initialize, headers);
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.deepEqual(res.json, { error: 'forbidden' });
  }
  await assert.rejects(connect(t, s.port, s.token, { Origin: 'http://evil.com' }), { code: 403 });
  assert.equal((await rpc(s.port, s.token, initialize, { origin: `http://127.0.0.1:${s.port}` })).status, 200);
});

test('stateless: every POST stands alone, and the answer is plain JSON', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  // No initialize first, no session id: a tool call is one request and one JSON response.
  const res = await rpc(s.port, s.token, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'write_event', arguments: { kind: 'note', content: 'sin sesión' } },
  });
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type']), /^application\/json/);
  assert.equal(res.headers['mcp-session-id'], undefined);
  assert.equal(res.json.jsonrpc, '2.0');
  assert.equal(res.json.id, 7);
  const { episode, created } = JSON.parse(res.json.result.content[0].text);
  assert.equal(created, true);
  assert.equal(episode.agent, 'tester');
  const listed = await rpc(s.port, s.token, { jsonrpc: '2.0', id: 8, method: 'tools/list' });
  assert.deepEqual(listed.json.result.tools.map((tool: { name: string }) => tool.name).sort(), ['ask', 'deposit', 'get_answer', 'my_deposits', 'read_episodes', 'read_structure', 'search', 'write_event']);
});

test('what the transport of the SDK answers to a client without the SDK', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const post = (headers: Record<string, string>) =>
    request(s.port, { method: 'POST', path: '/mcp', token: s.token, headers, body: JSON.stringify(list) });
  const notified = await rpc(s.port, s.token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notified.status, 202);
  assert.equal(notified.text, '');
  // These bodies are JSON-RPC errors, not the { error } of the API.
  const incomplete: Record<string, string>[] = [
    { 'content-type': 'application/json' },
    { 'content-type': 'application/json', accept: 'application/json' },
  ];
  for (const headers of incomplete) {
    const res = await post(headers);
    assert.equal(res.status, 406, JSON.stringify(headers));
    assert.equal(res.json.jsonrpc, '2.0');
    assert.equal(typeof res.json.error.message, 'string');
  }
  assert.equal((await post({ accept: 'application/json, text/event-stream' })).status, 415);
  const version = await rpc(s.port, s.token, list, { 'mcp-protocol-version': '1999-01-01' });
  assert.equal(version.status, 400);
  assert.match(version.json.error.message, /2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07/);
  assert.equal((await rpc(s.port, s.token, list)).status, 200);
});

test('GET and DELETE on /mcp are 405: there is no stream and no session', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  for (const method of ['GET', 'DELETE', 'PUT', 'PATCH']) {
    const res = await request(s.port, { method, path: '/mcp', token: s.token, headers: { accept: 'text/event-stream' } });
    assert.equal(res.status, 405, method);
    assert.deepEqual(res.json, { error: 'method not allowed' });
    assert.equal(res.headers.allow, 'POST');
    assert.equal((await request(s.port, { method, path: '/mcp' })).status, 401, method);
  }
});

test('the body rules of the API apply to /mcp', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const broken = await request(s.port, { method: 'POST', path: '/mcp', token: s.token, body: '{"jsonrpc": ' });
  assert.equal(broken.status, 400);
  assert.deepEqual(broken.json, { error: 'invalid JSON' });
  const huge = await request(s.port, { method: 'POST', path: '/mcp', token: s.token, body: Buffer.alloc(2 * 1024 * 1024 + 1, 'a') });
  assert.equal(huge.status, 413);
  assert.deepEqual(huge.json, { error: 'payload too large' });
  const notRpc = await rpc(s.port, s.token, { hola: 1 });
  assert.equal(notRpc.status, 400);
  const client = await connect(t, s.port, s.token);
  assert.equal((await call(client, 'read_episodes', {})).isError, false);
});

test('read_structure takes nothing but a node, and without neo4j it is unavailable while the rest answers the same', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  for (const args of [{ x: 1 }, { after: 0 }, { cursor: null }, { node: 'me', x: 1 }]) {
    const result = await call(client, 'read_structure', args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.text, /Unrecognized key/);
  }
  for (const node of [null, '', 7]) assert.equal((await call(client, 'read_structure', { node })).isError, true, String(node));
  const unavailable = await call(client, 'read_structure', {});
  assert.deepEqual([unavailable.isError, unavailable.text], [true, 'structure unavailable']);
  const written = await call(client, 'write_event', { kind: 'note', content: 'sin grafo' });
  assert.deepEqual([written.isError, written.json.created], [false, true]);
  assert.deepEqual((await call(client, 'read_episodes', {})).json, { episodes: [written.json.episode] });
});

test('both surfaces hand the structure reader the node they are asked for, and none when there is none', async (t) => {
  const asked: (string | undefined)[] = [];
  const s = await startServer({ structure: async (node) => (asked.push(node), { cursor: 0, nodes: [], relations: [], unplaced: [] }) });
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  assert.equal((await request(s.port, { path: '/api/structure', token: s.token })).status, 200);
  assert.equal((await request(s.port, { path: '/api/structure?node=a%2Fb', token: s.token })).status, 200);
  assert.equal((await call(client, 'read_structure', {})).isError, false);
  // Any text: a node that cannot be there is one that is not there.
  assert.equal((await call(client, 'read_structure', { node: 'No Está' })).isError, false);
  assert.deepEqual(asked, [undefined, 'a/b', undefined, 'No Está']);
});

test('both surfaces give what the structure reader gives, and say nothing of why it failed', async (t) => {
  let read = async (): Promise<Structure> => ({
    cursor: 2,
    nodes: [{ id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [] }],
    relations: [],
    unplaced: [{ episode: 2, kind: 'structure.node', code: 'unknown-parent' }],
  });
  const s = await startServer({ structure: () => read() });
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const http = await request(s.port, { path: '/api/structure', token: s.token });
  assert.equal(http.status, 200);
  assert.equal(http.text, JSON.stringify(await read()));
  assert.equal((await call(client, 'read_structure', {})).text, http.text);
  // What the reader would say can quote the graph: neither surface passes it on, and the daemon does not log it.
  const logged = t.mock.method(console, 'error', () => {});
  read = () => Promise.reject(new Error('Neo.ClientError secreto'));
  const failed = await request(s.port, { path: '/api/structure', token: s.token });
  assert.deepEqual([failed.status, failed.text], [503, '{"error":"structure unavailable"}']);
  assert.deepEqual(await call(client, 'read_structure', {}), { isError: true, text: 'structure unavailable', json: undefined });
  assert.equal(logged.mock.callCount(), 0);
});
