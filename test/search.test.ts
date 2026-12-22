import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { escapeLucene } from '../src/projector.ts';
import type { SearchHit } from '../src/projector.ts';
import { request, startServer } from './helpers.ts';

const HIT: SearchHit = { id: 'leaf-1', type: 'leaf', name: 'Precios', path: ['Tú', 'Mostrador'], score: 1.5 };

async function connect(t: TestContext, port: number, token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

test('what a client writes is never query syntax: signs are escaped, and AND, OR and NOT become words', () => {
  assert.equal(escapeLucene('"(*:~'), '\\"\\(\\*\\:\\~');
  assert.equal(escapeLucene('precios AND Madrid'), 'precios and Madrid');
  assert.equal(escapeLucene('NOT this OR that'), 'not this or that');
  // Inside a word they are letters, as in ANDROID.
  assert.equal(escapeLucene('ANDROID NOTE'), 'ANDROID NOTE');
  assert.equal(escapeLucene('a && b || !c'), 'a \\&\\& b \\|\\| \\!c');
  assert.equal(escapeLucene('+-{}[]^?/\\'), '\\+\\-\\{\\}\\[\\]\\^\\?\\/\\\\');
});

test('GET /api/search passes q and limit to the search it was given, and limit defaults to 10', async (t) => {
  const asked: [string, number][] = [];
  const s = await startServer({ search: async (q, limit) => (asked.push([q, limit]), [HIT]) });
  t.after(s.stop);
  const res = await request(s.port, { path: '/api/search?q=precios%20Madrid&limit=3', token: s.token });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { nodes: [HIT] });
  await request(s.port, { path: '/api/search?q=precios', token: s.token });
  assert.deepEqual(asked, [
    ['precios Madrid', 3],
    ['precios', 10],
  ]);
});

test('GET /api/search: q is required, limit goes from 1 to 50, nothing else is taken, and only GET', async (t) => {
  const s = await startServer({ search: async () => [] });
  t.after(s.stop);
  for (const query of ['', '?q=', '?limit=5', '?q=x&limit=0', '?q=x&limit=51', '?q=x&limit=2.5', '?q=x&limit=', '?q=x&node=me']) {
    assert.equal((await request(s.port, { path: `/api/search${query}`, token: s.token })).status, 400, query);
  }
  assert.equal((await request(s.port, { path: '/api/search?q=x&limit=50', token: s.token })).status, 200);
  assert.equal((await request(s.port, { path: '/api/search?q=x' })).status, 401);
  const post = await request(s.port, { method: 'POST', path: '/api/search?q=x', token: s.token, body: '{}' });
  assert.deepEqual([post.status, post.headers.allow], [405, 'GET']);
});

test('without a search, as without neo4j, both surfaces say structure unavailable', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const res = await request(s.port, { path: '/api/search?q=x', token: s.token });
  assert.deepEqual([res.status, res.text], [503, '{"error":"structure unavailable"}']);
  const failing = await startServer({ search: async () => Promise.reject(new Error('neo4j is gone')) });
  t.after(failing.stop);
  assert.equal((await request(failing.port, { path: '/api/search?q=x', token: failing.token })).status, 503);

  const client = await connect(t, s.port, s.token);
  const result = await client.callTool({ name: 'search', arguments: { q: 'x' } });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text: 'structure unavailable' }]);
});

test('search over MCP is read-only, takes q and limit, and gives what the route gives', async (t) => {
  const asked: [string, number][] = [];
  const s = await startServer({ search: async (q, limit) => (asked.push([q, limit]), [HIT]) });
  t.after(s.stop);
  const client = await connect(t, s.port, s.token);
  const { tools } = await client.listTools();
  const search = tools.find((tool) => tool.name === 'search')!;
  assert.equal(search.annotations?.readOnlyHint, true);
  assert.deepEqual(Object.keys(search.inputSchema.properties ?? {}), ['q', 'limit']);
  assert.deepEqual(search.inputSchema.required, ['q']);

  const result = await client.callTool({ name: 'search', arguments: { q: 'precios', limit: 2 } });
  const [content] = result.content as { text: string }[];
  assert.deepEqual(JSON.parse(content.text), { nodes: [HIT] });
  await client.callTool({ name: 'search', arguments: { q: 'otra' } });
  assert.deepEqual(asked, [
    ['precios', 2],
    ['otra', 10],
  ]);
  for (const args of [{}, { q: '' }, { q: 'x', limit: 51 }, { q: 'x', limit: 0 }, { q: 'x', node: 'me' }]) {
    assert.equal((await client.callTool({ name: 'search', arguments: args })).isError, true, JSON.stringify(args));
  }
});
