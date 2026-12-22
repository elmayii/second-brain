import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const SCHEMA_VERSION = 3;

export type Episode = {
  id: number;
  recordedAt: string;
  occurredAt: string;
  agent: string;
  source: string;
  kind: string;
  content: string;
  metadata: Record<string, unknown> | null;
  externalId: string | null;
};

export const agentNameSchema = z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,62}$/);

export const newEpisodeSchema = z
  .object({
    source: z.string().min(1).regex(/^[^A-Z]+$/).optional(),
    kind: z.string().min(1),
    content: z
      .string()
      .min(1)
      .refine((s) => Buffer.byteLength(s, 'utf8') <= 1_048_576, 'content is larger than 1 MiB'),
    occurredAt: z.iso.datetime({ offset: true }).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    externalId: z.string().min(1).optional(),
  })
  .strict();
export type NewEpisode = z.infer<typeof newEpisodeSchema>;

// Number(null) is 0: coerced, a null would pass for a cursor at the start. An optional field is left out, never null.
const notNull = (value: unknown, ctx: z.RefinementCtx) => {
  if (value === null) ctx.addIssue({ code: 'invalid_type', expected: 'number', input: value });
  return value;
};

// Coerced numbers: the values arrive as strings from an HTTP query and as numbers from MCP.
export const listQuerySchema = z
  .object({
    after: z.preprocess(notNull, z.coerce.number().int().min(0)).optional(),
    source: z.string().min(1).optional(),
    kind: z.string().min(1).optional(),
    q: z.string().min(1).optional(),
    limit: z.preprocess(notNull, z.coerce.number().int().min(1)).optional(),
  })
  .strict();
export type ListQuery = z.infer<typeof listQuerySchema>;

// The structure is read whole, or from a node down. Any text is a node to ask for: one that is not there has nothing.
export const structureQuerySchema = z.object({ node: z.string().min(1).optional() }).strict();

// What to look for in the structure, and how many nodes at most.
export const searchQuerySchema = z
  .object({
    q: z.string().min(1),
    limit: z.preprocess(notNull, z.coerce.number().int().min(1).max(50)).optional(),
  })
  .strict();

export class ValidationError extends Error {}

// A job of the queue: what a source asked of the agent of the Brain.
export type Job = { id: number; type: 'question'; agent: string; question: string; createdAt: string };
export type JobAnswer = { answer: string; nodes: string[]; answeredAt: string };

export type TokenInfo = { id: number; agent: string; createdAt: string; revokedAt: string | null };

export type OAuthClient = { clientId: string; name: string; redirectUris: string[]; createdAt: string };
export type OAuthRequest = {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  createdAt: string;
  /** agent null: rejected. */
  decision?: { agent: string | null; decidedAt: string };
  code?: { issuedAt: string; used: boolean };
};
/** What OAuth keeps (src/oauth.ts): only rows. Whether something is still in time is for src/oauth.ts to say. */
export type OAuthStore = {
  register(name: string, redirectUris: string[]): OAuthClient;
  client(id: string): OAuthClient | undefined;
  openRequest(input: { clientId: string; redirectUri: string; state: string; codeChallenge: string }, now?: Date): OAuthRequest;
  request(id: string): OAuthRequest | undefined;
  /** The requests with no decision, oldest first. */
  undecided(): OAuthRequest[];
  /** One decision per request: false if it had one. */
  decide(id: string, agent: string | null, now?: Date): boolean;
  /** One code per request: false if it had one. */
  issueCode(requestId: string, codeHash: string, now?: Date): boolean;
  byCode(codeHash: string): OAuthRequest | undefined;
  /** One use per code: false if it was used. */
  useCode(codeHash: string, now?: Date): boolean;
};

