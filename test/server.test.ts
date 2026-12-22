import assert from 'node:assert/strict';
import { test } from 'node:test';
import { occurredAtAccepted, occurredAtRejected, request, startServer } from './helpers.ts';

const MIB = 1024 * 1024;
const note = (extra: object = {}) => JSON.stringify({ kind: 'note', content: 'hola', ...extra });

test('POST creates (201) and repeats return the existing one (200)', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const post = () => request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: note({ externalId: 'x' }) });
  const first = await post();
  assert.equal(first.status, 201);
  assert.equal(first.json.id, 1);
  assert.equal(first.json.content, 'hola');
  const second = await post();
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, first.json);
  assert.equal(s.log.list({}).length, 1);
});

test('POST records the agent of the token and defaults source to it', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const plain = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: note() });
  assert.equal(plain.json.agent, 'tester');
  assert.equal(plain.json.source, 'tester');
  const jira = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: note({ source: 'jira' }) });
  assert.equal(jira.json.agent, 'tester');
  assert.equal(jira.json.source, 'jira');
  assert.deepEqual(Object.keys(jira.json), [
    'id',
    'recordedAt',
    'occurredAt',
    'agent',
    'source',
    'kind',
    'content',
    'metadata',
    'externalId',
  ]);
});

test('POST cannot set the author', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const res = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: note({ agent: 'root' }) });
  assert.equal(res.status, 400);
  assert.equal(s.log.list({}).length, 0);
});

test('POST with invalid input is 400 with an error message', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const res = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: JSON.stringify({ content: 'x' }) });
  assert.equal(res.status, 400);
  assert.equal(typeof res.json.error, 'string');
  assert.match(res.json.error, /kind/);
  assert.deepEqual(Object.keys(res.json), ['error']);
});

test('POST with broken JSON is 400', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  for (const body of ['{"kind": "note", ', '', 'hola']) {
    const res = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body });
    assert.equal(res.status, 400, body);
    assert.deepEqual(res.json, { error: 'invalid JSON' });
  }
  assert.equal((await request(s.port, { path: '/api/health' })).status, 200);
  assert.equal(s.log.list({}).length, 0);
});

test('POST over 2 MiB is 413 and the server keeps working', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const res = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: Buffer.alloc(2 * MIB + 1, 'a') });
  assert.equal(res.status, 413);
  assert.deepEqual(res.json, { error: 'payload too large' });
  assert.equal((await request(s.port, { path: '/api/health' })).status, 200);
  assert.equal(s.log.list({}).length, 0);
  // Exactly 2 MiB still gets in: the cap leaves room for metadata above the MiB of content.
  const head = '{"kind":"note","content":"x","metadata":{"pad":"';
  const tail = '"}}';
  const body = head + 'a'.repeat(2 * MIB - head.length - tail.length) + tail;
  assert.equal(Buffer.byteLength(body), 2 * MIB);
  assert.equal((await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body })).status, 201);
});

test('a rejected request gets its answer even when its body is large', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  // The helper sends Connection: close. An answer sent before the request was read to the end would close the
  // connection on a client that is still sending, and it would see a reset instead of the 401 or the 403.
  const body = Buffer.alloc(16 * MIB, 'a');
  for (let i = 0; i < 3; i++) {
    const unauthorized = await request(s.port, { method: 'POST', path: '/api/episodes', body });
    assert.equal(unauthorized.status, 401);
    const forbidden = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, headers: { host: 'evil.com' }, body });
    assert.equal(forbidden.status, 403);
  }
  assert.equal(s.log.list({}).length, 0);
});

test('content over 1 MiB is 400, not 413', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const res = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: note({ content: 'a'.repeat(MIB + 1) }) });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /1 MiB/);
});

test('POST takes occurredAt with seconds and a zone written Z or ±hh:mm', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const post = (occurredAt: string) =>
    request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: note({ occurredAt }) });
  for (const [occurredAt, utc] of occurredAtAccepted) {
    const res = await post(occurredAt);
    assert.equal(res.status, 201, occurredAt);
    assert.equal(res.json.occurredAt, utc, occurredAt);
  }
  for (const occurredAt of occurredAtRejected) {
    assert.equal((await post(occurredAt)).status, 400, occurredAt);
  }
  assert.equal(s.log.list({}).length, occurredAtAccepted.length); // a rejected value stores nothing
});

