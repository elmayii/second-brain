import http from 'node:http';
import { deposit, myDeposits, myDepositsSchema } from './deposits.ts';
import { parse, searchQuerySchema, structureQuerySchema, ValidationError } from './log.ts';
import type { Log } from './log.ts';
import { handleMcp } from './mcp.ts';
import { createOAuth, OAUTH_PATHS, resourceMetadata } from './oauth.ts';
import { Conflict, createQueue, finishBodySchema, NotFound } from './queue.ts';
import type { Queue } from './queue.ts';
import type { SearchHit, Structure } from './projector.ts';

// Gives the structure, or nothing when there is no neo4j to read it from.
type StructureReader = (node?: string) => Promise<Structure | undefined>;
// Finds nodes of the structure, or nothing when there is no neo4j to look in.
type Searcher = (q: string, limit: number) => Promise<SearchHit[] | undefined>;
// askWait: how long ask waits for its answer, in seconds.
type Options = { allowedHosts?: string[]; structure?: StructureReader; search?: Searcher; askWait?: number; publicHost?: string };

// The cap leaves room for metadata above the MiB that content may take.
const MAX_BODY = 2 * 1024 * 1024;

function send(res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

// Resolves to undefined when the body is over the cap.
function readBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] | undefined = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      // Past the cap nothing is kept, but the rest is still read: closing early would cut the client off before it reads the 413.
      if (size > MAX_BODY) chunks = undefined;
      else chunks?.push(chunk);
    });
    req.on('end', () => resolve(chunks && Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Reads to the end a request that is going to be rejected, and keeps nothing. An answer sent while the client is
// still sending would close the connection on it, and it would see a reset instead of the 401 or the 403.
function discardBody(req: http.IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.on('end', resolve);
    req.on('error', () => resolve()); // The client went away: there is nobody to answer and nothing to log.
    req.resume();
  });
}

// What the graph cannot answer is a 503, as a ValidationError is a 400.
class Unavailable extends Error {}

// No neo4j, a stopped one, one that does not answer in time, an error: both surfaces say only this. Why is for the
// projector to say, and it says it once.
async function readStructure(read: StructureReader | undefined, node?: string): Promise<Structure> {
  const structure = await read?.(node).catch(() => undefined);
  if (!structure) throw new Unavailable('structure unavailable');
  return structure;
}

// As the structure: no neo4j, a stopped one or an error, and both surfaces say the same.
async function searchStructure(search: Searcher | undefined, q: string, limit = 10): Promise<{ nodes: SearchHit[] }> {
  const nodes = await search?.(q, limit).catch(() => undefined);
  if (!nodes) throw new Unavailable('structure unavailable');
  return { nodes };
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new ValidationError('invalid JSON');
  }
}

type OAuth = ReturnType<typeof createOAuth>;

