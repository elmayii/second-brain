import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dataDir } from '../src/config.ts';
import { openLog } from '../src/log.ts';
import { tempDir } from './helpers.ts';

const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts');

// The real command, in its own process, always on a temporary data directory.
function cli(dir: string, ...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, SECOND_BRAIN_HOME: dir },
    encoding: 'utf8',
  });
}

test('token create prints only the token, and it works', () => {
  const dir = tempDir();
  const { status, stdout, stderr } = cli(dir, 'token', 'create', 'victus');
  assert.equal(status, 0);
  assert.equal(stderr, '');
  assert.match(stdout, /^sb_[A-Za-z0-9_-]{43}\n$/);
  const log = openLog(dir);
  assert.equal(log.agentForToken(stdout.trim()), 'victus');
  log.close();
});

test('token list shows the row and never the token', () => {
  const dir = tempDir();
  assert.equal(cli(dir, 'token', 'list').stdout, '');
  const token = cli(dir, 'token', 'create', 'victus').stdout.trim();
  const { status, stdout } = cli(dir, 'token', 'list');
  assert.equal(status, 0);
  assert.match(stdout, /^1\tvictus\t\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\t-\n$/);
  assert.ok(!stdout.includes(token));
  cli(dir, 'token', 'revoke', '1');
  assert.match(cli(dir, 'token', 'list').stdout, /^1\tvictus\t\S+Z\t\d{4}-\d{2}-\d{2}T\S+Z\n$/);
});

test('token revoke works once', () => {
  const dir = tempDir();
  const token = cli(dir, 'token', 'create', 'victus').stdout.trim();
  const first = cli(dir, 'token', 'revoke', '1');
  assert.equal(first.status, 0);
  assert.equal(first.stdout, 'revoked 1\n');
  const second = cli(dir, 'token', 'revoke', '1');
  assert.equal(second.status, 1);
  assert.equal(second.stdout, '');
  assert.equal(second.stderr, 'no active token with id 1\n');
  assert.equal(cli(dir, 'token', 'revoke', '7').status, 1);
  const log = openLog(dir);
  assert.equal(log.agentForToken(token), undefined);
  log.close();
});

test('the command works while another process has the log open', () => {
  const dir = tempDir();
  const daemon = openLog(dir); // stands in for the running daemon (Review Focus 3)
  const token = cli(dir, 'token', 'create', 'victus').stdout.trim();
  assert.equal(daemon.agentForToken(token), 'victus');
  assert.equal(cli(dir, 'token', 'revoke', '1').status, 0);
  assert.equal(daemon.agentForToken(token), undefined);
  daemon.close();
});

test('bad input', () => {
  const dir = tempDir();
  const invalid = cli(dir, 'token', 'create', 'Victus');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.notEqual(invalid.stderr, '');
  for (const args of [
    [],
    ['nope'],
    ['token'],
    ['token', 'nope'],
    ['token', 'create'],
    ['token', 'create', 'victus', 'extra'],
    ['token', 'list', 'extra'],
    ['token', 'revoke'],
    ['token', 'revoke', 'abc'],
  ]) {
    const { status, stdout, stderr } = cli(dir, ...args);
    assert.equal(status, 2, args.join(' '));
    assert.equal(stdout, '', args.join(' '));
    assert.match(stderr, /^usage:/, args.join(' '));
  }
  const log = openLog(dir);
  assert.deepEqual(log.listTokens(), []);
  log.close();
});

test('a usage error does not create the data directory', () => {
  const dir = path.join(tempDir(), 'home');
  assert.equal(cli(dir, 'nope').status, 2);
  assert.equal(fs.existsSync(dir), false);
});

test('dataDir', () => {
  const dir = tempDir();
  assert.ok(dataDir({}).endsWith('.second-brain'));
  assert.ok(path.isAbsolute(dataDir({})));
  assert.ok(dataDir({ SECOND_BRAIN_HOME: '' }).endsWith('.second-brain'));
  assert.equal(dataDir({ SECOND_BRAIN_HOME: dir }), dir);
});
