import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { brainClient } from '../src/brain-client.ts';
import { claudeAnswerer } from '../src/claude.ts';
import type { SearchHit, Structure } from '../src/projector.ts';
import { readWorkerConfig, spentToday, work } from '../src/worker.ts';
import type { Answerer, Processor } from '../src/worker.ts';
import { fakeClaude } from './fake-claude.ts';
import type { Script } from './fake-claude.ts';
import { gone, request, startServer, tempDir } from './helpers.ts';

const STRUCTURE: Structure = {
  cursor: 9,
  nodes: [
    { id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [] },
    { id: 'mostrador', type: 'galaxy', name: 'Mostrador', parent: 'me', episodes: [1] },
    { id: 'leaf-1', type: 'leaf', name: 'Precios', parent: 'mostrador', episodes: [1] },
  ],
  relations: [],
  unplaced: [],
};
const HIT: SearchHit = { id: 'leaf-1', type: 'leaf', name: 'Precios', path: ['Tú', 'Mostrador'], score: 1.2 };
const READS = ['mcp__brain__search', 'mcp__brain__read_structure', 'mcp__brain__read_episodes'];

/** A model that searches, opens a node and answers, citing it and one that is not there. */
const walking = (answer = 'Cobra 39 € al mes.', cost = 0): Script => ({
  start: { tools: [...READS, 'StructuredOutput'] },
  reads: [
    ['search', '{"q":"precios"}'],
    ['read_structure', '{"node":"leaf-1"}'],
  ],
  result: { structured_output: { answer, nodes: ['leaf-1', 'ghost'] }, total_cost_usd: cost },
});

const facts = (home: string): Record<string, any>[] =>
  fs.existsSync(path.join(home, 'agent.jsonl'))
    ? fs.readFileSync(path.join(home, 'agent.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    : [];

async function until(what: string, done: () => boolean | Promise<boolean>, ms = 10_000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(25)) if (await done()) return;
  assert.fail(`${what} did not happen`);
}

/** A Brain with a structure and a search, the worker of the Mac in front of it, and a source that asks. */
async function setup(t: TestContext, opts: { script?: Script; answer?: Answerer; model?: Processor; config?: object; lock?: number; notes?: string[] } = {}) {
  const searched: [string, number][] = [];
  const read: (string | undefined)[] = [];
  const s = await startServer({
    askWait: 20,
    structure: async (node) => (read.push(node), STRUCTURE),
    search: async (q, limit) => (searched.push([q, limit]), [HIT]),
  });
  t.after(s.stop);
  // Notes of an AI that arrived before the worker started.
  const notes = (opts.notes ?? []).map((content) => s.log.append({ kind: 'note', content }, 'claude-ai').episode.id);
  const home = tempDir();
  if (opts.config) fs.writeFileSync(path.join(home, 'worker.json'), JSON.stringify(opts.config));
  if (opts.lock) fs.writeFileSync(path.join(home, 'sleep.lock'), `${opts.lock}\n`);
  const claude = fakeClaude(tempDir(), opts.script ?? walking());
  const env = {
    SECOND_BRAIN_URL: `http://127.0.0.1:${s.port}/mcp`,
    SECOND_BRAIN_AGENT_TOKEN: s.log.createToken('brain').token,
    SECOND_BRAIN_AGENT_HOME: home,
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    HOME: home,
    PATH: '/usr/bin:/bin',
    TMPDIR: tempDir(),
    USER: 'ana',
  };
  const source = s.log.createToken('claude-ai').token;
  const brain = brainClient(env);
  const stop = new AbortController();
  // What arrives is processed by a model made here: what it was given is kept.
  const processed: number[] = [];
  const model: Processor = opts.model ?? (async ({ episode }) => (processed.push(episode.id), { operations: [{ op: 'nothing', reason: 'nada' }] }));
  const run = async () => assert.fail('no sun is due');
  const running = work({ brain, answer: opts.answer ?? claudeAnswerer(env), model, run, home, signal: stop.signal, every: 50 });
  t.after(async () => {
    stop.abort();
    await running;
    await brain.close();
  });
  // The server takes the agent as running once it has asked for work.
  await until('the first claim', () => facts(home).some(({ fact }) => fact === 'worker-started'));
  await sleep(100);
  const ask = async (question: string) =>
    (await request(s.port, { method: 'POST', path: '/api/questions', token: source, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question }) })).json;
  return { ...s, home, claude, searched, read, ask, source, processed, notes };
}

