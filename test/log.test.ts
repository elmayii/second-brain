import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openLog, ValidationError } from '../src/log.ts';
import type { Episode, Log } from '../src/log.ts';
import { occurredAtAccepted, occurredAtRejected, tempDir } from './helpers.ts';

test('append returns the stored episode with defaults', () => {
  const log = openLog(tempDir());
  const { episode, created } = log.append({ kind: 'note', content: 'hola' }, 'victus');
  assert.equal(created, true);
  assert.equal(episode.id, 1);
  assert.equal(episode.agent, 'victus');
  assert.equal(episode.source, 'victus'); // no source: it is the agent
  assert.equal(episode.kind, 'note');
  assert.equal(episode.content, 'hola');
  assert.equal(episode.occurredAt, episode.recordedAt);
  assert.match(episode.recordedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(episode.metadata, null);
  assert.equal(episode.externalId, null);
  log.close();
});

test('an explicit source is kept and the agent is still recorded', () => {
  const log = openLog(tempDir());
  const { episode } = log.append({ source: 'jira', kind: 'event', content: 'x' }, 'supervisor');
  assert.equal(episode.source, 'jira');
  assert.equal(episode.agent, 'supervisor');
  log.close();
});

test('source is free text, only without the letters A-Z', () => {
  const log = openLog(tempDir());
  const { episode } = log.append({ source: 'correo de Él', kind: 'note', content: 'x' }, 'victus');
  assert.equal(episode.source, 'correo de Él');
  log.close();
});

test('ids grow', () => {
  const log = openLog(tempDir());
  assert.equal(log.append({ kind: 'note', content: 'a' }, 'victus').episode.id, 1);
  assert.equal(log.append({ kind: 'note', content: 'b' }, 'victus').episode.id, 2);
  log.close();
});

test('metadata round-trips', () => {
  const log = openLog(tempDir());
  const metadata = { a: [1, { b: 'x' }] };
  const { episode } = log.append({ kind: 'note', content: 'x', metadata }, 'victus');
  assert.deepEqual(episode.metadata, metadata);
  log.close();
});

test('occurredAt with offset is stored in UTC', () => {
  const log = openLog(tempDir());
  const { episode } = log.append(
    { kind: 'note', content: 'x', occurredAt: '2026-12-01T10:00:00+02:00' },
    'victus',
  );
  assert.equal(episode.occurredAt, '2026-12-01T08:00:00.000Z');
  assert.notEqual(episode.recordedAt, episode.occurredAt);
  log.close();
});

test('occurredAt takes seconds and a zone written Z or ±hh:mm', () => {
  const log = openLog(tempDir());
  for (const [occurredAt, utc] of occurredAtAccepted) {
    assert.equal(log.append({ kind: 'note', content: 'x', occurredAt }, 'victus').episode.occurredAt, utc, occurredAt);
  }
  for (const occurredAt of occurredAtRejected) {
    assert.throws(() => log.append({ kind: 'note', content: 'x', occurredAt }, 'victus'), ValidationError, occurredAt);
  }
  assert.equal(log.list({}).length, occurredAtAccepted.length); // a rejected value stores nothing
  log.close();
});

test('same (source, externalId) returns the existing episode untouched', () => {
  const log = openLog(tempDir());
  const a = log.append({ source: 'jira', kind: 'event', content: 'v1', externalId: 'X-1' }, 'supervisor');
  const b = log.append({ source: 'jira', kind: 'event', content: 'v2', externalId: 'X-1' }, 'victus');
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.deepEqual(b.episode, a.episode); // content is still 'v1' and agent 'supervisor'
  assert.equal(b.episode.content, 'v1');
  assert.equal(b.episode.agent, 'supervisor');
  log.close();
});

test('same externalId in another source is a new episode', () => {
  const log = openLog(tempDir());
  const a = log.append({ source: 'jira', kind: 'event', content: 'x', externalId: 'X-1' }, 'supervisor');
  const b = log.append({ source: 'github', kind: 'event', content: 'x', externalId: 'X-1' }, 'supervisor');
  assert.equal(b.created, true);
  assert.notEqual(b.episode.id, a.episode.id);
  log.close();
});

test('idempotency uses the effective source', () => {
  const log = openLog(tempDir());
  const a = log.append({ kind: 'note', content: 'x', externalId: 'e1' }, 'victus');
  const b = log.append({ kind: 'note', content: 'y', externalId: 'e1' }, 'victus');
  assert.equal(b.created, false);
  assert.equal(b.episode.id, a.episode.id);
  // Another agent has another default source, so the same externalId does not collide.
  const c = log.append({ kind: 'note', content: 'x', externalId: 'e1' }, 'other');
  assert.equal(c.created, true);
  assert.equal(c.episode.source, 'other');
  // Naming the first agent as the source is the same pair again.
  const d = log.append({ source: 'victus', kind: 'note', content: 'x', externalId: 'e1' }, 'other');
  assert.equal(d.created, false);
  assert.equal(d.episode.id, a.episode.id);
  log.close();
});

test('episodes without externalId never collide', () => {
  const log = openLog(tempDir());
  const a = log.append({ kind: 'note', content: 'x' }, 'victus');
  const b = log.append({ kind: 'note', content: 'x' }, 'victus');
  assert.equal(b.created, true);
  assert.notEqual(b.episode.id, a.episode.id);
  log.close();
});

test('rejects invalid input', () => {
  const log = openLog(tempDir());
  for (const bad of [
    {},
    { content: 'x' },
    { kind: 'note' },
    { kind: 'note', content: '' },
    { kind: '', content: 'x' },
    { source: 'Manual', kind: 'note', content: 'x' }, // uppercase
    { source: '', kind: 'note', content: 'x' },
    { kind: 'note', content: 'x', occurredAt: 'ayer' },
    { kind: 'note', content: 'x', occurredAt: '2026-12-01T10:00:00' }, // no zone
    { kind: 'note', content: 'x', metadata: [1] },
    { kind: 'note', content: 'x', externalId: '' },
    { kind: 'note', content: 'x', extra: 1 }, // unknown field
    { kind: 'note', content: 'x', agent: 'root' }, // the client never sets the author
    { kind: 'note', content: 'x', source: null }, // an optional field is left out, never null
    { kind: 'note', content: 'x', occurredAt: null },
    { kind: 'note', content: 'x', metadata: null },
    { kind: 'note', content: 'x', externalId: null },
    { kind: 'note', content: 'é'.repeat(524_289) }, // 1 MiB + 2 bytes in UTF-8
    null,
    'note',
  ]) {
    assert.throws(() => log.append(bad, 'victus'), ValidationError, JSON.stringify(bad)?.slice(0, 80));
  }
  assert.equal(log.append({ kind: 'note', content: 'a'.repeat(1_048_576) }, 'victus').created, true);
  log.close();
});

test('a validation error says which field is wrong', () => {
  const log = openLog(tempDir());
  assert.throws(() => log.append({ content: 'x' }, 'victus'), /kind/);
  log.close();
});

test('rejects an invalid agent name', () => {
  const log = openLog(tempDir());
  for (const agent of ['Victus', '', 'a b', '-a', 'x'.repeat(64)]) {
    assert.throws(() => log.append({ kind: 'note', content: 'x' }, agent), ValidationError, agent);
  }
  assert.equal(log.append({ kind: 'note', content: 'x' }, 'x'.repeat(63)).created, true);
  assert.equal(log.append({ kind: 'note', content: 'x' }, 'claude-code:mac_1').created, true);
  log.close();
});

test('UPDATE and DELETE by direct SQL are rejected on every table', () => {
  const dir = tempDir();
  const log = openLog(dir);
  log.append({ kind: 'note', content: 'x' }, 'victus');
  log.close();
  const db = new DatabaseSync(path.join(dir, 'log.db'));
  db.exec("INSERT INTO agent_tokens (agent, token_hash, created_at) VALUES ('a', 'h', 't')");
  db.exec("INSERT INTO token_revocations (token_id, revoked_at) VALUES (1, 't')");
  for (const table of ['episodes', 'agent_tokens', 'token_revocations']) {
    assert.throws(() => db.exec(`UPDATE ${table} SET rowid = rowid`), /append-only/);
    assert.throws(() => db.exec(`DELETE FROM ${table}`), /append-only/);
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 1);
  }
  db.close();
});