export type Log = {
  append(input: unknown, agent: string): { episode: Episode; created: boolean };
  list(query: unknown): Episode[];
  get(id: number): Episode | undefined;
  /** The deposits of every agent recorded since a moment: what a new note is compared with (src/deposits.ts). */
  depositsSince(since: string): Episode[];
  /** Every deposit that an agent wrote, oldest first: by the agent of the token, never by the source it wrote. */
  depositsOf(agent: string): Episode[];
  createJob(type: 'question', agent: string, question: string): Job;
  /** The oldest job with no answer and no claim still in time, claimed for 5 minutes from `now`. */
  claimJob(now?: Date): Job | undefined;
  /** One answer per job: a second one is refused, and the first stays. */
  finishJob(id: number, answer: string, nodes: string[]): 'finished' | 'answered' | 'unknown';
  /** A question of this agent, with its answer if it has one: the question of another agent is not there. */
  questionOf(id: number, agent: string): { job: Job; answer?: JobAnswer } | undefined;
  createToken(agent: string): { id: number; agent: string; token: string };
  listTokens(): TokenInfo[];
  revokeToken(id: number): boolean;
  agentForToken(token: string): string | undefined;
  oauth: OAuthStore;
  close(): void;
};

// No caller can change or delete a row: the database enforces it.
const appendOnly = (tables: string[]) =>
  tables
    .flatMap((table) =>
      ['UPDATE', 'DELETE'].map(
        (op) => `CREATE TRIGGER ${table}_no_${op.toLowerCase()} BEFORE ${op} ON ${table}
                 BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`,
      ),
    )
    .join('\n');

// The whole file is append-only. Version 1, as it was made; each later version only adds to it.
const SCHEMA = `
  CREATE TABLE episodes (
    id INTEGER PRIMARY KEY, recorded_at TEXT NOT NULL, occurred_at TEXT NOT NULL,
    agent TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
    metadata TEXT, external_id TEXT
  ) STRICT;
  CREATE UNIQUE INDEX episodes_source_external_id ON episodes(source, external_id);
  CREATE TABLE agent_tokens (
    id INTEGER PRIMARY KEY, agent TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE token_revocations (
    token_id INTEGER PRIMARY KEY REFERENCES agent_tokens(id), revoked_at TEXT NOT NULL
  ) STRICT;
  ${appendOnly(['episodes', 'agent_tokens', 'token_revocations'])}
  PRAGMA user_version = 1;
`;

// Version 2: the queue. A claim is a row, and so is an answer: what a job is now is read from them, never written.
const QUEUE = `
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY, type TEXT NOT NULL, agent TEXT NOT NULL, input TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE job_claims (
    id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id), claimed_at TEXT NOT NULL, expires_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX job_claims_job_id ON job_claims(job_id);
  CREATE TABLE job_answers (
    job_id INTEGER PRIMARY KEY REFERENCES jobs(id), answer TEXT NOT NULL, nodes TEXT NOT NULL, answered_at TEXT NOT NULL
  ) STRICT;
  ${appendOnly(['jobs', 'job_claims', 'job_answers'])}
  PRAGMA user_version = 2;
`;

// Version 3: OAuth for ChatGPT (Sprint 08, Batch 04). A client, a request, its decision, its code and the use of the code
// are rows: what a request is now is read from them. A decision with no agent is a rejection.
const OAUTH = `
  CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE oauth_requests (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(id), redirect_uri TEXT NOT NULL,
    state TEXT NOT NULL, code_challenge TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE oauth_decisions (
    request_id TEXT PRIMARY KEY REFERENCES oauth_requests(id), agent TEXT, decided_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE oauth_codes (
    request_id TEXT PRIMARY KEY REFERENCES oauth_requests(id), code_hash TEXT NOT NULL UNIQUE, issued_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE oauth_code_uses (
    code_hash TEXT PRIMARY KEY REFERENCES oauth_codes(code_hash), used_at TEXT NOT NULL
  ) STRICT;
  ${appendOnly(['oauth_clients', 'oauth_requests', 'oauth_decisions', 'oauth_codes', 'oauth_code_uses'])}
  PRAGMA user_version = 3;
`;

const LEASE = 5 * 60 * 1000; // a claimed job with no answer is given again after this

