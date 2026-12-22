import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { brainClient } from '../src/brain-client.ts';
import type { Recipe } from '../src/claude.ts';
import { deposit } from '../src/deposits.ts';
import type { Episode } from '../src/log.ts';
import { spoken } from '../src/method.ts';
import { readCursor, saveCursor } from '../src/pass.ts';
import type { Structure } from '../src/projector.ts';
import { readTouched, rewriteSuns, round, sunsDue } from '../src/worker.ts';
import type { Processor } from '../src/worker.ts';
import { facts, fakeBrain, raw, startServer, tempDir, written } from './helpers.ts';

// A round of the worker, with the fake Brain of helpers.ts and a model made here: what arrives in the log is weighed
// against the structure, one episode at a time, and what the model decides is checked and written.

/** A model that answers these operations, the same every time, and keeps what it was handed on each run. */
function answering(...operations: object[]) {
  const runs: Parameters<Processor>[0][] = [];
  const model: Processor = async (run) => (runs.push(run), { operations });
  return Object.assign(model, { runs });
}

/** The day of the quotes of an episode: the local day it was written, as a report says it. */
const dayOf = ({ recordedAt }: Episode) => {
  const when = new Date(recordedAt);
  return spoken(`${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`);
};

/** A Brain with a project, an aspect and a leaf with its report, and a note that an AI deposited after them. */
function setup(t: TestContext, content = 'El plan mensual cuesta 39 euros. Lo decidimos tras mirar a la competencia.') {
  const brain = fakeBrain(t);
  const home = tempDir();
  const old = raw(brain, 'de antes');
  const declare = (node: string, type: string, parent: string, name: string, more: object = {}) =>
    brain.log.append({ kind: 'structure.node', content: name, metadata: { node, type, parent, episodes: [old.id], ...more } }, 'brain');
  declare('mostrador', 'galaxy', 'me', 'Mostrador');
  declare('mostrador/precios', 'group', 'mostrador', 'Precios');
  declare('mostrador/precios/mensual', 'leaf', 'mostrador/precios', 'Plan mensual', { text: 'Cuesta algo al mes', body: '**Sin cerrar.** Falta el precio.' });
  saveCursor(home, brain.log.list({ limit: 1 })[0].id);
  const given = deposit(brain.log, { content, scope: 'mostrador', title: 'Precios', key: 'precios-1' }, 'claude-ai');
  assert.ok(given.deposited);
  return { brain, home, note: given.episode };
}

const lines = (home: string) => facts(home).map(({ at, of, ...fact }) => (assert.equal(of, 'worker'), fact));

test('a deposited note becomes a new leaf, with its report, quotes of the AI on the day of the note and the note as its origin; a quote that the note does not have goes at the second fault', async (t) => {
  const s = setup(t);
  const day = dayOf(s.note);
  const body = `**Conclusión.** El plan mensual cuesta 39 €.\n\n> «El plan mensual cuesta 39 euros.» — la IA, ${day}\n> «cuesta 59 euros» — la IA, ${day}\n\nJunto a [[mostrador/precios/mensual]] y [[no-esta]].`;
  const model = answering({ op: 'leaf', id: 'mostrador/precios/importe', parent: 'mostrador/precios', name: 'Importe', text: '39 € al mes', body, memory: 'decision' });
  assert.deepEqual(await round({ brain: s.brain, model, home: s.home }), { read: 2, news: 1, written: 1, doubts: 0, consumed: true });

  // Asked again once, with what was wrong.
  assert.equal(model.runs.length, 2);
  assert.equal(model.runs[0].episode.id, s.note.id);
  assert.equal(model.runs[0].day, day);
  assert.deepEqual(model.runs[1].again?.faults, [
    `leaf mostrador/precios/importe: nobody said this that day, letter by letter: «cuesta 59 euros» — la IA, ${day}`,
    'leaf mostrador/precios/importe: there is no node for the link [[no-esta]]',
  ]);
  const kept = `**Conclusión.** El plan mensual cuesta 39 €.\n\n> «El plan mensual cuesta 39 euros.» — la IA, ${day}\n\nJunto a [[mostrador/precios/mensual]] y no-esta.`;
  assert.deepEqual(written(s.brain, s.note.id), [
    {
      agent: 'brain',
      source: 'brain',
      kind: 'structure.node',
      content: 'Importe',
      metadata: { node: 'mostrador/precios/importe', type: 'leaf', parent: 'mostrador/precios', episodes: [s.note.id], text: '39 € al mes', body: kept, saidBy: 'ai', memory: 'decision' },
      externalId: `worker:${s.note.id}:1`,
    },
  ]);
  assert.equal(readCursor(s.home), s.note.id + 1);
  // The groups whose sun says something of it.
  assert.deepEqual(readTouched(s.home), { groups: { 'mostrador/precios': [s.note.id], mostrador: [s.note.id] } });
  assert.deepEqual(
    lines(s.home).filter(({ fact }) => fact === 'processed'),
    [{ fact: 'processed', episode: s.note.id, operations: 1, written: 1, faults: 2, removed: 1 }],
  );

  // A quote of the user, or of another day, is not of this note.
  const again = setup(t);
  const other = answering({ op: 'leaf', id: 'mostrador/precios/x', parent: 'mostrador/precios', name: 'X', text: 'x', body: `**Conclusión.** x\n\n> «El plan mensual cuesta 39 euros.» — tú, ${day}\n> «El plan mensual cuesta 39 euros.» — la IA, 1 ene 2020` });
  await round({ brain: again.brain, model: other, home: again.home });
  assert.equal(written(again.brain, again.note.id)[0].metadata!.body, '**Conclusión.** x');
});

