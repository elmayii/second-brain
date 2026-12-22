import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLog, SCHEMA_VERSION } from '../src/log.ts';
import { request, startServer, tempDir } from './helpers.ts';

const MINUTE = 60 * 1000;

const json = (body: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// A Brain with the token of its agent, and one of a source that asks.
async function brainWithAgent(t: TestContext, askWait: number) {
  const s = await startServer({ askWait });
  t.after(s.stop);
  const brain = s.log.createToken('brain').token;
  const claude = s.log.createToken('claude-ai').token;
  const ask = (question: string, as = claude) => request(s.port, { method: 'POST', path: '/api/questions', token: as, ...json({ question }) });
  const claim = (as = brain) => request(s.port, { method: 'POST', path: '/api/jobs/claim', token: as, body: '' });
  const finish = (job: number, answer: string, nodes: string[] = [], as = brain) =>
    request(s.port, { method: 'POST', path: `/api/jobs/${job}/finish`, token: as, ...json({ answer, nodes }) });
  return { ...s, brain, claude, ask, claim, finish };
}

// The agent of the Mac, made up: it claims every few milliseconds and answers each question after `delay`.
function fakeAgent(s: Awaited<ReturnType<typeof brainWithAgent>>, delay = 0) {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const { job } = (await s.claim()).json;
      if (!job) {
        await sleep(20);
        continue;
      }
      await sleep(delay);
      await s.finish(job.id, `Respuesta a: ${job.question}`, ['leaf-1']);
    }
  })();
  return async () => {
    stopped = true;
    await loop;
  };
}

async function connect(t: TestContext, port: number, token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as { text: string }[];
  return { isError: result.isError === true, text: content.text, json: result.isError ? undefined : JSON.parse(content.text) };
}

test('the queue gives the jobs in the order they came, a claimed one again when its time is up, and one answer each', () => {
  const log = openLog(tempDir());
  const t0 = new Date('2026-12-19T10:00:00Z');
  const at = (minutes: number) => new Date(t0.getTime() + minutes * MINUTE);
  const first = log.createJob('question', 'claude-ai', '¿Primera?');
  const second = log.createJob('question', 'chatgpt', '¿Segunda?');
  assert.deepEqual(first, { id: 1, type: 'question', agent: 'claude-ai', question: '¿Primera?', createdAt: first.createdAt });
  assert.equal(log.claimJob(t0)?.id, first.id);
  assert.equal(log.claimJob(t0)?.id, second.id);
  assert.equal(log.claimJob(at(4)), undefined);
  // Five minutes later the first is free again; the second has its answer, and never comes back.
  assert.equal(log.finishJob(second.id, 'Sí', ['n1']), 'finished');
  assert.equal(log.claimJob(at(4.99)), undefined);
  assert.equal(log.claimJob(at(5.01))?.id, first.id);
  assert.equal(log.claimJob(at(10)), undefined);
  assert.equal(log.claimJob(at(20))?.id, first.id);
  assert.equal(log.finishJob(second.id, 'Otra', []), 'answered');
  assert.equal(log.finishJob(99, 'Nadie', []), 'unknown');
  assert.equal(log.finishJob(first.id, 'Al final, sí', ['n2', 'n3']), 'finished');
  assert.equal(log.claimJob(at(60)), undefined);
  // Each source sees its own questions, and only them.
  assert.deepEqual(log.questionOf(second.id, 'chatgpt')?.answer, { answer: 'Sí', nodes: ['n1'], answeredAt: log.questionOf(second.id, 'chatgpt')?.answer?.answeredAt });
  assert.equal(log.questionOf(second.id, 'claude-ai'), undefined);
  assert.equal(log.questionOf(99, 'chatgpt'), undefined);
  log.close();
});

