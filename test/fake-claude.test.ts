import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fakeClaude } from './fake-claude.ts';
import { tempDir } from './helpers.ts';

// The fake Claude Code itself. A test that fails must not leave it behind: what waits for ever has a limit. In a file of
// its own, so that its minute goes by while the other files run.

test('a script with together that never gets together ends by itself, at the minute', { timeout: 90_000 }, async (t) => {
  const claude = fakeClaude(tempDir(), { together: 2, result: {} });
  const started = performance.now();
  const child = spawn(claude.path, [], { cwd: tempDir(), stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  // Its turn starts with the message of the user, and then it waits for a second launch that never comes. Its input stays
  // open: nothing else ends it.
  child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'a' } })}\n`);
  await exited;
  const seconds = (performance.now() - started) / 1_000;
  assert.ok(seconds >= 59 && seconds < 75, `it ended at ${seconds} s`);
  assert.equal(claude.launches().length, 1);
});