test('a note that the model takes for known writes nothing: its reason goes to the record, and the cursor moves on', async (t) => {
  const s = setup(t);
  const model = answering({ op: 'nothing', reason: 'Ya está en mostrador/precios/mensual' });
  await round({ brain: s.brain, model, home: s.home });
  assert.equal(model.runs.length, 1);
  assert.deepEqual(written(s.brain, s.note.id), []);
  assert.equal(readCursor(s.home), s.note.id);
  assert.deepEqual(lines(s.home), [
    { fact: 'started', cursor: s.note.id - 1 },
    { fact: 'nothing', episode: s.note.id, reason: 'Ya está en mostrador/precios/mensual' },
    { fact: 'processed', episode: s.note.id, operations: 1, written: 0, faults: 0, removed: 0 },
    { fact: 'finished', cursor: s.note.id, read: 1, news: 1, written: 0 },
  ]);
  assert.deepEqual(readTouched(s.home), { groups: {} });
});

test('to extend a leaf is a revise with its new report; a new relation is a proposal; what breaks a rule does not go, and is counted', async (t) => {
  const s = setup(t);
  const day = dayOf(s.note);
  const body = `**Conclusión.** Cuesta 39 € al mes.\n\n> «El plan mensual cuesta 39 euros.» — la IA, ${day}`;
  s.brain.log.append({ kind: 'structure.relation', content: 'soporta', metadata: { from: 'mostrador/precios', to: 'mostrador', type: 'soporta' } }, 'brain');
  const model = answering(
    { op: 'extend', id: 'mostrador/precios/mensual', body, text: 'Cuesta 39 € al mes' },
    { op: 'relation', from: 'mostrador/precios/mensual', to: 'mostrador', type: 'resuelve', reason: 'Fija el precio del proyecto' },
    // Already there: not proposed again, and not a fault.
    { op: 'relation', from: 'mostrador/precios', to: 'mostrador', type: 'soporta', reason: 'otra vez' },
    // Not a leaf, a leaf under a leaf, a leaf that is there, and a relation to nothing.
    { op: 'extend', id: 'mostrador/precios', body },
    { op: 'leaf', id: 'mostrador/precios/mensual/mas', parent: 'mostrador/precios/mensual', name: 'Más', text: 'x', body },
    { op: 'leaf', id: 'mostrador/precios/mensual', parent: 'mostrador/precios', name: 'Otra', text: 'x', body },
    { op: 'relation', from: 'mostrador', to: 'nada', type: 'soporta', reason: 'x' },
  );
  await round({ brain: s.brain, model, home: s.home });
  assert.equal(model.runs.length, 2);
  assert.deepEqual(
    written(s.brain, s.note.id + 1).map(({ kind, content, metadata, externalId }) => ({ kind, content, metadata, externalId })),
    [
      { kind: 'structure.revise', content: 'Plan mensual', metadata: { node: 'mostrador/precios/mensual', episodes: [s.note.id], text: 'Cuesta 39 € al mes', body }, externalId: `worker:${s.note.id}:1` },
      { kind: 'structure.relation', content: 'resuelve', metadata: { from: 'mostrador/precios/mensual', to: 'mostrador', type: 'resuelve', reason: 'Fija el precio del proyecto' }, externalId: `worker:${s.note.id}:2` },
    ],
  );
  const { relations } = await s.brain.readStructure();
  assert.ok(relations.some(({ type, status }) => type === 'resuelve' && status === 'proposed'));
  assert.deepEqual(
    lines(s.home).find(({ fact }) => fact === 'processed'),
    { fact: 'processed', episode: s.note.id, operations: 7, written: 2, faults: 4, removed: 0 },
  );
  assert.deepEqual(readTouched(s.home), { groups: { 'mostrador/precios': [s.note.id], mostrador: [s.note.id] } });
});