test('reopening keeps the data and the schema version', () => {
  const dir = tempDir();
  const first = openLog(dir);
  const a = first.append({ kind: 'note', content: 'x', externalId: 'e1' }, 'victus');
  first.close();
  const second = openLog(dir);
  const b = second.append({ kind: 'note', content: 'y', externalId: 'e1' }, 'victus');
  assert.equal(b.created, false);
  assert.deepEqual(b.episode, a.episode);
  assert.equal(second.append({ kind: 'note', content: 'z' }, 'victus').episode.id, 2);
  second.close();
  const db = new DatabaseSync(path.join(dir, 'log.db'));
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
  assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  db.close();
});

test('openLog creates the data directory', () => {
  const dir = path.join(tempDir(), 'nested', 'home');
  openLog(dir).close();
  assert.ok(fs.existsSync(path.join(dir, 'log.db')));
});

test('refuses a database from a newer version', () => {
  const dir = tempDir();
  const file = path.join(dir, 'log.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 4');
  db.close();
  const before = fs.readFileSync(file);
  assert.throws(() => openLog(dir), /newer version/);
  // Review Focus 6: the file of a newer version is left exactly as it was.
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(dir), ['log.db']);
});

// Five episodes, all written by the agent 'tester'. Their ids are 1 to 5, in this order.
function fixture(): Log {
  const log = openLog(tempDir());
  for (const episode of [
    { source: 'manual', kind: 'note', content: 'Compra pan' },
    { source: 'jira', kind: 'event', content: 'Ticket 100% listo' },
    { source: 'manual', kind: 'event', content: 'reunión con mamá' },
    { source: 'jira', kind: 'note', content: 'a_b' },
    { source: 'manual', kind: 'note', content: 'axb' },
  ]) {
    log.append(episode, 'tester');
  }
  return log;
}