test('GET list passes query params to the log', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  s.log.append({ source: 'manual', kind: 'note', content: 'Compra pan' }, 'tester');
  s.log.append({ source: 'jira', kind: 'event', content: 'Ticket 100% listo' }, 'tester');
  s.log.append({ source: 'jira', kind: 'note', content: 'reunión con mamá' }, 'tester');
  const ids = async (query: string) => {
    const res = await request(s.port, { path: `/api/episodes${query}`, token: s.token });
    assert.equal(res.status, 200, query);
    assert.deepEqual(Object.keys(res.json), ['episodes']);
    return res.json.episodes.map((episode: { id: number }) => episode.id);
  };
  assert.deepEqual(await ids(''), [3, 2, 1]);
  assert.deepEqual(await ids('?source=jira&limit=1'), [3]);
  assert.deepEqual(await ids('?after=1'), [2, 3]);
  assert.deepEqual(await ids('?after='), [1, 2, 3]); // an empty after counts as 0: ascending
  assert.deepEqual(await ids('?limit=1000'), [3, 2, 1]); // over the cap is not an error
  assert.deepEqual(await ids('?kind=note'), [3, 1]);
  assert.deepEqual(await ids('?q=100%25'), [2]);
  assert.deepEqual(await ids(`?q=${encodeURIComponent('MAMÁ')}`), [3]);
  for (const query of ['?limit=0', '?after=x', '?foo=1']) {
    const res = await request(s.port, { path: `/api/episodes${query}`, token: s.token });
    assert.equal(res.status, 400, query);
    assert.equal(typeof res.json.error, 'string');
  }
  const listed = await request(s.port, { path: '/api/episodes?after=2', token: s.token });
  assert.deepEqual(listed.json.episodes, [s.log.get(3)]);
});

test('GET list: null in the URL is a text, never a missing value', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  s.log.append({ source: 'null', kind: 'null', content: 'null' }, 'tester');
  s.log.append({ kind: 'note', content: 'y' }, 'tester');
  // The text null is not a number: a 400, never a cursor at 0.
  for (const query of ['?after=null', '?limit=null']) {
    const res = await request(s.port, { path: `/api/episodes${query}`, token: s.token });
    assert.equal(res.status, 400, query);
    assert.equal(typeof res.json.error, 'string');
  }
  // In a text filter it is a text like any other.
  for (const filter of ['source', 'kind', 'q']) {
    const res = await request(s.port, { path: `/api/episodes?${filter}=null`, token: s.token });
    assert.equal(res.status, 200, filter);
    assert.deepEqual(res.json.episodes, [s.log.get(1)], filter);
  }
});

test('GET /api/episodes/:id is the episode or 404', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  s.log.append({ kind: 'note', content: 'hola', metadata: { a: 1 } }, 'tester');
  const found = await request(s.port, { path: '/api/episodes/1', token: s.token });
  assert.equal(found.status, 200);
  assert.deepEqual(found.json, s.log.get(1));
  for (const path of ['/api/episodes/99', '/api/episodes/abc', '/api/episodes/1/x', '/api/episodes/']) {
    const res = await request(s.port, { path, token: s.token });
    assert.equal(res.status, 404, path);
    assert.deepEqual(res.json, { error: 'not found' });
  }
});

test('GET /api/health needs no token and returns no data', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  s.log.append({ kind: 'note', content: 'hola' }, 'tester');
  const res = await request(s.port, { path: '/api/health' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.equal(res.text, '{"ok":true}');
});

test('every other route needs a token', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  s.log.append({ kind: 'note', content: 'hola' }, 'tester');
  for (const [method, path] of [
    ['POST', '/api/episodes'],
    ['GET', '/api/episodes'],
    ['GET', '/api/episodes/1'],
    ['POST', '/mcp'],
    ['GET', '/nope'],
    ['POST', '/api/health'],
  ] as const) {
    const res = await request(s.port, { method, path, body: method === 'POST' ? note() : undefined });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(res.headers['www-authenticate'], 'Bearer');
    assert.deepEqual(res.json, { error: 'unauthorized' });
  }
  assert.equal(s.log.list({}).length, 1);
});