test('a doubt goes under the tray, which is declared first if it is not there', async (t) => {
  const s = setup(t);
  const model = answering({ op: 'doubt', name: 'Precio dudoso', text: 'No sé de qué plan habla' }, { op: 'doubt', name: 'Precio dudoso' });
  assert.equal((await round({ brain: s.brain, model, home: s.home })).doubts, 2);
  assert.deepEqual(
    written(s.brain, s.note.id).map(({ content, metadata }) => [content, metadata]),
    [
      ['Bandeja de dudas', { node: 'doubts', type: 'group', parent: 'me', episodes: [s.note.id] }],
      ['Precio dudoso', { node: 'doubts/precio-dudoso', type: 'leaf', parent: 'doubts', episodes: [s.note.id], text: 'No sé de qué plan habla', saidBy: 'inferred' }],
      ['Precio dudoso', { node: 'doubts/precio-dudoso-2', type: 'leaf', parent: 'doubts', episodes: [s.note.id], saidBy: 'inferred' }],
    ],
  );
});

test('a round that fails halfway, repeated, writes nothing twice; one that fails before leaves the cursor where it was', async (t) => {
  const s = setup(t);
  const day = dayOf(s.note);
  const body = `**Conclusión.** x\n\n> «El plan mensual cuesta 39 euros.» — la IA, ${day}`;
  const model = answering(
    { op: 'leaf', id: 'mostrador/precios/a', parent: 'mostrador/precios', name: 'A', text: 'a', body },
    { op: 'leaf', id: 'mostrador/precios/b', parent: 'mostrador/precios', name: 'B', text: 'b', body },
  );
  s.brain.writesBeforeFailing = 1;
  await assert.rejects(round({ brain: s.brain, model, home: s.home }), { message: 'the round failed: write' });
  assert.equal(readCursor(s.home), s.note.id - 1);
  s.brain.writesBeforeFailing = Infinity;
  await round({ brain: s.brain, model, home: s.home });
  assert.deepEqual(
    written(s.brain, s.note.id).map(({ externalId }) => externalId),
    [`worker:${s.note.id}:1`, `worker:${s.note.id}:2`],
  );
  assert.deepEqual(
    lines(s.home)
      .filter(({ fact }) => fact === 'wrote')
      .map(({ n, created }) => [n, created]),
    [
      [1, true],
      [1, false],
      [2, true],
    ],
  );

  // The model fails, answers out of its shape, or the structure stays behind: nothing is written.
  for (const [model, code, brain] of [
    [async () => Promise.reject(new Error('caído')), 'model', {}],
    [async () => ({ operations: [{ op: 'borrar' }] }), 'answer', {}],
    [answering(), 'structure-behind', { behind: 5 }],
  ] as const) {
    const other = setup(t);
    Object.assign(other.brain, brain);
    await assert.rejects(round({ brain: other.brain, model, home: other.home, wait: 50 }), { message: `the round failed: ${code}` });
    assert.deepEqual(written(other.brain, other.note.id), []);
    assert.equal(readCursor(other.home), other.note.id - 1);
  }
});

test('with nothing new the model is not called; its own events, the chats and the maps of the extraction are not news, and the cursor goes past them', async (t) => {
  const brain = fakeBrain(t);
  const home = tempDir();
  const none = async () => assert.fail('the model has nothing to look at');
  assert.deepEqual(await round({ brain, model: none, home }), { read: 0, news: 0, written: 0, doubts: 0, consumed: true });
  assert.equal(fs.existsSync(path.join(home, 'cursor')), false);
  for (const kind of ['chat', 'extraction.chats', 'extraction.connectors']) brain.log.append({ source: 'claude', kind, content: 'para-el-metodo' }, 'extractor');
  brain.log.append({ kind: 'structure.node', content: 'G', metadata: { node: 'g', type: 'galaxy', parent: 'me', episodes: [1] } }, 'brain');
  assert.deepEqual(await round({ brain, model: none, home }), { read: 4, news: 0, written: 0, doubts: 0, consumed: true });
  assert.equal(readCursor(home), 4);
  // The same kind from another agent, and another kind of extractor, are news.
  brain.log.append({ kind: 'chat', content: 'de otro' }, 'tester');
  brain.log.append({ kind: 'note', content: 'una nota' }, 'extractor');
  const model = answering({ op: 'nothing', reason: 'nada' });
  await round({ brain, model, home });
  assert.deepEqual(
    model.runs.map(({ episode }) => episode.content),
    ['de otro', 'una nota'],
  );
});