type RequestRow = {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
  created_at: string;
  decided: string | null;
  agent: string | null;
  decided_at: string | null;
  issued_at: string | null;
  used_at: string | null;
};
const toRequest = (row: RequestRow | undefined): OAuthRequest | undefined =>
  row && {
    id: row.id,
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUri: row.redirect_uri,
    state: row.state,
    codeChallenge: row.code_challenge,
    createdAt: row.created_at,
    ...(row.decided !== null && { decision: { agent: row.agent, decidedAt: row.decided_at! } }),
    ...(row.issued_at !== null && { code: { issuedAt: row.issued_at, used: row.used_at !== null } }),
  };

type JobRow = { id: number; type: 'question'; agent: string; input: string; created_at: string };
const toJob = (row: JobRow): Job => ({ id: row.id, type: row.type, agent: row.agent, question: row.input, createdAt: row.created_at });

type Row = {
  id: number;
  recorded_at: string;
  occurred_at: string;
  agent: string;
  source: string;
  kind: string;
  content: string;
  metadata: string | null;
  external_id: string | null;
};

function toEpisode(row: Row): Episode {
  return {
    id: row.id,
    recordedAt: row.recorded_at,
    occurredAt: row.occurred_at,
    agent: row.agent,
    source: row.source,
    kind: row.kind,
    content: row.content,
    metadata: row.metadata === null ? null : JSON.parse(row.metadata),
    externalId: row.external_id,
  };
}

// A random 256-bit token does not need a slow hash: there is nothing to guess.
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError(z.prettifyError(result.error));
  return result.data;
}