test('the tables of the queue are append-only too', () => {
  const dir = tempDir();
  const log = openLog(dir);
  const job = log.createJob('question', 'claude-ai', '¿Algo?');
  log.claimJob();
  log.finishJob(job.id, 'Esto', []);
  log.close();
  const db = new DatabaseSync(path.join(dir, 'log.db'));
  for (const table of ['jobs', 'job_claims', 'job_answers']) {
    assert.throws(() => db.exec(`UPDATE ${table} SET rowid = rowid`), /append-only/, table);
    assert.throws(() => db.exec(`DELETE FROM ${table}`), /append-only/, table);
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 1);
  }
  db.close();
});

test('a log.db of version 1 opens as the last version, with its episodes and its tokens', () => {
  const dir = tempDir();
  const before = openLog(dir);
  const { episode } = before.append({ kind: 'note', content: 'de antes' }, 'victus');
  const { token } = before.createToken('victus');
  before.close();
  // What a version 1 file is: the three tables of then, and nothing of the queue or of OAuth.
  const db = new DatabaseSync(path.join(dir, 'log.db'));
  db.exec(`DROP TABLE oauth_code_uses; DROP TABLE oauth_codes; DROP TABLE oauth_decisions; DROP TABLE oauth_requests;
    DROP TABLE oauth_clients; DROP TABLE job_answers; DROP TABLE job_claims; DROP TABLE jobs; PRAGMA user_version = 1`);
  db.close();

  const after = openLog(dir);
  assert.deepEqual(after.get(episode.id), episode);
  assert.equal(after.agentForToken(token), 'victus');
  assert.equal(after.createJob('question', 'victus', '¿Ya?').id, 1);
  after.close();
  const reopened = new DatabaseSync(path.join(dir, 'log.db'));
  assert.equal(reopened.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 3);
  reopened.close();
});

test('with no agent claiming work, ask answers at once, and the question waits in the queue', async (t) => {
  const s = await brainWithAgent(t, 30);
  const started = Date.now();
  const res = await s.ask('¿Qué decidí sobre los precios?');
  assert.ok(Date.now() - started < 2000);
  assert.equal(res.status, 200);
  assert.deepEqual([res.json.answered, res.json.job], [false, 1]);
  assert.match(res.json.hint, /not running/);
  const { job } = (await s.claim()).json;
  assert.deepEqual([job.id, job.question, job.agent, job.type], [1, '¿Qué decidí sobre los precios?', 'claude-ai', 'question']);
});

test('with an agent that answers in time, ask gives the answer and the nodes it cites', async (t) => {
  const s = await brainWithAgent(t, 10);
  await s.claim();
  const stop = fakeAgent(s);
  const res = await s.ask('¿Cuánto cobra Mostrador?');
  // Stopped here, before the server: a claim on a closed server would fail the test after it passed.
  await stop();
  assert.deepEqual(res.json, { answered: true, job: 1, answer: 'Respuesta a: ¿Cuánto cobra Mostrador?', nodes: ['leaf-1'] });
});

test('an answer after the wait: ask gives the job, and get_answer gives the answer as soon as it comes', async (t) => {
  const s = await brainWithAgent(t, 0.3);
  await s.claim();
  const pending = await s.ask('¿Larga?');
  assert.deepEqual([pending.json.answered, pending.json.job], [false, 1]);
  assert.match(pending.json.hint, /get_answer/);
  const still = await request(s.port, { path: '/api/questions/1', token: s.claude });
  assert.deepEqual([still.status, still.json.answered], [200, false]);
  const { job } = (await s.claim()).json;
  assert.equal((await s.finish(job.id, 'Por fin', ['n1'])).status, 200);
  const answered = await request(s.port, { path: '/api/questions/1', token: s.claude });
  assert.deepEqual(answered.json, { answered: true, job: 1, answer: 'Por fin', nodes: ['n1'] });
  // A second answer is refused, and the first stays.
  const again = await s.finish(job.id, 'Otra');
  assert.equal(again.status, 409);
  assert.equal((await request(s.port, { path: '/api/questions/1', token: s.claude })).json.answer, 'Por fin');
  assert.equal((await s.finish(42, 'Nadie')).status, 404);
});