test('the model reads the log, 20 episodes at most and cut, the structure and the search; the episode it gets is cut at 50 000', async (t) => {
  const brain = fakeBrain(t);
  const home = tempDir();
  for (let i = 0; i < 25; i++) raw(brain, 'y'.repeat(2500));
  brain.log.append({ kind: 'structure.node', content: 'Galaxia', metadata: { node: 'g', type: 'galaxy', parent: 'me', episodes: [1] } }, 'brain');
  saveCursor(home, 26);
  raw(brain, 'z'.repeat(60_000));
  let page: Episode[] = [];
  let structure: Structure | undefined;
  let found: unknown;
  let given: Episode | undefined;
  await round({
    brain,
    home,
    model: async ({ episode, read }) => {
      given = episode;
      page = await read.readEpisodes({ after: 2, limit: 100 });
      structure = await read.readStructure();
      found = await read.search('galaxia');
      return { operations: [] };
    },
  });
  assert.deepEqual(
    page.map((episode) => episode.id),
    Array.from({ length: 20 }, (_, i) => i + 3),
  );
  assert.ok(page.every((episode) => episode.content.endsWith('… [cut: 2000 of 2500 characters]')));
  assert.deepEqual(structure, await brain.readStructure());
  assert.deepEqual(found, { nodes: [{ id: 'g', type: 'galaxy', name: 'Galaxia', path: [], score: 1 }] });
  assert.equal(given?.content, `${'z'.repeat(50_000)}… [cut: 50000 of 60000 characters]`);
});

test('the record says what happened with ids, codes and counts, and never a content', async (t) => {
  const secret = 'contenido-que-no-sale';
  const s = setup(t, secret);
  const failing = (model: Processor) => round({ brain: s.brain, model, home: s.home }).then(() => '', (error: Error) => error.message);
  assert.equal(await failing(async ({ episode }) => Promise.reject(new Error(episode.content))), 'the round failed: model');
  s.brain.writesBeforeFailing = 0;
  assert.equal(await failing(answering({ op: 'doubt', name: secret })), 'the round failed: write');
  s.brain.writesBeforeFailing = Infinity;
  assert.equal(await failing(answering({ op: 'leaf', id: 'mostrador/precios/s', parent: 'mostrador/precios', name: secret, text: secret, body: `**Conclusión.** ${secret}` })), '');
  const text = fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8');
  assert.ok(!text.includes(secret));
  assert.deepEqual(
    lines(s.home).map(({ fact, code }) => (code ? `${fact} ${code}` : fact)),
    ['started', 'failed model', 'started', 'failed write', 'started', 'wrote', 'processed', 'finished'],
  );
});

