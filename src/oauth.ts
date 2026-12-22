// OAuth for ChatGPT (Sprint 08, Batch 04; docs/superpowers/specs/2026-12-19-fuentes-activas-design.md, 6.6). ChatGPT
// connects only with OAuth or with nothing, and with nothing anyone who found the address would read and write the whole
// Brain. So it registers (DCR), its user's browser opens /authorize, and the user approves it on the Mac, from the local
// web or the command (src/cli.ts). Then the code, with PKCE, becomes a token of the Brain, as any other: it does not
// expire, and it is revoked with `token revoke`. Written with node:crypto and node:http: the helpers of the MCP SDK ask
// for express, and adding it is a gate.
import { createHash, randomBytes } from 'node:crypto';
import type http from 'node:http';
import { z } from 'zod';
import type { Log, OAuthRequest } from './log.ts';

/** How long a request waits for the user, and a code for its exchange. */
export const LIFETIME = 10 * 60 * 1000;
export const DEFAULT_AGENT = 'chatgpt';
// Each one writes rows that are never deleted, and anyone outside can call them: a cap per hour keeps log.db from
// being filled. A user connects a client a few times, not dozens.
const OPEN_PER_HOUR = 30;

/** The routes of OAuth, the only ones besides /mcp on the public host (src/server.ts). */
export const OAUTH_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/register',
  '/authorize',
  '/token',
]);

/** Where the 401 of /mcp points (RFC 9728). */
export const resourceMetadata = (base: string) => `${base}/.well-known/oauth-protected-resource`;

const inTime = (since: string, now: number) => now - Date.parse(since) < LIFETIME;
// A code is random: a fast hash is enough, as for the tokens.
const hash = (code: string) => createHash('sha256').update(code).digest('hex');
const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

/** The requests the user can still approve, oldest first. */
export const pending = (log: Log, now = Date.now()) => log.oauth.undecided().filter((request) => inTime(request.createdAt, now));

/** The user's answer to a request, from the command. agent null rejects it. */
export function decide(log: Log, id: string, agent: string | null, now = new Date()): 'approved' | 'rejected' | 'unknown' | 'expired' | 'decided' {
  const request = log.oauth.request(id);
  if (!request) return 'unknown';
  if (request.decision) return 'decided';
  if (!inTime(request.createdAt, now.getTime())) return 'expired';
  if (!log.oauth.decide(id, agent, now)) return 'decided';
  return agent === null ? 'rejected' : 'approved';
}

const registerSchema = z.object({
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.url({ protocol: /^https$/ })).min(1).max(5),
});

const authorizeSchema = z.object({
  response_type: z.literal('code'),
  state: z.string().min(1).max(500),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  code_challenge_method: z.literal('S256'),
});

// The name of a client is whatever anyone registered: on the page it is text, never markup.
const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, (c) => ENTITIES[c]);

function json(res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function page(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; style-src 'unsafe-inline'",
  });
  res.end(`<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Second Brain</title><body style="font-family:system-ui;max-width:36rem;margin:3rem auto;padding:0 1rem">${body}</body></html>`);
}

/** Back to the client, with the state and the issuer (RFC 9207). */
function back(request: Pick<OAuthRequest, 'redirectUri' | 'state'>, base: string, params: Record<string, string>): string {
  const url = new URL(request.redirectUri);
  for (const [name, value] of Object.entries({ ...params, state: request.state, iss: base })) if (value) url.searchParams.set(name, value);
  return url.toString();
}

/** Calls of anyone that write rows, in this hour. */
function opener() {
  let hour = -1;
  let used = 0;
  return () => {
    const now = Math.floor(Date.now() / 3_600_000);
    if (now !== hour) [hour, used] = [now, 0];
    return ++used <= OPEN_PER_HOUR;
  };
}