const ids = (episodes: Episode[]) => episodes.map((episode) => episode.id);

test('no cursor: newest first, limit 50 by default', () => {
  const log = fixture();
  assert.deepEqual(ids(log.list({})), [5, 4, 3, 2, 1]);
  log.close();
});

test('after: ascending ids greater than the cursor', () => {
  const log = fixture();
  assert.deepEqual(ids(log.list({ after: 2 })), [3, 4, 5]);
  assert.deepEqual(ids(log.list({ after: 0 })), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids(log.list({ after: 5 })), []);
  log.close();
});

test('after combines with filters and limit', () => {
  const log = fixture();
  assert.deepEqual(ids(log.list({ after: 1, source: 'jira', limit: 1 })), [2]);
  assert.deepEqual(ids(log.list({ after: 1, kind: 'note', q: 'B' })), [4, 5]);
  log.close();
});

test('source and kind are exact filters', () => {
  const log = fixture();
  assert.deepEqual(ids(log.list({ source: 'jira' })), [4, 2]);
  assert.deepEqual(ids(log.list({ kind: 'note' })), [5, 4, 1]);
  assert.deepEqual(ids(log.list({ source: 'manual', kind: 'note' })), [5, 1]);
  assert.deepEqual(ids(log.list({ source: 'jir' })), []);
  log.close();
});