test('each source sees only its own questions: another one gets the same as for one that does not exist', async (t) => {
  const s = await brainWithAgent(t, 0.1);
  const chatgpt = s.log.createToken('chatgpt').token;
  await s.ask('¿Mía?');
  const theirs = await request(s.port, { path: '/api/questions/1', token: chatgpt });
  const none = await request(s.port, { path: '/api/questions/2', token: s.claude });
  assert.deepEqual([theirs.status, theirs.text], [404, '{"error":"not found"}']);
  assert.deepEqual([none.status, none.text], [404, '{"error":"not found"}']);
  // Not even brain reads them here: it gets the questions by claiming them.
  assert.equal((await request(s.port, { path: '/api/questions/1', token: s.brain })).status, 404);
  for (const id of ['0', 'abc', '1.5']) assert.equal((await request(s.port, { path: `/api/questions/${id}`, token: s.claude })).status, 404, id);
});

test('only brain claims and finishes: another token is 403, and the routes take only POST', async (t) => {
  const s = await brainWithAgent(t, 0.1);
  await s.ask('¿Quién?');
  assert.equal((await s.claim(s.claude)).status, 403);
  assert.equal((await s.finish(1, 'Yo', [], s.claude)).status, 403);
  // The question is still there for brain.
  assert.equal((await s.claim()).json.job.id, 1);
  assert.equal((await request(s.port, { path: '/api/jobs/claim', token: s.brain })).status, 405);
  assert.equal((await request(s.port, { path: '/api/questions', token: s.claude })).status, 405);
  assert.equal((await request(s.port, { method: 'POST', path: '/api/questions', token: s.claude, ...json({}) })).status, 400);
  assert.equal((await request(s.port, { method: 'POST', path: '/api/questions', token: s.claude, ...json({ question: 'x', agent: 'brain' }) })).status, 400);
  assert.equal((await s.finish(1, '')).status, 400);
  assert.equal((await request(s.port, { method: 'POST', path: '/api/questions', body: '{}' })).status, 401);
});

test('by MCP: ask and get_answer are read-only for any source, and claim_job and finish_job exist only for brain', async (t) => {
  const s = await brainWithAgent(t, 0.3);
  const claude = await connect(t, s.port, s.claude);
  const listed = Object.fromEntries((await claude.listTools()).tools.map((tool) => [tool.name, tool]));
  assert.equal(listed.claim_job, undefined);
  assert.equal(listed.finish_job, undefined);
  assert.equal(listed.ask.annotations?.readOnlyHint, true);
  assert.equal(listed.get_answer.annotations?.readOnlyHint, true);
  assert.deepEqual(Object.keys(listed.ask.inputSchema.properties ?? {}), ['question']);
  assert.deepEqual(Object.keys(listed.get_answer.inputSchema.properties ?? {}), ['job']);
  assert.equal((await call(claude, 'claim_job', {})).isError, true);

  const agent = await connect(t, s.port, s.brain);
  const names = (await agent.listTools()).tools.map((tool) => tool.name);
  assert.ok(names.includes('claim_job') && names.includes('finish_job'));
  assert.equal((await call(agent, 'claim_job', {})).json.job, null);

  const pending = await call(claude, 'ask', { question: '¿Por MCP?' });
  assert.deepEqual([pending.json.answered, pending.json.job], [false, 1]);
  const { job } = (await call(agent, 'claim_job', {})).json;
  assert.equal(job.question, '¿Por MCP?');
  assert.deepEqual((await call(agent, 'finish_job', { job: job.id, answer: 'Así', nodes: ['n1'] })).json, { finished: true });
  assert.equal((await call(agent, 'finish_job', { job: job.id, answer: 'Otra vez', nodes: [] })).isError, true);
  assert.deepEqual((await call(claude, 'get_answer', { job: 1 })).json, { answered: true, job: 1, answer: 'Así', nodes: ['n1'] });
  const other = await connect(t, s.port, s.log.createToken('chatgpt').token);
  const theirs = await call(other, 'get_answer', { job: 1 });
  assert.deepEqual([theirs.isError, theirs.text], [true, 'not found']);
});