test('a model that searches, opens a node and answers: ask gets its answer, and a cited node that is not there goes', async (t) => {
  const s = await setup(t);
  const answer = await s.ask('¿Cuánto cobra Mostrador?');
  assert.deepEqual(answer, { answered: true, job: 1, answer: 'Cobra 39 € al mes.', nodes: ['leaf-1'] });
  // It went through the Brain: search with its default, then the node, then the check of the citations.
  assert.deepEqual(s.searched, [['precios', 10]]);
  assert.deepEqual(s.read, ['leaf-1', undefined]);
  // The prompt is the question, and the record says counts, never what was asked or answered.
  const [launch] = s.claude.launches();
  assert.ok(JSON.stringify(launch.messages).includes('¿Cuánto cobra Mostrador?'));
  const record = fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8');
  assert.ok(!record.includes('Cuánto') && !record.includes('Cobra'));
  const answered = facts(s.home).find(({ fact }) => fact === 'job-answered');
  assert.deepEqual({ ...answered, at: undefined }, { at: undefined, of: 'worker', fact: 'job-answered', job: 1, nodes: 1, dropped: 1 });
});

test('the model that answers only reads: another tool is denied, and a Claude Code that declares one is cut', async (t) => {
  const s = await setup(t, { script: { ...walking(), uses: [['mcp__brain__write_event', { kind: 'note', content: 'x' }]] } });
  assert.equal((await s.ask('¿Escribes?')).answered, true);
  assert.ok(facts(s.home).some(({ fact, tool, by }) => fact === 'denied' && tool === 'mcp__brain__write_event' && by === 'hook'));
  const launched = facts(s.home).find(({ fact }) => fact === 'launched');
  assert.deepEqual(launched?.tools, [...READS, 'StructuredOutput']);

  const cut = await setup(t, { script: { ...walking(), start: { tools: [...READS, 'mcp__brain__write_event', 'StructuredOutput'] } } });
  const refused = await cut.ask('¿Y ahora?');
  assert.equal(refused.answered, true);
  assert.match(refused.answer, /could not answer/);
  assert.ok(facts(cut.home).some(({ fact, reason }) => fact === 'cut' && /mcp__brain__write_event/.test(reason)));

  // Another MCP server, with whatever tools it has, is cut too.
  const other = { name: 'otro', status: 'connected', source: 'user' } as const;
  const withServer = await setup(t, { script: { ...walking(), start: { tools: [...READS, 'StructuredOutput'], mcp_servers: [{ name: 'brain', status: 'connected', source: 'sdk' }, other] } } });
  assert.match((await withServer.ask('¿Con otro?')).answer, /could not answer/);
  assert.ok(facts(withServer.home).some(({ fact, reason }) => fact === 'cut' && /the MCP server otro/.test(reason)));
});

test('a question that fails twice gets an answer with the reason, and does not go back to the queue', async (t) => {
  const s = await setup(t, { script: { exitCode: 1 } });
  const answer = await s.ask('¿Fallas?');
  assert.equal(answer.answered, true);
  assert.match(answer.answer, /could not answer this question: Claude Code failed: /);
  assert.deepEqual(answer.nodes, []);
  assert.equal(s.claude.launches().length, 2);
  assert.deepEqual(
    facts(s.home).filter(({ fact }) => fact === 'job-failed').map(({ job, attempt }) => [job, attempt]),
    [
      [1, 1],
      [1, 2],
    ],
  );
  await sleep(300);
  assert.equal(s.claude.launches().length, 2);
});

test("with a daily limit of 0.01 and a run of 0.02, the next question gets the limit without the model; without a limit, never", async (t) => {
  const s = await setup(t, { script: walking('Primera', 0.02), config: { dailyBudgetUsd: 0.01 } });
  assert.equal((await s.ask('¿Una?')).answer, 'Primera');
  const limited = await s.ask('¿Dos?');
  assert.match(limited.answer, /limit/);
  assert.deepEqual(limited.nodes, []);
  assert.equal(s.claude.launches().length, 1);
  assert.ok(facts(s.home).some(({ fact, job }) => fact === 'budget-reached' && job === 2));
  assert.equal(spentToday(s.home), 0.02);

  const free = await setup(t, { script: walking('Libre', 0.02), config: { dailyBudgetUsd: null } });
  for (const question of ['¿Una?', '¿Dos?', '¿Tres?']) assert.equal((await free.ask(question)).answer, 'Libre');
  assert.equal(free.claude.launches().length, 3);
});