test('bad credentials are 401', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  for (const authorization of [
    'Bearer sb_unknownunknownunknownunknownunknownunknown12',
    'Bearer',
    'Bearer ',
    'Basic x',
    s.token, // no scheme
    `Bearer ${s.token} extra`,
    `Token ${s.token}`,
  ]) {
    const res = await request(s.port, { path: '/api/episodes', headers: { authorization } });
    assert.equal(res.status, 401, authorization);
    assert.deepEqual(res.json, { error: 'unauthorized' }); // nothing of what was sent comes back
    assert.equal(res.headers['www-authenticate'], 'Bearer');
  }
});

test('the Bearer scheme is case-insensitive', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  for (const scheme of ['bearer', 'BEARER', 'Bearer ']) {
    const res = await request(s.port, { path: '/api/episodes', headers: { authorization: `${scheme} ${s.token}` } });
    assert.equal(res.status, 200, scheme);
  }
});

test('a revoked token stops working at once', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const { id, token } = s.log.createToken('victus');
  assert.equal((await request(s.port, { path: '/api/episodes', token })).status, 200);
  s.log.revokeToken(id);
  assert.equal((await request(s.port, { path: '/api/episodes', token })).status, 401); // Review Focus 3
  assert.equal((await request(s.port, { method: 'POST', path: '/api/episodes', token, body: note() })).status, 401);
  assert.equal((await request(s.port, { path: '/api/episodes', token: s.token })).status, 200);
  assert.equal(s.log.list({}).length, 0);
});

test('no PUT, PATCH or DELETE', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  s.log.append({ kind: 'note', content: 'hola' }, 'tester');
  const before = s.log.get(1);
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    for (const path of ['/api/episodes', '/api/episodes/1']) {
      const res = await request(s.port, { method, path, token: s.token, body: note({ content: 'cambiado' }) });
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.deepEqual(res.json, { error: 'method not allowed' });
    }
  }
  assert.equal((await request(s.port, { method: 'POST', path: '/api/episodes/1', token: s.token, body: note() })).status, 405);
  assert.deepEqual(s.log.list({}), [before]);
});

test('unknown route is 404', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  for (const [method, path] of [
    ['GET', '/'],
    ['GET', '/nope'],
    ['GET', '/api'],
    ['GET', '/api/episodes/abc'],
    ['POST', '/api/health'],
    ['GET', '//'],
  ] as const) {
    const res = await request(s.port, { method, path, token: s.token });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.deepEqual(res.json, { error: 'not found' });
  }
});

test('foreign Host is 403, before authentication', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  for (const host of ['evil.com', `evil.com:${s.port}`, '127.0.0.1:1', '127.0.0.1', `127.0.0.1:${s.port}.evil.com`]) {
    for (const token of [s.token, undefined]) {
      const res = await request(s.port, { path: '/api/episodes', token, headers: { host } });
      assert.equal(res.status, 403, host);
      assert.deepEqual(res.json, { error: 'forbidden' });
    }
    // The route without a token is guarded too.
    assert.equal((await request(s.port, { path: '/api/health', headers: { host } })).status, 403, host);
  }
  const local = await request(s.port, { path: '/api/episodes', token: s.token, headers: { host: `localhost:${s.port}` } });
  assert.equal(local.status, 200);
});

test('foreign Origin is 403', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  for (const origin of [
    'http://evil.com',
    'null',
    'http://127.0.0.1:1',
    `https://127.0.0.1:${s.port}`,
    `http://127.0.0.1:${s.port}.evil.com`,
    `127.0.0.1:${s.port}`,
  ]) {
    const res = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, headers: { origin }, body: note() });
    assert.equal(res.status, 403, origin);
    assert.deepEqual(res.json, { error: 'forbidden' });
    assert.equal((await request(s.port, { path: '/api/health', headers: { origin } })).status, 403, origin);
  }
  // The guard runs before the body is read: a rejected POST creates nothing.
  assert.equal(s.log.list({}).length, 0);
  for (const origin of [`http://127.0.0.1:${s.port}`, `http://localhost:${s.port}`]) {
    const res = await request(s.port, { path: '/api/episodes', token: s.token, headers: { origin } });
    assert.equal(res.status, 200, origin);
  }
});