async function handle(log: Log, queue: Queue, oauth: OAuth, opts: Options, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // Guard against foreign web pages (DNS rebinding, cross-origin requests). It runs before anything else.
  // The port comes from the socket, so it is also right when the server listens on port 0.
  const port = req.socket.localPort;
  const hosts = opts.allowedHosts ?? [`127.0.0.1:${port}`, `localhost:${port}`];
  const { host = '', origin } = req.headers;
  const url = URL.parse(req.url ?? '', 'http://localhost');
  const path = url?.pathname;
  // From outside, through the tunnel, only /mcp and OAuth exist, whatever the tunnel lets through. Tailscale does not say which
  // Host the backend gets, so its name counts in X-Forwarded-Host too. There only a token opens anything, and no web page
  // sends one by itself: the Origin says nothing.
  const outside = opts.publicHost !== undefined && (host === opts.publicHost || req.headers['x-forwarded-host'] === opts.publicHost);
  if (outside ? path !== '/mcp' && !OAUTH_PATHS.has(path ?? '') : !hosts.includes(host) || (origin !== undefined && !hosts.some((allowed) => origin === `http://${allowed}`))) {
    await discardBody(req);
    return outside ? send(res, 404, { error: 'not found' }) : send(res, 403, { error: 'forbidden' });
  }
  // The only route without a token, for the container's health check. It gives no data.
  if (req.method === 'GET' && path === '/api/health') return send(res, 200, { ok: true });
  // The address a client sees: through the tunnel, https and the public host.
  const base = outside ? `https://${opts.publicHost}` : `http://${host}`;
  // OAuth, for ChatGPT (src/oauth.ts), goes before the token: a token is what it gives.
  if (url && OAUTH_PATHS.has(url.pathname)) {
    const body = await readBody(req);
    if (body === undefined) return send(res, 413, { error: 'payload too large' });
    return oauth(req, res, url, base, body);
  }

  // The agent comes from the token on every request: never from the body, never from memory.
  const token = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const agent = token === undefined ? undefined : log.agentForToken(token);
  if (agent === undefined) {
    await discardBody(req);
    // Outside, it says where OAuth is (RFC 9728): it is how ChatGPT finds it.
    return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': outside ? `Bearer resource_metadata="${resourceMetadata(base)}"` : 'Bearer' });
  }

  const body = await readBody(req);
  if (body === undefined) return send(res, 413, { error: 'payload too large' });

  if (path === '/api/episodes') {
    if (req.method === 'POST') {
      const { episode, created } = log.append(parseJson(body), agent);
      return send(res, created ? 201 : 200, episode);
    }
    if (req.method === 'GET') {
      return send(res, 200, { episodes: log.list(Object.fromEntries(url?.searchParams ?? [])) });
    }
    return send(res, 405, { error: 'method not allowed' }, { allow: 'GET, POST' });
  }
  const id = /^\/api\/episodes\/(\d+)$/.exec(path ?? '')?.[1];
  if (id !== undefined) {
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, { allow: 'GET' });
    const episode = log.get(Number(id));
    return episode ? send(res, 200, episode) : send(res, 404, { error: 'not found' });
  }
  if (path === '/api/deposits') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
    const result = deposit(log, parseJson(body), agent);
    return send(res, result.deposited ? 201 : 200, result);
  }
  if (path === '/api/deposits/mine') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, { allow: 'GET' });
    // No parameter, as in the tool: whose deposits they are is the token's to say.
    parse(myDepositsSchema, Object.fromEntries(url?.searchParams ?? []));
    return send(res, 200, myDeposits(log, agent));
  }
  if (path === '/api/structure') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, { allow: 'GET' });
    const { node } = parse(structureQuerySchema, Object.fromEntries(url?.searchParams ?? []));
    return send(res, 200, await readStructure(opts.structure, node));
  }
  if (path === '/api/questions') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
    // A client that goes away stops the wait: its question stays in the queue.
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    return send(res, 200, await queue.ask(agent, parseJson(body), gone.signal));
  }
  const question = /^\/api\/questions\/([1-9]\d*)$/.exec(path ?? '')?.[1];
  if (question !== undefined) {
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, { allow: 'GET' });
    return send(res, 200, queue.answer(agent, { job: Number(question) }));
  }
  const finish = /^\/api\/jobs\/([1-9]\d*)\/finish$/.exec(path ?? '')?.[1];
  if (path === '/api/jobs/claim' || finish !== undefined) {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
    // Only the agent of the Brain answers: the questions of every source go through it.
    if (agent !== 'brain') return send(res, 403, { error: 'forbidden' });
    if (finish === undefined) return send(res, 200, queue.claim());
    return send(res, 200, queue.finish({ ...parse(finishBodySchema, parseJson(body)), job: Number(finish) }));
  }
  if (path === '/api/search') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, { allow: 'GET' });
    const { q, limit } = parse(searchQuerySchema, Object.fromEntries(url?.searchParams ?? []));
    return send(res, 200, await searchStructure(opts.search, q, limit));
  }
  if (path === '/mcp') {
    // Stateless: there is no stream to open with GET and no session to end with DELETE. The SDK's transport
    // would answer 200 to both, and a GET would hold a connection open for nothing.
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
    return handleMcp(
      log,
      agent,
      req,
      res,
      parseJson(body),
      (node) => readStructure(opts.structure, node),
      (q, limit) => searchStructure(opts.search, q, limit),
      queue,
    );
  }
  send(res, 404, { error: 'not found' });
}

export function createServer(log: Log, opts: Options = {}): http.Server {
  const queue = createQueue(log, opts.askWait ?? 45);
  const oauth = createOAuth(log);
  return http.createServer((req, res) => {
    handle(log, queue, oauth, opts, req, res).catch((err: unknown) => {
      if (err instanceof ValidationError) return send(res, 400, { error: err.message });
      if (err instanceof NotFound) return send(res, 404, { error: err.message });
      if (err instanceof Conflict) return send(res, 409, { error: err.message });
      if (err instanceof Unavailable) return send(res, 503, { error: err.message });
      // The detail stays in the daemon's own output. Request headers are never written there.
      console.error(err);
      // The MCP transport writes the response itself: if it had already started, there is nothing left to send.
      if (res.headersSent) return void res.destroy();
      send(res, 500, { error: 'internal error' });
    });
  });
}