test('q is case-insensitive, also for non-ASCII', () => {
  const log = fixture();
  assert.deepEqual(ids(log.list({ q: 'COMPRA' })), [1]);
  assert.deepEqual(ids(log.list({ q: 'MAMÁ' })), [3]);
  assert.deepEqual(ids(log.list({ q: 'nope' })), []);
  log.close();
});

test('q treats % and _ literally', () => {
  const log = fixture();
  assert.deepEqual(ids(log.list({ q: '100%' })), [2]);
  assert.deepEqual(ids(log.list({ q: '%' })), [2]);
  assert.deepEqual(ids(log.list({ q: 'a_b' })), [4]); // never [5]: _ is not a wildcard
  assert.deepEqual(ids(log.list({ q: '_' })), [4]);
  log.append({ kind: 'note', content: 'C:\\temp' }, 'tester');
  assert.deepEqual(ids(log.list({ q: '\\' })), [6]);
  assert.deepEqual(ids(log.list({ q: 'c:\\T' })), [6]);
  log.close();
});

test('a very long q is a search with no match, not an error', () => {
  const log = fixture();
  assert.deepEqual(log.list({ q: 'a'.repeat(60_000) }), []);
  log.close();
});

test('limit is clamped to 500 and must be >= 1', () => {
  const log = openLog(tempDir());
  for (let i = 0; i < 501; i++) log.append({ kind: 'note', content: 'x' }, 'tester');
  assert.equal(log.list({ limit: 1000 }).length, 500);
  assert.equal(log.list({ limit: 500 }).length, 500);
  assert.equal(log.list({ after: 0, limit: 1000 }).length, 500);
  assert.deepEqual(ids(log.list({ limit: 2 })), [501, 500]);
  assert.equal(log.list({}).length, 50);
  assert.equal(log.list({})[0]?.id, 501);
  for (const limit of [0, -1, 1.5, 'x']) {
    assert.throws(() => log.list({ limit }), ValidationError, String(limit));
  }
  log.close();
});

test('rejects an invalid cursor', () => {
  const log = fixture();
  for (const after of [-1, 1.5, 'x']) {
    assert.throws(() => log.list({ after }), ValidationError, String(after));
  }
  for (const query of [{ source: '' }, { kind: '' }, { q: '' }, null, 'x']) {
    assert.throws(() => log.list(query), ValidationError, JSON.stringify(query));
  }
  log.close();
});

test('null is an error in every query field, after and limit too', () => {
  const log = fixture();
  // Turned away as a null, each one: Number(null) is 0, which after would take for a cursor and limit would
  // refuse only by its minimum.
  for (const field of ['after', 'source', 'kind', 'q', 'limit']) {
    assert.throws(
      () => log.list({ [field]: null }),
      (err) => err instanceof ValidationError && /received null/.test(err.message),
      field,
    );
  }
  log.close();
});

test('query values arrive as strings from HTTP', () => {
  const log = fixture();
  assert.deepEqual(ids(log.list({ after: '2', limit: '2' })), [3, 4]);
  log.close();
});

test('unknown query fields are rejected', () => {
  const log = fixture();
  assert.throws(() => log.list({ foo: 1 }), ValidationError);
  assert.throws(() => log.list({ agent: 'tester' }), ValidationError);
  log.close();
});

test('get returns one episode or undefined', () => {
  const log = fixture();
  assert.equal(log.get(3)?.content, 'reunión con mamá');
  assert.equal(log.get(99), undefined);
  assert.deepEqual(log.list({ limit: 1 })[0], log.get(5));
  log.close();
});

test('listed episodes carry the agent', () => {
  const log = fixture();
  assert.equal(log.list({})[0]?.agent, 'tester');
  assert.deepEqual(log.list({ after: 4 }), [
    {
      id: 5,
      recordedAt: log.get(5)?.recordedAt,
      occurredAt: log.get(5)?.occurredAt,
      agent: 'tester',
      source: 'manual',
      kind: 'note',
      content: 'axb',
      metadata: null,
      externalId: null,
    },
  ]);
  log.close();
});