test('allowedHosts replaces the default list', async (t) => {
  const s = await startServer({ allowedHosts: ['brain:7420'] });
  t.after(s.stop);
  assert.equal((await request(s.port, { path: '/api/health', headers: { host: 'brain:7420' } })).status, 200);
  assert.equal((await request(s.port, { path: '/api/health' })).status, 403); // Host 127.0.0.1:<port>
  const origin = await request(s.port, { path: '/api/health', headers: { host: 'brain:7420', origin: 'http://brain:7420' } });
  assert.equal(origin.status, 200);
  const foreign = await request(s.port, { path: '/api/health', headers: { host: 'brain:7420', origin: `http://127.0.0.1:${s.port}` } });
  assert.equal(foreign.status, 403);
});

// The public host of the tunnel (Sprint 08, Batch 01): there only /mcp exists, even if the tunnel lets more through.
test('on its public host the Brain answers only /mcp, also when the tunnel gives it its own Host', async (t) => {
  const outside = 'brain.example.ts.net';
  const s = await startServer({ publicHost: outside });
  t.after(s.stop);
  const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const mcp = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  // Tailscale's documentation does not say which Host the backend gets: the name may come as X-Forwarded-Host.
  for (const headers of [{ host: outside }, { 'x-forwarded-host': outside }] as Record<string, string>[]) {
    const tools = await request(s.port, { method: 'POST', path: '/mcp', token: s.token, headers: { ...mcp, ...headers }, body: list });
    assert.equal(tools.status, 200, tools.text);
    assert.ok(tools.json.result.tools.length > 0);
    // Only a token opens it, and no web page sends one by itself: a foreign Origin changes nothing.
    const page = await request(s.port, { method: 'POST', path: '/mcp', token: s.token, headers: { ...mcp, ...headers, origin: 'https://claude.ai' }, body: list });
    assert.equal(page.status, 200, page.text);
    assert.equal((await request(s.port, { method: 'POST', path: '/mcp', headers: { ...mcp, ...headers }, body: list })).status, 401);
    for (const path of ['/api/health', '/api/episodes', '/api/episodes/1', '/api/structure', '/api/search?q=a', '/api/deposits/mine', '/', '/mcp/', '/mcpx', '/web']) {
      const res = await request(s.port, { path, token: s.token, headers });
      assert.deepEqual([res.status, res.json], [404, { error: 'not found' }], `${path} ${JSON.stringify(headers)}`);
    }
    const write = await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, headers, body: note() });
    assert.equal(write.status, 404);
  }
  assert.equal(s.log.list({}).length, 0);
  // The local hosts go on as before.
  assert.equal((await request(s.port, { path: '/api/health' })).status, 200);
  assert.equal((await request(s.port, { path: '/api/episodes', token: s.token })).status, 200);
  assert.equal((await request(s.port, { path: '/api/health', headers: { host: `x.${outside}` } })).status, 403);
  assert.equal((await request(s.port, { path: '/api/health', headers: { host: `${outside}.evil.com` } })).status, 403);
});

test('without a public host, its name is refused as any other, and X-Forwarded-Host means nothing', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const res = await request(s.port, { path: '/api/health', headers: { host: 'brain.example.ts.net' } });
  assert.deepEqual([res.status, res.json], [403, { error: 'forbidden' }]);
  assert.equal((await request(s.port, { path: '/api/episodes', token: s.token, headers: { 'x-forwarded-host': 'brain.example.ts.net' } })).status, 200);
});

test('no CORS headers are sent', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const origin = `http://127.0.0.1:${s.port}`;
  for (const res of [
    await request(s.port, { path: '/api/health', headers: { origin } }),
    await request(s.port, { path: '/api/episodes', token: s.token, headers: { origin } }),
    await request(s.port, { method: 'OPTIONS', path: '/api/episodes', token: s.token, headers: { origin, 'access-control-request-method': 'POST' } }),
    await request(s.port, { method: 'OPTIONS', path: '/api/episodes', headers: { origin: 'http://evil.com', 'access-control-request-method': 'POST' } }),
  ]) {
    assert.deepEqual(Object.keys(res.headers).filter((name) => name.startsWith('access-control-')), []);
  }
});