test('two questions at once with concurrency 2, one after the other with 1; a change of worker.json counts at the next turn', async (t) => {
  let now = 0;
  let most = 0;
  const answer: Answerer = async ({ question }) => {
    most = Math.max(most, ++now);
    await sleep(200);
    now -= 1;
    return { answer: `Sí: ${question}`, nodes: [] };
  };
  const s = await setup(t, { answer, config: { concurrency: 2 } });
  const both = () => [s.log.createJob('question', 'claude-ai', 'a'), s.log.createJob('question', 'claude-ai', 'b')];
  const answered = (ids: number[]) => ids.every((id) => s.log.questionOf(id, 'claude-ai')?.answer);
  const first = both().map(({ id }) => id);
  await until('two answers', () => answered(first));
  assert.equal(most, 2);

  fs.writeFileSync(path.join(s.home, 'worker.json'), JSON.stringify({ concurrency: 1 }));
  await sleep(150);
  most = 0;
  const second = both().map(({ id }) => id);
  await until('two more answers', () => answered(second));
  assert.equal(most, 1);
});

test('worker.json: each value within its limits or its default, and one out of them is ignored and said once', (t) => {
  const home = tempDir();
  const file = path.join(home, 'worker.json');
  assert.deepEqual(readWorkerConfig(home), { config: { concurrency: 2, notesEveryMinutes: 5, dailyBudgetUsd: null }, ignored: [] });
  fs.writeFileSync(file, JSON.stringify({ concurrency: 4, notesEveryMinutes: 1440, dailyBudgetUsd: 0 }));
  assert.deepEqual(readWorkerConfig(home).config, { concurrency: 4, notesEveryMinutes: 1440, dailyBudgetUsd: 0 });
  fs.writeFileSync(file, JSON.stringify({ concurrency: 5, notesEveryMinutes: 0, dailyBudgetUsd: -1 }));
  assert.deepEqual(readWorkerConfig(home), {
    config: { concurrency: 2, notesEveryMinutes: 5, dailyBudgetUsd: null },
    ignored: ['concurrency', 'notesEveryMinutes', 'dailyBudgetUsd'],
  });
  fs.writeFileSync(file, '{ roto');
  assert.deepEqual(readWorkerConfig(home).ignored, ['worker.json']);
});

test('a value out of its limits in worker.json is said once in the record, and the worker goes on with its default', async (t) => {
  const s = await setup(t, { config: { concurrency: 9 } });
  assert.equal((await s.ask('¿Sigues?')).answered, true);
  await sleep(200);
  assert.deepEqual(
    facts(s.home)
      .filter(({ fact }) => fact === 'config-ignored')
      .map(({ fields }) => fields),
    [['concurrency']],
  );
});

test('what was spent today is what the worker spent today: not other runs, and not yesterday', () => {
  const home = tempDir();
  const now = new Date('2026-12-19T15:00:00');
  const at = (when: string) => new Date(when).toISOString();
  const lines = [
    { at: at('2026-12-19T09:00:00'), of: 'worker', fact: 'answered', costUsd: 0.25 },
    { at: at('2026-12-19T10:00:00'), of: 'worker', fact: 'answered', costUsd: 0.5 },
    { at: at('2026-12-19T11:00:00'), fact: 'answered', costUsd: 7 },
    { at: at('2026-12-18T23:00:00'), of: 'worker', fact: 'answered', costUsd: 3 },
    { at: at('2026-12-19T12:00:00'), of: 'worker', fact: 'launched' },
  ];
  fs.writeFileSync(path.join(home, 'agent.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  assert.equal(spentToday(home, now), 0.75);
  assert.equal(spentToday(tempDir(), now), 0);
});

test('while a sleep holds sleep.lock with a process that runs, what arrives waits, but a question is answered; with one that is gone, it is processed at the start', async (t) => {
  const s = await setup(t, { lock: process.pid, notes: ['una nota'] });
  assert.equal((await s.ask('¿Mientras duermes?')).answered, true);
  assert.deepEqual(s.processed, []);
  assert.ok(facts(s.home).some(({ fact }) => fact === 'sleep-running'));
  assert.ok(!facts(s.home).some(({ fact }) => fact === 'started'));

  const other = await setup(t, { lock: gone(), notes: ['una nota'] });
  await until('the first round', () => facts(other.home).some(({ fact }) => fact === 'finished'));
  assert.deepEqual(other.processed, other.notes);
  assert.equal(fs.readFileSync(path.join(other.home, 'cursor'), 'utf8').trim(), String(other.notes[0]));
  assert.ok(facts(other.home).some(({ fact, reason }) => fact === 'nothing' && reason === 'nada'));
});
