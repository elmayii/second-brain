import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openLog, ValidationError } from '../src/log.ts';
import { tempDir } from './helpers.ts';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test('createToken returns a new random token each time', () => {
  const log = openLog(tempDir());
  const a = log.createToken('victus');
  const b = log.createToken('victus');
  assert.match(a.token, /^sb_[A-Za-z0-9_-]{43}$/);
  assert.match(b.token, /^sb_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.token, b.token);
  assert.deepEqual([a.id, b.id], [1, 2]);
  assert.deepEqual([a.agent, b.agent], ['victus', 'victus']);
  log.close();
});

test('agentForToken resolves a live token', () => {
  const log = openLog(tempDir());
  const other = openLog(tempDir());
  assert.equal(log.agentForToken(log.createToken('victus').token), 'victus');
  assert.equal(log.agentForToken(log.createToken('claude-code').token), 'claude-code');
  assert.equal(log.agentForToken(''), undefined);
  assert.equal(log.agentForToken('sb_nope'), undefined);
  assert.equal(log.agentForToken(other.createToken('victus').token), undefined);
  other.close();
  log.close();
});

test('the database holds only the SHA-256 of the token', () => {
  const dir = tempDir();
  const log = openLog(dir);
  const { token } = log.createToken('victus');
  log.close();
  const db = new DatabaseSync(path.join(dir, 'log.db'));
  const row = db.prepare('SELECT * FROM agent_tokens').get() as Record<string, unknown>;
  assert.equal(row.token_hash, createHash('sha256').update(token).digest('hex'));
  assert.ok(!JSON.stringify(row).includes(token));
  db.close();
  // Not in any file of the data directory either, whatever SQLite keeps next to log.db.
  for (const name of fs.readdirSync(dir)) {
    assert.ok(!fs.readFileSync(path.join(dir, name)).includes(token), name);
  }
  // The hash is not a way in: presenting it as a token resolves to nobody.
  const reopened = openLog(dir);
  assert.equal(reopened.agentForToken(String(row.token_hash)), undefined);
  reopened.close();
});

test('revokeToken kills that token only', () => {
  const log = openLog(tempDir());
  const first = log.createToken('victus');
  const second = log.createToken('victus');
  assert.equal(log.revokeToken(first.id), true);
  assert.equal(log.agentForToken(first.token), undefined);
  assert.equal(log.agentForToken(second.token), 'victus');
  assert.equal(log.revokeToken(first.id), false);
  assert.equal(log.revokeToken(999), false);
  log.close();
});

test('a revocation made through another connection is seen at once', () => {
  const dir = tempDir();
  const a = openLog(dir);
  const b = openLog(dir);
  const { id, token } = a.createToken('victus');
  assert.equal(b.agentForToken(token), 'victus');
  a.revokeToken(id);
  assert.equal(b.agentForToken(token), undefined); // no in-memory cache (Review Focus 3)
  a.close();
  b.close();
});

test('listTokens never exposes the token', () => {
  const log = openLog(tempDir());
  assert.deepEqual(log.listTokens(), []);
  const first = log.createToken('victus');
  const second = log.createToken('claude-code');
  let tokens = log.listTokens();
  assert.deepEqual(
    tokens.map((t) => Object.keys(t)),
    [
      ['id', 'agent', 'createdAt', 'revokedAt'],
      ['id', 'agent', 'createdAt', 'revokedAt'],
    ],
  );
  assert.deepEqual(
    tokens.map((t) => [t.id, t.agent, t.revokedAt]),
    [
      [1, 'victus', null],
      [2, 'claude-code', null],
    ],
  );
  assert.match(tokens[0].createdAt, ISO);
  log.revokeToken(second.id);
  tokens = log.listTokens();
  assert.equal(tokens[0].revokedAt, null);
  assert.match(tokens[1].revokedAt ?? '', ISO);
  const dump = JSON.stringify(tokens);
  for (const { token } of [first, second]) {
    assert.ok(!dump.includes(token));
    assert.ok(!dump.includes(createHash('sha256').update(token).digest('hex')));
  }
  log.close();
});

test('tokens and revocations survive a reopen', () => {
  const dir = tempDir();
  const first = openLog(dir);
  const live = first.createToken('victus');
  const dead = first.createToken('victus');
  first.revokeToken(dead.id);
  first.close();
  const second = openLog(dir);
  assert.equal(second.agentForToken(live.token), 'victus');
  assert.equal(second.agentForToken(dead.token), undefined);
  assert.equal(second.listTokens().length, 2);
  assert.equal(second.createToken('victus').id, 3);
  second.close();
});

test('rejects invalid agent names', () => {
  const log = openLog(tempDir());
  for (const agent of ['Victus', '', 'a b', '-a', 'x'.repeat(64)]) {
    assert.throws(() => log.createToken(agent), ValidationError, agent);
  }
  assert.deepEqual(log.listTokens(), []);
  log.close();
});
