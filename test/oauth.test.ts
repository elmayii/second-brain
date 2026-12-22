import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { openLog } from '../src/log.ts';
import { command, request, startServer, tempDir } from './helpers.ts';

// OAuth for ChatGPT (Sprint 08, Batch 04): it registers, the user approves it on the Mac, and its code becomes a token of
// the Brain. ChatGPT is played here by the test, at the public host of the tunnel.
const OUTSIDE = 'brain.example.ts.net';
const BASE = `https://${OUTSIDE}`;
const BACK = 'https://chatgpt.com/connector_platform_oauth_redirect';

async function brain(t: TestContext) {
  const s = await startServer({ publicHost: OUTSIDE });
  t.after(s.stop);
  const call = (path: string, opts: { method?: string; body?: string; headers?: Record<string, string>; token?: string } = {}) =>
    request(s.port, { ...opts, path, headers: { host: OUTSIDE, ...opts.headers } });
  const json = (path: string, value: unknown) => call(path, { method: 'POST', body: JSON.stringify(value), headers: { 'content-type': 'application/json' } });
  const form = (path: string, value: Record<string, string>) =>
    call(path, { method: 'POST', body: new URLSearchParams(value).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const cli = (...args: string[]) => command('cli.ts', { SECOND_BRAIN_HOME: s.dir }, 'oauth', ...args);
  return { s, call, json, form, cli };
}

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

/** ChatGPT registers, and the user's browser opens /authorize: the id of its request, from the list of the command. */
async function asked(b: Awaited<ReturnType<typeof brain>>, challenge: string, state = 'estado-1') {
  const registered = await b.json('/register', { client_name: 'ChatGPT', redirect_uris: [BACK] });
  assert.equal(registered.status, 201, registered.text);
  const client = registered.json.client_id as string;
  const query = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: BACK, state, code_challenge: challenge, code_challenge_method: 'S256', resource: `${BASE}/mcp` });
  const page = await b.call(`/authorize?${query}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /^<!DOCTYPE html><html lang="en">/);
  assert.match(page.text, /Approve it in your Brain/);
  assert.doesNotMatch(page.text, /[áéíóúñ¿¡]/);
  const listed = await b.cli('list');
  assert.equal(listed.code, 0, listed.stderr);
  const [line] = listed.stdout.trim().split('\n');
  const [request, name, domain] = line.split('\t');
  assert.deepEqual([name, domain], ['ChatGPT', 'chatgpt.com']);
  return { client, request, page };
}

const status = async (b: Awaited<ReturnType<typeof brain>>, request: string) => (await b.call(`/authorize?request=${request}`)).json;

test('the metadata say where to register, authorize and get a token, and a 401 of /mcp outside points to them', async (t) => {
  const b = await brain(t);
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const resource = await b.call(path);
    assert.equal(resource.status, 200, path);
    assert.deepEqual([resource.json.resource, resource.json.authorization_servers], [`${BASE}/mcp`, [BASE]]);
  }
  const server = (await b.call('/.well-known/oauth-authorization-server')).json;
  assert.equal(server.issuer, BASE);
  assert.equal(server.authorization_endpoint, `${BASE}/authorize`);
  assert.equal(server.token_endpoint, `${BASE}/token`);
  assert.equal(server.registration_endpoint, `${BASE}/register`);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(server.grant_types_supported, ['authorization_code']);
  assert.equal(server.authorization_response_iss_parameter_supported, true);
  const mcp = await b.call('/mcp', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  assert.equal(mcp.status, 401);
  assert.equal(mcp.headers['www-authenticate'], `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
  // On the Mac, as before; and outside, the rest of the Brain is still not there.
  const local = await request(b.s.port, { method: 'POST', path: '/mcp', body: '{}' });
  assert.equal(local.headers['www-authenticate'], 'Bearer');
  assert.equal((await b.call('/api/episodes', { token: b.s.token })).status, 404);
});

test('the whole flow: chatgpt registers, the user approves it on the mac, and its code, once, becomes a token of chatgpt', async (t) => {
  const b = await brain(t);
  const { verifier, challenge } = pkce();
  const { client, request: id } = await asked(b, challenge);
  // Without the approval there is nothing to take away.
  assert.deepEqual(await status(b, id), { status: 'pending' });
  const approved = await b.cli('approve', id);
  assert.deepEqual([approved.code, approved.stdout.trim()], [0, `approved ${id} as chatgpt`]);
  assert.equal((await b.cli('list')).stdout, '');
  const back = await status(b, id);
  assert.equal(back.status, 'approved');
  const url = new URL(back.redirect);
  assert.equal(`${url.origin}${url.pathname}`, BACK);
  assert.deepEqual([url.searchParams.get('state'), url.searchParams.get('iss')], ['estado-1', BASE]);
  const code = url.searchParams.get('code')!;
  // The code goes once to the page: a second look gives no other.
  assert.equal((await b.call(`/authorize?request=${id}`)).status, 409);

  const exchange = (more: Record<string, string> = {}) =>
    b.form('/token', { grant_type: 'authorization_code', code, redirect_uri: BACK, client_id: client, code_verifier: verifier, resource: `${BASE}/mcp`, ...more });
  for (const wrong of [{ code_verifier: pkce().verifier }, { redirect_uri: 'https://chatgpt.com/otra' }, { client_id: 'otro' }, { code: 'inventado' }] as Record<string, string>[]) {
    const refused = await exchange(wrong);
    assert.deepEqual([refused.status, refused.json.error], [400, 'invalid_grant'], JSON.stringify(wrong));
  }
  const token = await exchange();
  assert.equal(token.status, 200, token.text);
  assert.equal(token.json.token_type, 'Bearer');
  assert.equal(token.json.refresh_token, undefined);
  assert.equal(token.headers['cache-control'], 'no-store');
  assert.equal(b.s.log.agentForToken(token.json.access_token), 'chatgpt');
  // One code, one token: the second time it is refused.
  assert.deepEqual([(await exchange()).status, (await exchange()).json.error], [400, 'invalid_grant']);

  const tools = await b.call('/mcp', {
    method: 'POST',
    token: token.json.access_token,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  });
  assert.equal(tools.status, 200, tools.text);
});