test('responses are JSON utf-8', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const responses = [
    await request(s.port, { path: '/api/health' }), // 200
    await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: note({ content: 'mamá' }) }), // 201
    await request(s.port, { method: 'POST', path: '/api/episodes', token: s.token, body: '{' }), // 400
    await request(s.port, { path: '/api/episodes' }), // 401
    await request(s.port, { path: '/api/health', headers: { host: 'evil.com' } }), // 403
    await request(s.port, { path: '/nope', token: s.token }), // 404
    await request(s.port, { method: 'DELETE', path: '/api/episodes', token: s.token }), // 405
  ];
  assert.deepEqual(responses.map((res) => res.status), [200, 201, 400, 401, 403, 404, 405]);
  for (const res of responses) {
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8', String(res.status));
    assert.notEqual(res.json, undefined);
  }
  assert.equal(responses[1].json.content, 'mamá');
});

test('the checks run in a fixed order: guard, token, body size, route, JSON', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const status = async (opts: Parameters<typeof request>[1]) => (await request(s.port, opts)).status;
  const huge = Buffer.alloc(2 * MIB + 1, 'a');
  assert.equal(await status({ method: 'POST', path: '/nope', headers: { host: 'evil.com' }, body: '{' }), 403);
  assert.equal(await status({ method: 'POST', path: '/nope', body: '{' }), 401);
  assert.equal(await status({ method: 'POST', path: '/nope', token: s.token, body: huge }), 413);
  assert.equal(await status({ method: 'POST', path: '/nope', token: s.token, body: '{' }), 404);
  assert.equal(await status({ method: 'PUT', path: '/api/episodes', token: s.token, body: '{' }), 405);
  assert.equal(await status({ method: 'POST', path: '/api/episodes', token: s.token, body: '{' }), 400);
});

test('405 names the methods the route allows', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const list = await request(s.port, { method: 'DELETE', path: '/api/episodes', token: s.token });
  assert.equal(list.headers.allow, 'GET, POST');
  const one = await request(s.port, { method: 'DELETE', path: '/api/episodes/1', token: s.token });
  assert.equal(one.headers.allow, 'GET');
});

test('an unexpected error is a 500 without details, and the server keeps working', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const logged = t.mock.method(console, 'error', () => {});
  t.mock.method(s.log, 'list', () => {
    throw new Error('boom: secret detail');
  });
  const res = await request(s.port, { path: '/api/episodes', token: s.token });
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, { error: 'internal error' });
  // The detail goes to the daemon's own output, and the token never does.
  assert.equal(logged.mock.callCount(), 1);
  const output = logged.mock.calls[0].arguments.map((arg: unknown) => (arg instanceof Error ? arg.stack : String(arg))).join(' ');
  assert.match(output, /boom/);
  assert.ok(!output.includes(s.token));
  assert.equal((await request(s.port, { path: '/api/health' })).status, 200);
});

test('GET /api/structure: a token, only GET, no parameter but node, and without neo4j it is unavailable', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const unavailable = await request(s.port, { path: '/api/structure', token: s.token });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.text, '{"error":"structure unavailable"}');
  assert.equal(unavailable.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal((await request(s.port, { path: '/api/structure?', token: s.token })).status, 503);
  for (const query of ['?x=1', '?after=0', '?x', '?node=me&x=1']) {
    const res = await request(s.port, { path: `/api/structure${query}`, token: s.token });
    assert.equal(res.status, 400, query);
    assert.match(res.json.error, /Unrecognized key/, query);
  }
  // A node is a text that is not empty. Which one is there is for the graph to say.
  assert.equal((await request(s.port, { path: '/api/structure?node=me', token: s.token })).status, 503);
  assert.equal((await request(s.port, { path: '/api/structure?node=', token: s.token })).status, 400);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await request(s.port, { method, path: '/api/structure', token: s.token, body: '{}' });
    assert.equal(res.status, 405, method);
    assert.deepEqual(res.json, { error: 'method not allowed' });
    assert.equal(res.headers.allow, 'GET', method);
  }
  const anonymous = await request(s.port, { path: '/api/structure' });
  assert.deepEqual([anonymous.status, anonymous.json, anonymous.headers['www-authenticate']], [401, { error: 'unauthorized' }, 'Bearer']);
  for (const token of [s.token, undefined]) {
    const foreign = await request(s.port, { path: '/api/structure', token, headers: { host: 'evil.com' } });
    assert.deepEqual([foreign.status, foreign.json], [403, { error: 'forbidden' }]);
  }
  assert.equal((await request(s.port, { path: '/api/structure/', token: s.token })).status, 404);
  assert.equal((await request(s.port, { path: '/api/health' })).text, '{"ok":true}');
});