/** The routes of OAuth. `base` is the address the client sees: https and the public host, through the tunnel. */
export function createOAuth(log: Log) {
  const open = opener();
  return async function oauth(req: http.IncomingMessage, res: http.ServerResponse, url: URL, base: string, body: Buffer): Promise<void> {
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path.startsWith('/.well-known/oauth-protected-resource')) {
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'] });
    }
    if (method === 'GET' && path === '/.well-known/oauth-authorization-server') {
      // No CIMD: ChatGPT registers with DCR when the metadata do not offer it.
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (method === 'POST' && path === '/register') {
      let value: unknown;
      try {
        value = JSON.parse(body.toString('utf8'));
      } catch {
        return json(res, 400, { error: 'invalid_client_metadata' });
      }
      const parsed = registerSchema.safeParse(value);
      if (!parsed.success) {
        const where = parsed.error.issues[0]?.path[0];
        return json(res, 400, { error: where === 'redirect_uris' ? 'invalid_redirect_uri' : 'invalid_client_metadata' });
      }
      if (!open()) return json(res, 429, { error: 'too_many_requests' });
      const client = log.oauth.register(parsed.data.client_name || 'Unnamed', parsed.data.redirect_uris);
      return json(res, 201, {
        client_id: client.clientId,
        client_name: client.name,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
        client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
      });
    }
    if (method === 'GET' && path === '/authorize' && url.searchParams.has('request')) return look(res, url.searchParams.get('request')!, base);
    if (method === 'GET' && path === '/authorize') return authorize(res, url.searchParams, base);
    if (method === 'POST' && path === '/token') return token(req, res, body);
    return json(res, 405, { error: 'method not allowed' });
  };

  function authorize(res: http.ServerResponse, query: URLSearchParams, base: string): void {
    const client = log.oauth.client(query.get('client_id') ?? '');
    const redirectUri = query.get('redirect_uri') ?? '';
    // Only to an address the client registered: anything else could send the user, or a code, anywhere.
    if (!client || !client.redirectUris.includes(redirectUri)) {
      return page(res, 400, '<h1>Invalid request</h1><p>The client is not registered, or the address to go back to is not one of its own.</p>');
    }
    const parsed = authorizeSchema.safeParse(Object.fromEntries(query));
    if (!parsed.success) {
      res.writeHead(302, { location: back({ redirectUri, state: query.get('state') ?? '' }, base, { error: 'invalid_request' }) });
      return void res.end();
    }
    if (!open()) return page(res, 429, '<h1>Too many requests</h1><p>Try again in an hour.</p>');
    const request = log.oauth.openRequest({ clientId: client.clientId, redirectUri, state: parsed.data.state, codeChallenge: parsed.data.code_challenge });
    const domain = new URL(redirectUri).host;
    page(
      res,
      200,
      `<h1>Approve it in your Brain</h1>
<p><b>${escape(client.name)}</b> wants to connect to your Second Brain, and will then go back to <b>${escape(domain)}</b>.</p>
<p>Open the local web on your Mac and, under «Pending connections», approve or reject it. You have 10 minutes.</p>
<p id="state">Waiting for your answer…</p>
<script>
const id = ${JSON.stringify(request.id)};
async function look() {
  const answer = await (await fetch('/authorize?request=' + encodeURIComponent(id))).json();
  if (answer.redirect) return void (location.href = answer.redirect);
  if (answer.status !== 'pending') return void (document.getElementById('state').textContent = 'This request is no longer valid. Connect again from the client.');
  setTimeout(look, 3000);
}
look();
</script>`,
    );
  }

  // What the page of a request asks every few seconds. The code goes out once: after that the request has nothing to give.
  function look(res: http.ServerResponse, id: string, base: string): void {
    const request = log.oauth.request(id);
    if (!request) return json(res, 404, { error: 'not found' });
    if (request.decision?.agent === null) return json(res, 200, { status: 'denied', redirect: back(request, base, { error: 'access_denied' }) });
    if (!request.decision) {
      if (inTime(request.createdAt, Date.now())) return json(res, 200, { status: 'pending' });
      return json(res, 200, { status: 'expired', redirect: back(request, base, { error: 'access_denied' }) });
    }
    const code = randomBytes(32).toString('base64url');
    if (request.code || !log.oauth.issueCode(request.id, hash(code))) return json(res, 409, { status: 'issued' });
    json(res, 200, { status: 'approved', redirect: back(request, base, { code }) });
  }

  function token(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): void {
    const text = body.toString('utf8');
    let fields: Record<string, unknown>;
    try {
      fields = req.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
    } catch {
      return json(res, 400, { error: 'invalid_request' });
    }
    const field = (name: string) => (typeof fields[name] === 'string' ? (fields[name] as string) : '');
    if (field('grant_type') !== 'authorization_code') return json(res, 400, { error: 'unsupported_grant_type' });
    const codeHash = hash(field('code'));
    const request = log.oauth.byCode(codeHash);
    const agent = request?.decision?.agent;
    const valid =
      request !== undefined &&
      typeof agent === 'string' &&
      request.code !== undefined &&
      !request.code.used &&
      inTime(request.code.issuedAt, Date.now()) &&
      request.clientId === field('client_id') &&
      request.redirectUri === field('redirect_uri') &&
      s256(field('code_verifier')) === request.codeChallenge;
    // The use is a row with the code as its key: a second exchange finds it, even one at the same moment.
    if (!valid || !log.oauth.useCode(codeHash)) return json(res, 400, { error: 'invalid_grant' });
    json(res, 200, { access_token: log.createToken(agent).token, token_type: 'Bearer' });
  }
}