export function openLog(dir: string): Log {
  fs.mkdirSync(dir, { recursive: true });
  // The timeout is for the token command, which writes this file from another process.
  const db = new DatabaseSync(path.join(dir, 'log.db'), { timeout: 5000 });
  const userVersion = () => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  // Checked before anything is written: a file from a newer version is left exactly as it was.
  if (userVersion() > SCHEMA_VERSION) {
    db.close();
    throw new Error('log.db was created by a newer version of Second Brain');
  }
  db.exec('PRAGMA journal_mode = WAL');
  // Looked at again under the write lock: another process may be creating the schema right now.
  db.exec('BEGIN IMMEDIATE');
  // Each version from the one the file has: a file of version 1 keeps all it had, and gets the queue.
  if (userVersion() === 0) db.exec(SCHEMA);
  if (userVersion() === 1) db.exec(QUEUE);
  if (userVersion() === 2) db.exec(OAUTH);
  db.exec('COMMIT');
  db.function('fold', { deterministic: true }, (s) => String(s).toLowerCase());

  const insert = db.prepare(
    `INSERT INTO episodes (recorded_at, occurred_at, agent, source, kind, content, metadata, external_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, external_id) DO NOTHING RETURNING *`,
  );
  const byExternalId = db.prepare('SELECT * FROM episodes WHERE source = ? AND external_id = ?');
  const byId = db.prepare('SELECT * FROM episodes WHERE id = ?');
  const depositsSince = db.prepare("SELECT * FROM episodes WHERE kind = 'deposit' AND recorded_at >= ? ORDER BY id");
  const depositsOf = db.prepare("SELECT * FROM episodes WHERE kind = 'deposit' AND agent = ? ORDER BY id");
  const insertJob = db.prepare('INSERT INTO jobs (type, agent, input, created_at) VALUES (?, ?, ?, ?) RETURNING *');
  // One statement: two agents that claim at once never get the same job.
  const claim = db.prepare(
    `INSERT INTO job_claims (job_id, claimed_at, expires_at)
     SELECT j.id, ?1, ?2 FROM jobs j
     WHERE NOT EXISTS (SELECT 1 FROM job_answers a WHERE a.job_id = j.id)
       AND NOT EXISTS (SELECT 1 FROM job_claims c WHERE c.job_id = j.id AND c.expires_at > ?1)
     ORDER BY j.id LIMIT 1
     RETURNING job_id`,
  );
  const jobById = db.prepare('SELECT * FROM jobs WHERE id = ?');
  const insertAnswer = db.prepare(
    'INSERT OR IGNORE INTO job_answers (job_id, answer, nodes, answered_at) SELECT id, ?, ?, ? FROM jobs WHERE id = ?',
  );
  const question = db.prepare(
    `SELECT j.*, a.answer, a.nodes, a.answered_at FROM jobs j LEFT JOIN job_answers a ON a.job_id = j.id
     WHERE j.id = ? AND j.agent = ?`,
  );
  const insertToken = db.prepare(
    'INSERT INTO agent_tokens (agent, token_hash, created_at) VALUES (?, ?, ?) RETURNING id',
  );
  const tokens = db.prepare(
    `SELECT t.id, t.agent, t.created_at AS createdAt, r.revoked_at AS revokedAt
     FROM agent_tokens t LEFT JOIN token_revocations r ON r.token_id = t.id ORDER BY t.id`,
  );
  // Revoking is an insert, and only for a token that exists and is still alive.
  const revoke = db.prepare(
    'INSERT OR IGNORE INTO token_revocations (token_id, revoked_at) SELECT id, ? FROM agent_tokens WHERE id = ?',
  );
  const agentByHash = db.prepare(
    `SELECT t.agent FROM agent_tokens t
     WHERE t.token_hash = ? AND NOT EXISTS (SELECT 1 FROM token_revocations r WHERE r.token_id = t.id)`,
  );
  const insertClient = db.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)');
  const clientById = db.prepare('SELECT * FROM oauth_clients WHERE id = ?');
  const insertRequest = db.prepare(
    'INSERT INTO oauth_requests (id, client_id, redirect_uri, state, code_challenge, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const requests = `SELECT r.*, c.name AS client_name, d.request_id AS decided, d.agent, d.decided_at, k.issued_at, u.used_at
    FROM oauth_requests r JOIN oauth_clients c ON c.id = r.client_id
    LEFT JOIN oauth_decisions d ON d.request_id = r.id
    LEFT JOIN oauth_codes k ON k.request_id = r.id
    LEFT JOIN oauth_code_uses u ON u.code_hash = k.code_hash`;
  const requestById = db.prepare(`${requests} WHERE r.id = ?`);
  const requestByCode = db.prepare(`${requests} WHERE k.code_hash = ?`);
  const undecided = db.prepare(`${requests} WHERE d.request_id IS NULL ORDER BY r.created_at, r.rowid`);
  // One row each: a second decision, code or use does nothing, and says so.
  const insertDecision = db.prepare('INSERT INTO oauth_decisions (request_id, agent, decided_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  const insertCode = db.prepare('INSERT INTO oauth_codes (request_id, code_hash, issued_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  const insertUse = db.prepare('INSERT INTO oauth_code_uses (code_hash, used_at) VALUES (?, ?) ON CONFLICT DO NOTHING');

  return {
    append(input, agent) {
      const author = parse(agentNameSchema, agent);
      const episode = parse(newEpisodeSchema, input);
      const recordedAt = new Date().toISOString();
      const source = episode.source ?? author;
      const externalId = episode.externalId ?? null;
      const row = insert.get(
        recordedAt,
        episode.occurredAt ? new Date(episode.occurredAt).toISOString() : recordedAt,
        author,
        source,
        episode.kind,
        episode.content,
        episode.metadata ? JSON.stringify(episode.metadata) : null,
        externalId,
      ) as Row | undefined;
      if (row) return { episode: toEpisode(row), created: true };
      // No row came back: the pair already exists, and the stored episode is returned untouched.
      return { episode: toEpisode(byExternalId.get(source, externalId) as Row), created: false };
    },
    list(query) {
      const { after, source, kind, q, limit } = parse(listQuerySchema, query);
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (after !== undefined) {
        where.push('id > ?');
        params.push(after);
      }
      if (source !== undefined) {
        where.push('source = ?');
        params.push(source);
      }
      if (kind !== undefined) {
        where.push('kind = ?');
        params.push(kind);
      }
      if (q !== undefined) {
        // instr and not LIKE: LIKE folds only ASCII case, reads % and _ as wildcards and rejects long patterns.
        where.push('instr(fold(content), fold(?)) > 0');
        params.push(q);
      }
      // Only fixed text goes into the SQL; every value travels as a parameter.
      const sql = `SELECT * FROM episodes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                   ORDER BY id ${after === undefined ? 'DESC' : 'ASC'} LIMIT ?`;
      return (db.prepare(sql).all(...params, Math.min(limit ?? 50, 500)) as Row[]).map(toEpisode);
    },
    get(id) {
      const row = byId.get(id) as Row | undefined;
      return row && toEpisode(row);
    },
    depositsSince(since) {
      return (depositsSince.all(since) as Row[]).map(toEpisode);
    },
    depositsOf(agent) {
      return (depositsOf.all(agent) as Row[]).map(toEpisode);
    },
    createJob(type, agent, input) {
      return toJob(insertJob.get(type, parse(agentNameSchema, agent), input, new Date().toISOString()) as JobRow);
    },
    claimJob(now = new Date()) {
      const claimed = claim.get(now.toISOString(), new Date(now.getTime() + LEASE).toISOString()) as { job_id: number } | undefined;
      return claimed && toJob(jobById.get(claimed.job_id) as JobRow);
    },
    finishJob(id, answer, nodes) {
      if (insertAnswer.run(answer, JSON.stringify(nodes), new Date().toISOString(), id).changes === 1) return 'finished';
      return jobById.get(id) ? 'answered' : 'unknown';
    },
    questionOf(id, agent) {
      const row = question.get(id, agent) as (JobRow & { answer: string | null; nodes: string | null; answered_at: string | null }) | undefined;
      if (!row) return undefined;
      const job = toJob(row);
      return row.answer === null ? { job } : { job, answer: { answer: row.answer, nodes: JSON.parse(row.nodes!), answeredAt: row.answered_at! } };
    },
    createToken(agent) {
      const name = parse(agentNameSchema, agent);
      const token = `sb_${randomBytes(32).toString('base64url')}`;
      const { id } = insertToken.get(name, hashToken(token), new Date().toISOString()) as { id: number };
      return { id, agent: name, token };
    },
    listTokens() {
      return tokens.all().map((row) => ({ ...row }) as TokenInfo);
    },
    revokeToken(id) {
      return revoke.run(new Date().toISOString(), id).changes === 1;
    },
    // Asked of the database on every call: a revocation made by another process counts at once.
    agentForToken(token) {
      return (agentByHash.get(hashToken(token)) as { agent: string } | undefined)?.agent;
    },
    oauth: {
      register(name, redirectUris) {
        const client = { clientId: randomBytes(16).toString('base64url'), name, redirectUris, createdAt: new Date().toISOString() };
        insertClient.run(client.clientId, name, JSON.stringify(redirectUris), client.createdAt);
        return client;
      },
      client(id) {
        const row = clientById.get(id) as { id: string; name: string; redirect_uris: string; created_at: string } | undefined;
        return row && { clientId: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris), createdAt: row.created_at };
      },
      openRequest({ clientId, redirectUri, state, codeChallenge }, now = new Date()) {
        const id = randomBytes(32).toString('base64url');
        insertRequest.run(id, clientId, redirectUri, state, codeChallenge, now.toISOString());
        return this.request(id)!;
      },
      request(id) {
        return toRequest(requestById.get(id) as RequestRow | undefined);
      },
      undecided() {
        return (undecided.all() as RequestRow[]).map((row) => toRequest(row)!);
      },
      decide(id, agent, now = new Date()) {
        return insertDecision.run(id, agent === null ? null : parse(agentNameSchema, agent), now.toISOString()).changes === 1;
      },
      issueCode(requestId, codeHash, now = new Date()) {
        return insertCode.run(requestId, codeHash, now.toISOString()).changes === 1;
      },
      byCode(codeHash) {
        return toRequest(requestByCode.get(codeHash) as RequestRow | undefined);
      },
      useCode(codeHash, now = new Date()) {
        return insertUse.run(codeHash, now.toISOString()).changes === 1;
      },
    },
    close() {
      db.close();
    },
  };
}