test('the user picks the name of the agent, and a request rejected, or one nobody approved in 10 minutes, goes back denied', async (t) => {
  const b = await brain(t);
  const named = await asked(b, pkce().challenge, 'a');
  assert.equal((await b.cli('approve', named.request, 'chatgpt-trabajo')).stdout.trim(), `approved ${named.request} as chatgpt-trabajo`);
  assert.equal((await status(b, named.request)).status, 'approved');

  const rejected = await asked(b, pkce().challenge, 'b');
  assert.deepEqual([(await b.cli('reject', rejected.request)).stdout.trim()], [`rejected ${rejected.request}`]);
  const denied = await status(b, rejected.request);
  assert.equal(denied.status, 'denied');
  assert.deepEqual([new URL(denied.redirect).searchParams.get('error'), new URL(denied.redirect).searchParams.get('state')], ['access_denied', 'b']);
  // Decided once: neither a second decision nor an approval after a rejection.
  assert.equal((await b.cli('approve', rejected.request)).code, 1);

  const client = b.s.log.oauth.client(rejected.client)!;
  const old = b.s.log.oauth.openRequest({ clientId: client.clientId, redirectUri: BACK, state: 'c', codeChallenge: pkce().challenge }, new Date(Date.now() - 11 * 60 * 1000));
  assert.equal((await b.cli('list')).stdout, '');
  const late = await b.cli('approve', old.id);
  assert.equal(late.code, 1);
  assert.match(late.stderr, /expired/);
  const expired = await status(b, old.id);
  assert.deepEqual([expired.status, new URL(expired.redirect).searchParams.get('error')], ['expired', 'access_denied']);
  assert.equal((await b.cli('approve', 'no-existe')).code, 1);
});

test('what is not right is refused, and the page shows the name of the client as text', async (t) => {
  const b = await brain(t);
  for (const body of [{ client_name: 'x', redirect_uris: ['http://chatgpt.com/back'] }, { client_name: 'x', redirect_uris: [] }, { client_name: 'x' }, { client_name: 'x', redirect_uris: ['no es una url'] }]) {
    const res = await b.json('/register', body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const { client_id: client } = (await b.json('/register', { client_name: '<script>alert(1)</script>', redirect_uris: [BACK] })).json;
  const { challenge } = pkce();
  const ask = (more: Record<string, string>) =>
    b.call(`/authorize?${new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: BACK, state: 's', code_challenge: challenge, code_challenge_method: 'S256', ...more })}`);
  // A redirect_uri that was not registered, or a client that is not, never gets a redirect.
  for (const more of [{ redirect_uri: 'https://evil.com/back' }, { client_id: 'no-existe' }] as Record<string, string>[]) {
    const res = await ask(more);
    assert.deepEqual([res.status, res.headers.location], [400, undefined], JSON.stringify(more));
  }
  // The rest goes back to the client, with invalid_request.
  for (const more of [{ code_challenge_method: 'plain' }, { code_challenge: '' }, { state: '' }, { response_type: 'token' }] as Record<string, string>[]) {
    const res = await ask(more);
    assert.equal(res.status, 302, JSON.stringify(more));
    assert.equal(new URL(res.headers.location!).searchParams.get('error'), 'invalid_request');
  }
  const page = await ask({});
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes('<script>alert(1)</script>'));
  assert.ok(page.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  const grant = await b.form('/token', { grant_type: 'client_credentials' });
  assert.deepEqual([grant.status, grant.json.error], [400, 'unsupported_grant_type']);
  assert.equal((await b.call('/authorize?request=no-existe')).status, 404);
});

test('a log.db of version 2, with its queue, opens as version 3, and its OAuth tables are append-only', () => {
  const dir = tempDir();
  const before = openLog(dir);
  const job = before.createJob('question', 'victus', '¿Ya?');
  before.close();
  const db = new DatabaseSync(path.join(dir, 'log.db'));
  db.exec(`DROP TABLE oauth_code_uses; DROP TABLE oauth_codes; DROP TABLE oauth_decisions; DROP TABLE oauth_requests;
    DROP TABLE oauth_clients; PRAGMA user_version = 2`);
  db.close();
  const after = openLog(dir);
  assert.equal(after.questionOf(job.id, 'victus')?.job.question, '¿Ya?');
  const client = after.oauth.register('ChatGPT', [BACK]);
  const opened = after.oauth.openRequest({ clientId: client.clientId, redirectUri: BACK, state: 's', codeChallenge: pkce().challenge });
  assert.equal(after.oauth.decide(opened.id, 'chatgpt'), true);
  assert.equal(after.oauth.decide(opened.id, null), false);
  after.close();
  const raw = new DatabaseSync(path.join(dir, 'log.db'));
  assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 3);
  for (const table of ['oauth_clients', 'oauth_requests', 'oauth_decisions']) {
    assert.throws(() => raw.exec(`DELETE FROM ${table}`), /append-only/, table);
    assert.throws(() => raw.exec(`UPDATE ${table} SET created_at = 'x'`.replace('created_at', table === 'oauth_decisions' ? 'decided_at' : 'created_at')), /append-only/, table);
  }
  raw.close();
});