test('the suns of the touched groups are written again once a day, from the bottom up, with what the children say, and the list is emptied', async (t) => {
  const s = setup(t);
  const day = dayOf(s.note);
  const body = `**Conclusión.** x\n\n> «El plan mensual cuesta 39 euros.» — la IA, ${day}`;
  await round({ brain: s.brain, model: answering({ op: 'leaf', id: 'mostrador/precios/importe', parent: 'mostrador/precios', name: 'Importe', text: '39', body }), home: s.home });
  const now = new Date();
  assert.equal(sunsDue(s.home, now), true);
  const asked: Recipe[] = [];
  const run = async (recipe: Recipe) => {
    asked.push(recipe);
    const { write } = JSON.parse(recipe.prompt.split('To write:\n')[1]);
    const links = write.children.map(({ id }: { id: string }) => `[[${id}]]`).join(' y ');
    // The aspect quotes what its leaf says; the project forgets its child the first time.
    const quote = write.id === 'mostrador/precios' ? `\n\n> «El plan mensual cuesta 39 euros.» — la IA, ${day}` : '';
    const first = write.id === 'mostrador' && !write.faults;
    return { texts: [{ id: write.id, idea: `La idea de ${write.id}`, body: `**Idea central.** ${first ? 'Sin enlaces' : links}${quote}` }] };
  };
  const note = (fact: Record<string, unknown>) => fs.appendFileSync(path.join(s.home, 'suns.jsonl'), `${JSON.stringify(fact)}\n`);
  await rewriteSuns({ brain: s.brain, run, home: s.home, note, now });

  const prompts = asked.map(({ prompt }) => JSON.parse(prompt.split('To write:\n')[1]).write);
  assert.deepEqual(
    prompts.map(({ id, faults }) => [id, faults !== undefined]),
    [
      ['mostrador/precios', false],
      ['mostrador', false],
      ['mostrador', true],
    ],
  );
  assert.equal(asked[0].name, 'method-suns');
  // The project reads the sun that its aspect has now.
  assert.equal(prompts[1].children[0].idea, 'La idea de mostrador/precios');
  assert.deepEqual(
    written(s.brain, s.note.id + 1).map(({ metadata, externalId }) => [metadata, externalId]),
    [
      [
        { node: 'mostrador/precios', episodes: [s.note.id], idea: 'La idea de mostrador/precios', body: `**Idea central.** [[mostrador/precios/mensual]] y [[mostrador/precios/importe]]\n\n> «El plan mensual cuesta 39 euros.» — la IA, ${day}` },
        `worker:sun:${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}:mostrador/precios`,
      ],
      [{ node: 'mostrador', episodes: [s.note.id], idea: 'La idea de mostrador', body: '**Idea central.** [[mostrador/precios]]' }, expect(now, 'mostrador')],
    ],
  );
  assert.deepEqual(readTouched(s.home).groups, {});
  assert.equal(sunsDue(s.home, now), false);
});

const expect = (now: Date, id: string) => `worker:sun:${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}:${id}`;

test('over MCP the round reads and writes the real server with the token of brain, and no message carries the token', async (t) => {
  let structure: Structure | undefined;
  const s = await startServer({ structure: async () => structure, search: async () => [] });
  t.after(s.stop);
  const { token } = s.log.createToken('brain');
  const env = { SECOND_BRAIN_URL: `http://127.0.0.1:${s.port}/mcp`, SECOND_BRAIN_AGENT_TOKEN: token };
  const from = s.log.append({ kind: 'note', content: 'contenido-en-bruto' }, 'tester').episode;
  const home = tempDir();
  const open = (env: NodeJS.ProcessEnv) => {
    const brain = brainClient(env);
    t.after(() => brain.close());
    return brain;
  };

  // Without neo4j the structure is unavailable, and the round fails before the model.
  const model = answering({ op: 'doubt', name: 'Bruto' });
  await assert.rejects(round({ brain: open(env), home, model }), { message: 'the round failed: read-structure' });
  structure = { cursor: from.id, nodes: [{ id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [] }], relations: [], unplaced: [] };
  await round({ brain: open(env), home, model });
  assert.deepEqual(model.runs[0].episode, from);
  const mine = s.log.list({ after: from.id }).filter(({ agent }) => agent === 'brain');
  assert.deepEqual(
    mine.map(({ source, externalId }) => [source, externalId]),
    [
      ['brain', `worker:${from.id}:0`],
      ['brain', `worker:${from.id}:1`],
    ],
  );
  // Past its own events too.
  assert.equal(readCursor(home), from.id + 2);

  // A token the server does not know, and a server that is not there: the token is in no message. Of an HTTP error,
  // only its code.
  for (const [wrong, url, why] of [
    [`${token}x`, env.SECOND_BRAIN_URL, 'the Brain answered HTTP 401'],
    [token, 'http://127.0.0.1:9/mcp', 'the Brain does not answer: fetch failed'],
  ]) {
    const failed: Error = await round({ brain: open({ SECOND_BRAIN_URL: url, SECOND_BRAIN_AGENT_TOKEN: wrong }), home, model }).then(
      () => assert.fail('the round did not fail'),
      (error) => error,
    );
    assert.equal(failed.message, 'the round failed: read-episodes');
    assert.equal((failed.cause as Error).message, why);
    const said = [failed.message, (failed.cause as Error).message, fs.readFileSync(path.join(home, 'agent.jsonl'), 'utf8')].join('\n');
    assert.ok(!said.includes(token), said);
  }
});

test('without SECOND_BRAIN_AGENT_TOKEN, or with it empty, the client fails and names the variable', () => {
  for (const env of [{}, { SECOND_BRAIN_AGENT_TOKEN: '' }]) {
    assert.throws(() => brainClient(env), { message: 'SECOND_BRAIN_AGENT_TOKEN is not set' });
  }
});
