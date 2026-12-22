import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { objection } from '../src/claude.ts';
import type { Recipe } from '../src/claude.ts';
import { method, readProjects } from '../src/method.ts';
import { record } from '../src/pass.ts';
import { round } from '../src/worker.ts';
import { chatIn, facts, fakeBrain, tempDir, written } from './helpers.ts';

// The method of docs/METODO.md, with a Brain and a model made here: from the whole chats to projects, reports and suns.
// Every chat is made up. What the model answers is written by each test, and what it was asked is looked at.

const START = '2026-03-05T22:00:00.000Z';
const DAY = '4 mar 2026';
const concluded = (more = '') => `**Conclusión.** La tienda cobra antes.${more}`;

type Answers = Record<string, (prompt: string) => any>;

// A shop with an aspect, a branch and its leaves, and some errands that are no project.
const READ = {
  data: [
    { what: 'Cobra por adelantado', who: 'tú', day: '2026-03-04', episode: 1, quote: 'si no pagan antes, no lo preparo' },
    { what: 'Una de cada cinco vuelve', who: 'la IA', day: '2026-03-04', episode: 1, quote: 'uno de cada cinco pedidos vuelve' },
    { what: 'Envía los lunes', who: 'tú', day: '2026-03-04', episode: 2, quote: 'los envíos salen los lunes' },
  ],
  traits: [{ trait: 'Decide por problemas y soluciones', episodes: [1, 2] }],
};
const group = (id: string, parent: string, name: string) => ({ id, type: 'group', parent, name, saidBy: 'inferred', data: [] });
const leaf = (id: string, parent: string, name: string, data: number[]) => ({ id, type: 'leaf', parent, name, text: `${name}, en una frase`, saidBy: 'user', memory: 'decision', data });
const EMPTY = { nodes: [], changes: [], moves: [], invalidations: [], relations: [], doubts: [] };
const TREE = {
  ...EMPTY,
  // A child before its parent: the code puts them in order.
  nodes: [
    leaf('tienda/pedidos/cobro', 'tienda/pedidos', 'Cobro', [1, 2]),
    group('tienda/tecnica', 'tienda', 'Parte técnica'),
    group('tienda/pedidos', 'tienda/tecnica', 'Pedidos'),
    leaf('tienda/pedidos/envio', 'tienda/pedidos', 'Envío', [3]),
  ],
  relations: [{ from: 'tienda/pedidos/cobro', to: 'tienda/pedidos/envio', type: 'va antes de', reason: 'Sin cobro no hay envío' }],
  doubts: [{ name: '¿Quién reparte?', text: 'No se dijo', data: [3] }],
};
const ERRANDS = {
  read: { data: [{ what: 'Renovar el carné', who: 'tú', day: '2026-03-04', episode: 3, quote: 'tengo que renovar el carné' }], traits: [] },
  tree: { ...EMPTY, nodes: [leaf('tramites/carne', 'tramites', 'Carné', [1])] },
};
/** The ids that a call for reports or for suns asks for, and the ids of the children of each one. */
const asked = (prompt: string): { id: string; children?: { id: string }[] }[] =>
  prompt
    .split('\n')
    .filter((line) => line.startsWith('{"write":'))
    .map((line) => JSON.parse(line).write);
const sun = ({ id, children = [] }: ReturnType<typeof asked>[number]) => ({ id, idea: `La idea de ${id}`, body: `**Idea central.** Todo va junto: ${children.map((child) => `[[${child.id}]]`).join(' y ')}.` });
const isShop = (prompt: string) => prompt.includes('"id":"tienda"');

const ANSWERS: Answers = {
  'method-projects': () => ({
    projects: [
      { id: 'tienda', name: 'Tienda', project: true, chats: [1, 2] },
      { id: 'tramites', name: 'Trámites', project: false, chats: [3] },
    ],
  }),
  'method-read': (prompt) => (isShop(prompt) ? READ : ERRANDS.read),
  'method-tree': (prompt) => (isShop(prompt) ? TREE : ERRANDS.tree),
  'method-reports': (prompt) => ({ texts: asked(prompt).map(({ id }) => ({ id, body: concluded() })) }),
  'method-suns': (prompt) => ({ texts: asked(prompt).map(sun) }),
  'method-relations': () => ({ relations: [{ from: 'tienda', to: 'tramites', type: 'depende de', reason: 'El carné hace falta para repartir' }] }),
};

function setup(t: TestContext, answers: Answers = {}) {
  const brain = fakeBrain(t);
  const home = tempDir();
  chatIn(brain, 'chat-1', 'Cobros de la tienda', 'si no pagan antes, no lo preparo', 'Tiene sentido: uno de cada cinco pedidos vuelve');
  chatIn(brain, 'chat-2', 'Envíos de la tienda', 'los envíos salen los lunes');
  chatIn(brain, 'chat-3', 'El carné', 'tengo que renovar el carné');
  chatIn(brain, 'chat-4', 'Una prueba', 'hola');
  const given = { ...ANSWERS, ...answers };
  const calls: Recipe[] = [];
  const said: string[] = [];
  const file = path.join(home, 'projects.json');
  return {
    brain,
    home,
    calls,
    said,
    given,
    phases: () => calls.map(({ name }) => name.replace('method-', '')),
    prompts: (phase: string) => calls.filter(({ name }) => name === `method-${phase}`).map(({ prompt }) => prompt),
    file,
    projects: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    approve: (change: (list: any) => void = () => {}) => {
      const list = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(list);
      fs.writeFileSync(file, JSON.stringify({ ...list, approved: true }));
    },
    method: (more: Partial<Parameters<typeof method>[0]> = {}) =>
      method({
        run: async (recipe) => {
          calls.push(recipe);
          return given[recipe.name](recipe.prompt);
        },
        brain,
        home,
        start: START,
        until: Infinity,
        note: record(home),
        say: (line) => said.push(line),
        wait: 50,
        ...more,
      }),
    /** The same in a new sleep, which empties work/. */
    next() {
      fs.rmSync(path.join(home, 'work'), { recursive: true });
      return this.method({ start: '2026-03-06T22:00:00.000Z' });
    },
    events: () => written(brain).map(({ kind, content, metadata, externalId }) => ({ kind, content, metadata: metadata as Record<string, any>, externalId })),
    node: async (id: string) => (await brain.readStructure('me')).nodes.find((node) => node.id === id) as Record<string, any> | undefined,
  };
}

/** One that is approved already, as it was proposed. */
async function approved(t: TestContext, answers: Answers = {}) {
  const s = setup(t, answers);
  await s.method();
  s.approve();
  s.calls.length = 0;
  return s;
}

test('the first launch proposes the projects, declares nothing and waits for the user, and so does the next one until they are approved', async (t) => {
  const s = setup(t);
  assert.equal((await s.method()).ending, 'waiting-projects');
  assert.deepEqual(s.phases(), ['projects']);
  // What tells a chat apart, and how it begins: not the whole chat.
  assert.ok(s.prompts('projects')[0].includes('Cobros de la tienda') && s.prompts('projects')[0].includes('si no pagan antes'));
  assert.ok(!s.prompts('projects')[0].includes('uno de cada cinco'));
  assert.deepEqual(s.projects(), {
    approved: false,
    projects: [
      { id: 'tienda', name: 'Tienda', project: true, chats: ['chat-1', 'chat-2'] },
      { id: 'tramites', name: 'Trámites', project: false, chats: ['chat-3'] },
    ],
    none: ['chat-4'],
    titles: { 'chat-1': 'Cobros de la tienda', 'chat-2': 'Envíos de la tienda', 'chat-3': 'El carné', 'chat-4': 'Una prueba' },
  });
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  assert.equal((await s.method()).ending, 'waiting-projects');
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.events(), []);
});

test('approved, each project is read, ordered and written in the order of the user, every leaf with its report and every group with its sun', async (t) => {
  const s = await approved(t);
  const { ending, ...counts } = await s.method();
  assert.equal(ending, undefined);
  // Pedidos, then Parte técnica, then Tienda: from the bottom up. The errands have one leaf, and no aspect is asked for.
  assert.deepEqual(s.phases(), ['read', 'tree', 'reports', 'suns', 'suns', 'suns', 'read', 'tree', 'reports', 'suns', 'relations']);
  assert.deepEqual(counts, { projects: 2, failed: 0, events: 13, nodes: 9, doubts: 1, calls: 11 });
  const node = (id: string, type: string, parent: string, episodes: number[], more: object) => ({ node: id, type, parent, episodes, ...more });
  const inferred = { saidBy: 'inferred' };
  const ofSun = (id: string, ...children: string[]) => ({ idea: `La idea de ${id}`, body: sun({ id, children: children.map((child) => ({ id: child })) }).body });
  const ofLeaf = (name: string) => ({ text: `${name}, en una frase`, body: concluded(), saidBy: 'user', memory: 'decision' });
  const events = s.events();
  assert.deepEqual(
    events.map(({ kind, content, metadata }) => [kind, content, metadata]),
    [
      ['structure.node', 'Tienda', node('tienda', 'galaxy', 'me', [1], ofSun('tienda', 'tienda/tecnica'))],
      ['structure.node', 'Parte técnica', node('tienda/tecnica', 'group', 'tienda', [1, 2], { ...ofSun('tienda/tecnica', 'tienda/pedidos'), ...inferred })],
      ['structure.node', 'Pedidos', node('tienda/pedidos', 'group', 'tienda/tecnica', [1, 2], { ...ofSun('tienda/pedidos', 'tienda/pedidos/cobro', 'tienda/pedidos/envio'), ...inferred })],
      ['structure.node', 'Cobro', node('tienda/pedidos/cobro', 'leaf', 'tienda/pedidos', [1], ofLeaf('Cobro'))],
      ['structure.node', 'Envío', node('tienda/pedidos/envio', 'leaf', 'tienda/pedidos', [2], ofLeaf('Envío'))],
      ['structure.relation', 'va antes de', TREE.relations[0]],
      ['structure.node', 'Bandeja de dudas', node('doubts', 'group', 'me', [2], {})],
      ['structure.node', '¿Quién reparte?', node('doubts/tienda/quien-reparte', 'leaf', 'doubts', [2], { text: 'No se dijo', ...inferred })],
      // The last one says which chats were read, when all the rest is in the log.
      ['structure.revise', 'Tienda', { node: 'tienda', episodes: [1, 2] }],
      ['structure.node', 'Trámites', node('tramites', 'galaxy', 'me', [3], ofSun('tramites', 'tramites/carne'))],
      ['structure.node', 'Carné', node('tramites/carne', 'leaf', 'tramites', [3], ofLeaf('Carné'))],
      ['structure.revise', 'Trámites', { node: 'tramites', episodes: [3] }],
      ['structure.relation', 'depende de', { from: 'tienda', to: 'tramites', type: 'depende de', reason: 'El carné hace falta para repartir' }],
    ],
  );
  assert.equal(new Set(events.map(({ externalId }) => externalId)).size, events.length);
  assert.ok(events.every(({ externalId }) => externalId!.startsWith(`method:${START}:`)));
  // What each phase gets: the data of the first one, the whole chats for the reports, and the traits for the last sun.
  assert.ok(s.prompts('tree')[0].includes('Cobra por adelantado'));
  assert.ok(s.prompts('reports')[0].includes('Tiene sentido: uno de cada cinco pedidos vuelve') && s.prompts('reports')[0].includes(DAY));
  assert.deepEqual(s.prompts('suns').map((prompt) => prompt.includes('Decide por problemas')), [false, false, true, false]);
  // Launched again with nothing new, there is nothing to ask.
  s.calls.length = 0;
  assert.equal((await s.method()).ending, undefined);
  assert.deepEqual(s.phases(), []);
  // Ids, codes and counts.
  const lines = fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8');
  for (const part of ['ienda', 'ámites', 'obro', 'onclusi', 'carn', 'chat-']) assert.ok(!lines.includes(part), part);
});

test('the user changes the list before it is approved: another order, another name, a chat that moves and a project that is out', async (t) => {
  const s = setup(t);
  await s.method();
  s.approve((list) => {
    list.projects = [{ ...list.projects[0], name: 'Mi tienda', chats: ['chat-1'] }];
    list.none = ['chat-2', 'chat-3', 'chat-4'];
  });
  s.given['method-read'] = () => ({ data: READ.data.slice(0, 1), traits: [] });
  s.given['method-tree'] = () => ({ ...EMPTY, nodes: [leaf('tienda/cobro', 'tienda', 'Cobro', [1])] });
  assert.equal((await s.method()).projects, 1);
  assert.ok(!s.prompts('read')[0].includes('los envíos salen'));
  assert.deepEqual([(await s.node('tienda'))!.name, await s.node('tramites')], ['Mi tienda', undefined]);
  // One project: there is nothing to relate.
  assert.ok(!s.phases().includes('relations'));
});

test('a project that only gets another name is written again with it, without a call', async (t) => {
  const s = await approved(t);
  await s.method();
  const [before, old] = [s.events().length, (await s.node('tienda'))!];
  s.calls.length = 0;
  s.approve((list) => (list.projects[0].name = 'Mi tienda'));
  await s.next();
  assert.deepEqual(s.events().slice(before).map(({ kind, content }) => [kind, content]), [['structure.revise', 'Mi tienda']]);
  assert.deepEqual(await s.node('tienda'), { ...old, name: 'Mi tienda' });
  assert.deepEqual(s.phases(), ['relations']);
});

test('a list that is not one stops the method before any call, and says what to do', async (t) => {
  const s = setup(t);
  const project = { id: 'a', name: 'A', project: true, chats: [] };
  for (const list of ['no es json', '[]', JSON.stringify({ approved: true, projects: [project, project], none: [], titles: {} }), JSON.stringify({ approved: true, projects: [{ ...project, id: 'me' }], none: [], titles: {} })]) {
    fs.writeFileSync(s.file, list);
    await assert.rejects(s.method(), { message: 'projects.json is not the list of the projects: delete it, and the next sleep proposes them again' }, list);
  }
  assert.deepEqual(s.calls, []);
  assert.equal(readProjects(tempDir()), undefined);
});

test('every chat of a project goes whole through the reading, in parts, and one that does not fit is cut between its messages', async (t) => {
  const s = setup(t);
  const long = Array.from({ length: 9 }, (_, i) => `mensaje-${i} ${String(i).repeat(300)} fin-${i}`);
  const episode = chatIn(s.brain, 'chat-1', 'Cobros de la tienda', ...long, 'x'.repeat(1_500));
  s.given['method-projects'] = () => ({ projects: [{ id: 'tienda', name: 'Tienda', project: true, chats: [episode, 2] }] });
  await s.method();
  s.approve();
  s.given['method-read'] = () => ({ data: [], traits: [] });
  await s.method({ maxCall: 1_000 });
  const read = s.prompts('read').filter(isShop);
  for (const text of [...long, 'los envíos salen los lunes']) assert.equal(read.filter((prompt) => prompt.includes(text)).length, 1, text);
  assert.equal(read.join('').match(/x{20,}/g)!.join('').length, 1_500);
  // The text of the chats, and a head for each one.
  for (const prompt of read) assert.ok(prompt.slice(prompt.indexOf('=== ')).length < 1_300, String(prompt.length));
  // Nothing was found: the project is there, its chats are read, and there is no more to ask.
  assert.deepEqual(s.events().filter(({ metadata }) => metadata.node === 'tienda').map(({ kind }) => kind), ['structure.node', 'structure.revise']);
});

test('a datum whose quote nobody said goes on without it, and one of a chat that is not there does not go', async (t) => {
  const data = [{ ...READ.data[0], quote: 'si no pagan antes, no lo preparó' }, { ...READ.data[1], who: 'tú' }, READ.data[2], { ...READ.data[0], episode: 4 }];
  const s = await approved(t, { 'method-read': (prompt) => (isShop(prompt) ? { ...READ, data } : ERRANDS.read) });
  await s.method();
  const given = s
    .prompts('tree')[0]
    .split('\n')
    .filter((line) => line.startsWith('{"datum":'))
    .map((line) => JSON.parse(line));
  assert.deepEqual(given.map(({ datum, quote }) => [datum, quote]), [[1, undefined], [2, undefined], [3, 'los envíos salen los lunes']]);
});

// What section 7 of docs/METODO.md checks in a text: it is asked again once, only for what is wrong, and what is still
// wrong does not go.
const wrong: [what: string, body: string, kept: string | undefined][] = [
  ['a quote with one letter changed', concluded(`\n\n> «si no pagan antes, no lo preparó» — tú, ${DAY}\n\nSigue`), concluded('\n\nSigue')],
  ['a quote of the other one', concluded(`\n\n> «si no pagan antes, no lo preparo» — la IA, ${DAY}`), concluded()],
  ['a quote of another day', concluded('\n\n> «si no pagan antes, no lo preparo» — tú, 5 mar 2026'), concluded()],
  ['a quote inside a sentence, changed', concluded(' Como dijiste: «lo preparo siempre» — tú, 4 mar 2026. Y sigue.'), concluded(' Como dijiste: . Y sigue.')],
  ['a quote without who said it', concluded('\n\n> si no pagan antes, no lo preparo'), concluded()],
  ['a link to nowhere', concluded(' Mira [[tienda/otra]].'), concluded(' Mira tienda/otra.')],
  ['a report without its word', 'La tienda cobra antes.', undefined],
  ['an empty report', '', undefined],
];
for (const [what, body, kept] of wrong) {
  test(`${what} is asked again once, and does not go if it is still there`, async (t) => {
    const bad = (prompt: string) => ({ texts: asked(prompt).map(({ id }) => ({ id, body: id === 'tienda/pedidos/cobro' ? body : concluded() })) });
    const s = await approved(t, { 'method-reports': bad });
    await s.method();
    const [first, second] = s.prompts('reports').filter(isShop);
    assert.deepEqual(asked(first).map(({ id }) => id), ['tienda/pedidos/cobro', 'tienda/pedidos/envio']);
    // Only the one that is wrong, with what it said and why it does not go.
    assert.deepEqual(asked(second).map(({ id }) => id), ['tienda/pedidos/cobro']);
    assert.ok(second.includes('"faults":["'), second);
    const node = (await s.node('tienda/pedidos/cobro'))!;
    assert.equal(node.body, kept);
    assert.equal((await s.node('tienda/pedidos/envio'))!.body, concluded());
    assert.equal(facts(s.home).find(({ fact }) => fact === 'project').removed, what.startsWith('a quote') ? 1 : 0);

    // Put right the second time, it goes.
    const good = await approved(t, { 'method-reports': (prompt) => (prompt.includes('"faults"') ? ANSWERS['method-reports'](prompt) : bad(prompt)) });
    await good.method();
    assert.equal((await good.node('tienda/pedidos/cobro'))!.body, concluded());
  });
}

test('a quote that was said, and a link to a node that is there, go as they came', async (t) => {
  const body = concluded(`\n\n> «si no pagan antes, no lo preparo» — tú, ${DAY}\n\n> «uno de cada cinco pedidos vuelve» — la IA, ${DAY}\n\nMira [[tienda/pedidos/envio]].`);
  const s = await approved(t, { 'method-reports': (prompt) => ({ texts: asked(prompt).map(({ id }) => ({ id, body })) }) });
  await s.method();
  assert.equal((await s.node('tienda/pedidos/cobro'))!.body, body);
  assert.equal(s.prompts('reports').filter(isShop).length, 1);
  const { quotes, removed } = facts(s.home).find(({ fact }) => fact === 'project');
  assert.deepEqual([quotes, removed], [4, 0]);
});

test('a sun starts with its words and links all its children: asked again, the links that are missing are added, and one without its words does not go', async (t) => {
  const s = await approved(t, {
    'method-suns': (prompt) => ({
      texts: asked(prompt).flatMap((target) => {
        if (target.id === 'tienda/pedidos') return [{ ...sun(target), body: '**Idea central.** Solo [[tienda/pedidos/cobro]].' }];
        if (target.id === 'tienda/tecnica') return [{ ...sun(target), body: 'Sin sus palabras [[tienda/pedidos]].' }];
        // And one that is never there.
        return target.id === 'tienda' ? [] : [sun(target)];
      }),
    }),
  });
  await s.method();
  assert.equal(s.prompts('suns').filter(isShop).length, 6);
  assert.equal((await s.node('tienda/pedidos'))!.body, '**Idea central.** Solo [[tienda/pedidos/cobro]].\n\nTambién: [[tienda/pedidos/envio]].');
  assert.deepEqual([(await s.node('tienda/tecnica'))!.body, (await s.node('tienda/tecnica'))!.idea], [undefined, 'La idea de tienda/tecnica']);
  assert.equal((await s.node('tienda'))!.body, undefined);
  const project = facts(s.home).find(({ fact }) => fact === 'project');
  assert.deepEqual([project.empty, project.faults], [2, 3]);
});

test('a tree that breaks a rule is asked again once, whole, and what is still wrong does not go', async (t) => {
  const aspects = Array.from({ length: 8 }, (_, i) => [group(`tienda/a${i}`, 'tienda', `Aspecto ${i}`), leaf(`tienda/a${i}/h`, `tienda/a${i}`, `Hoja ${i}`, [1])]).flat();
  const cases: [nodes: object[], fault: string, kept: string[]][] = [
    [aspects, '8 aspects', aspects.slice(0, 14).map(({ id }) => id)],
    [[...TREE.nodes, leaf('tienda/sola', 'tienda/no-esta', 'Sola', [1])], 'tienda/no-esta', TREE.nodes.map(({ id }) => id)],
    [[...TREE.nodes, leaf('tienda/hija', 'tienda/pedidos/cobro', 'Hija de una hoja', [1])], 'tienda/pedidos/cobro', TREE.nodes.map(({ id }) => id)],
    [[...TREE.nodes, leaf('otra/hoja', 'tienda/pedidos', 'De otro', [1])], 'otra/hoja', TREE.nodes.map(({ id }) => id)],
    [[...TREE.nodes, leaf('tienda/sin-dato', 'tienda/pedidos', 'Sin dato', [9])], 'tienda/sin-dato', TREE.nodes.map(({ id }) => id)],
    [[...TREE.nodes, group('tienda/vacio', 'tienda', 'Vacío')], 'tienda/vacio', TREE.nodes.map(({ id }) => id)],
  ];
  for (const [nodes, fault, kept] of cases) {
    const s = await approved(t, { 'method-tree': (prompt) => (isShop(prompt) ? { ...EMPTY, nodes } : ERRANDS.tree) });
    await s.method();
    const [, again] = s.prompts('tree').filter(isShop);
    assert.ok(again?.slice(again.indexOf('faults')).includes(fault), fault);
    const placed = (await s.brain.readStructure()).nodes.map(({ id }) => id as string).filter((id) => id.startsWith('tienda/') || id.startsWith('otra'));
    assert.deepEqual(placed.sort(), kept.sort(), fault);
    // Nothing that went was left without a place.
    assert.deepEqual((await s.brain.readStructure()).unplaced, []);
  }
  // What is not a project may have more than seven.
  const s = await approved(t, {
    'method-tree': (prompt) => (isShop(prompt) ? TREE : { ...EMPTY, nodes: aspects.map((node) => ({ ...node, id: node.id.replace('tienda', 'tramites'), parent: node.parent.replace('tienda', 'tramites') })) }),
  });
  await s.method();
  assert.equal((await s.brain.readStructure()).nodes.filter(({ parent }) => parent === 'tramites').length, 8);
});

test('cut between two calls and launched again, no call that has an answer is made again, and nothing is written twice', async (t) => {
  const s = await approved(t);
  let left = 4;
  const limited = async (recipe: Recipe) => {
    if (left-- <= 0) throw new Error('se acabó el plan');
    s.calls.push(recipe);
    return s.given[recipe.name](recipe.prompt);
  };
  // The shop stops at its second sun, and the errands at their first call: two in a row.
  assert.deepEqual((await s.method({ run: limited })).ending, 'method-failed');
  assert.deepEqual(s.phases(), ['read', 'tree', 'reports', 'suns']);
  // A project goes to the log when it is whole.
  assert.deepEqual(s.events(), []);
  assert.deepEqual(s.said, ['project 1: the method failed: model: se acabó el plan', 'project 2: the method failed: model: se acabó el plan']);
  assert.equal(fs.statSync(path.join(s.home, 'work')).mode & 0o777, 0o700);

  s.calls.length = 0;
  assert.equal((await s.method()).ending, undefined);
  assert.deepEqual(s.phases(), ['suns', 'suns', 'read', 'tree', 'reports', 'suns', 'relations']);
  assert.equal(s.events().length, 13);
});

test('cut while it writes, the next launch writes what is missing of that project, without a call for it', async (t) => {
  const s = await approved(t);
  s.brain.writesBeforeFailing = 4;
  assert.equal((await s.method()).ending, 'method-failed');
  assert.equal(s.events().length, 4);
  s.brain.writesBeforeFailing = Infinity;
  s.calls.length = 0;
  assert.equal((await s.method()).ending, undefined);
  assert.ok(!s.calls.some(({ prompt }) => isShop(prompt) && !prompt.includes('"id":"tramites"')));
  assert.equal(s.events().length, 13);
  assert.equal(new Set(s.events().map(({ externalId }) => externalId)).size, 13);
});

test('a project that fails leaves nothing of its own in the log, the next one goes on, and the relations wait for all of them', async (t) => {
  const s = await approved(t, {
    'method-suns': (prompt) => {
      if (isShop(prompt)) throw new Error('el modelo se cayó');
      return ANSWERS['method-suns'](prompt);
    },
  });
  const { ending, projects, failed } = await s.method();
  assert.deepEqual([ending, projects, failed], [undefined, 1, 1]);
  assert.ok(s.events().length > 0 && s.events().every(({ metadata }) => metadata.node.startsWith('tramites')));
  assert.ok(!s.phases().includes('relations'));
  assert.deepEqual(facts(s.home).filter(({ fact, code }) => fact === 'failed' && code).map(({ at, ...fact }) => fact), [{ fact: 'failed', code: 'model', project: 1, of: 2 }]);
  // An answer out of its shape is a failure too, and it is not kept.
  const other = await approved(t, { 'method-tree': (prompt) => (isShop(prompt) ? { nodes: 'ninguno' } : ERRANDS.tree) });
  assert.equal((await other.method()).failed, 1);
  assert.deepEqual(other.said, ['project 1: the method failed: answer']);
  other.given['method-tree'] = ANSWERS['method-tree'];
  assert.equal((await other.method()).failed, 0);
});

test('out of time, no other call is made, and the next launch goes on', async (t) => {
  const s = await approved(t);
  const until = Date.now() + 300;
  const slow = async (recipe: Recipe) => {
    s.calls.push(recipe);
    await new Promise((resolve) => setTimeout(resolve, 200));
    return s.given[recipe.name](recipe.prompt);
  };
  assert.equal((await s.method({ run: slow, until })).ending, 'max-time');
  assert.deepEqual(s.phases(), ['read', 'tree']);
  assert.deepEqual(s.events(), []);
  assert.equal((await s.method()).ending, undefined);
  assert.equal(s.phases().filter((phase) => phase === 'read').length, 2);
});

test('a chat that is new is proposed on its own, with the projects there are, and waits for the user', async (t) => {
  const s = await approved(t);
  await s.method();
  const before = s.events().length;
  s.calls.length = 0;
  const episode = chatIn(s.brain, 'chat-5', 'Más de la tienda', 'quiero vender cajas');
  s.given['method-projects'] = () => ({ projects: [{ id: 'tienda', name: 'Otro nombre', project: true, chats: [episode] }] });
  assert.equal((await s.next()).ending, 'waiting-projects');
  const [prompt] = s.prompts('projects');
  assert.ok(prompt.includes('Más de la tienda') && prompt.includes('"id":"tramites"') && !prompt.includes('Cobros de la tienda'));
  // The name is the one of the user.
  assert.deepEqual([s.projects().approved, s.projects().projects[0]], [false, { id: 'tienda', name: 'Tienda', project: true, chats: ['chat-1', 'chat-2', 'chat-5'] }]);
  assert.equal(s.events().length, before);
});

test('a chat that grew changes the leaves it touches, invalidates the one that is old, and only the suns above them are written again', async (t) => {
  const s = await approved(t);
  s.given['method-tree'] = (prompt) =>
    isShop(prompt) ? { ...TREE, nodes: [...TREE.nodes, group('tienda/tareas', 'tienda', 'Tareas'), leaf('tienda/tareas/cajas', 'tienda/tareas', 'Cajas', [3])] } : ERRANDS.tree;
  await s.method();
  const before = s.events().length;
  const old = await s.node('tienda/tareas');
  s.calls.length = 0;

  const episode = chatIn(s.brain, 'chat-2', 'Envíos de la tienda', 'los envíos salen los lunes', 'Bien', 'ahora los envíos salen cada día');
  s.given['method-read'] = () => ({ data: [{ what: 'Envía cada día', who: 'tú', day: '2026-03-04', episode, quote: 'ahora los envíos salen cada día' }], traits: [] });
  s.given['method-tree'] = () => ({
    ...EMPTY,
    nodes: [leaf('tienda/pedidos/diario', 'tienda/pedidos', 'Envío diario', [1])],
    changes: [{ id: 'tienda/pedidos/cobro', text: 'Cobra el día del envío', data: [1] }],
    invalidations: [{ id: 'tienda/pedidos/envio', reason: 'Ahora es cada día', replacement: 'tienda/pedidos/diario' }],
  });
  assert.equal((await s.next()).ending, undefined);

  // It knows what there was, and only the chat that grew is read again.
  assert.ok(s.prompts('tree')[0].includes('"id":"tienda/pedidos/envio"'));
  assert.ok(!s.prompts('read')[0].includes('si no pagan antes'));
  const [reports] = s.prompts('reports');
  assert.deepEqual(asked(reports).map(({ id }) => id), ['tienda/pedidos/cobro', 'tienda/pedidos/diario']);
  // The one that changes goes with what it said, and with the chats it came from.
  assert.ok(reports.includes(JSON.stringify(concluded())) && reports.includes('si no pagan antes'));
  const suns = s.prompts('suns').flatMap(asked);
  assert.deepEqual(suns.map(({ id }) => id), ['tienda/pedidos', 'tienda/tecnica', 'tienda']);
  assert.deepEqual(suns[0].children!.map(({ id }) => id), ['tienda/pedidos/cobro', 'tienda/pedidos/diario']);

  assert.deepEqual(
    s.events().slice(before).map(({ kind, metadata }) => [kind, metadata.node ?? metadata.type]),
    [
      ['structure.node', 'tienda/pedidos/diario'],
      ['structure.revise', 'tienda/pedidos/cobro'],
      ['structure.invalidate', 'tienda/pedidos/envio'],
      ['structure.revise', 'tienda/tecnica'],
      ['structure.revise', 'tienda/pedidos'],
      ['structure.revise', 'tienda'],
    ],
  );
  assert.deepEqual(await s.node('tienda/tareas'), old);
  assert.deepEqual((await s.node('tienda/pedidos/cobro'))!.episodes, [1, episode]);
  assert.equal((await s.node('tienda/pedidos/envio'))!.invalidated.replacement, 'tienda/pedidos/diario');
  assert.deepEqual((await s.brain.readStructure()).unplaced, []);
});

test('a leaf that the worker made from a note is in the tree that the project gets, for the next chats to extend it and not repeat it', async (t) => {
  const s = await approved(t);
  await s.method();
  const note = s.brain.log.append({ kind: 'deposit', content: 'Los envíos salen los lunes y los jueves.' }, 'claude-ai').episode;
  const model = async () => ({
    operations: [{ op: 'leaf', id: 'tienda/pedidos/jueves', parent: 'tienda/pedidos', name: 'Envío del jueves', text: 'También salen los jueves', body: '**Conclusión.** También los jueves.' }],
  });
  await round({ brain: s.brain, model, home: s.home, wait: 50 });
  assert.equal((await s.node('tienda/pedidos/jueves'))?.saidBy, 'ai');
  s.calls.length = 0;

  const episode = chatIn(s.brain, 'chat-2', 'Envíos de la tienda', 'los envíos salen los lunes', 'Bien', 'y los jueves también');
  s.given['method-read'] = () => ({ data: [{ what: 'Envía los jueves', who: 'tú', day: '2026-03-04', episode, quote: 'y los jueves también' }], traits: [] });
  s.given['method-tree'] = () => ({ ...EMPTY, changes: [{ id: 'tienda/pedidos/jueves', text: 'Salen los jueves, lo dijiste tú', data: [1] }] });
  await s.next();
  assert.ok(s.prompts('tree')[0].includes('"id":"tienda/pedidos/jueves"'));
  assert.deepEqual(
    s.events().filter(({ metadata }) => metadata.node === 'tienda/pedidos/jueves').map(({ kind, metadata }) => [kind, metadata.episodes]),
    [
      ['structure.node', [note.id]],
      ['structure.revise', [episode]],
    ],
  );
});

test('a node moves inside its project, and never into itself, into a leaf or out of it', async (t) => {
  const s = await approved(t);
  await s.method();
  const episode = chatIn(s.brain, 'chat-2', 'Envíos de la tienda', 'los envíos salen los lunes', 'Bien');
  s.given['method-read'] = () => ({ data: [{ what: 'x', who: 'la IA', day: '2026-03-04', episode, quote: 'Bien' }], traits: [] });
  s.given['method-tree'] = () => ({
    ...EMPTY,
    moves: [
      { id: 'tienda/pedidos/envio', parent: 'tienda/tecnica' },
      { id: 'tienda/tecnica', parent: 'tienda/pedidos' },
      { id: 'tienda/pedidos', parent: 'tienda/pedidos/cobro' },
      { id: 'tienda/pedidos', parent: 'tramites' },
      { id: 'tienda', parent: 'tienda/tecnica' },
    ],
  });
  await s.next();
  assert.deepEqual(s.events().filter(({ kind }) => kind === 'structure.move').map(({ metadata }) => metadata), [{ node: 'tienda/pedidos/envio', parent: 'tienda/tecnica' }]);
});

test('the map of an AI that is only asked is one more chat: it is proposed whole, and read as something that the AI said', async (t) => {
  const s = setup(t);
  const map = s.brain.log.append({ source: 'chatgpt', kind: 'extraction.chats', content: 'La tienda tiene un local', metadata: { title: 'Mapa de chats de ChatGPT' } }, 'extractor').episode.id;
  // The same kind from another agent is not of the method.
  s.brain.log.append({ source: 'otro', kind: 'chat', content: 'de-otro-agente' }, 'tester');
  s.given['method-projects'] = () => ({ projects: [{ id: 'tienda', name: 'Tienda', project: true, chats: [map, 99] }] });
  await s.method();
  assert.ok(s.prompts('projects')[0].includes('La tienda tiene un local') && !s.prompts('projects')[0].includes('de-otro-agente'));
  assert.deepEqual(s.projects().projects[0].chats, [`map:chatgpt:${map}`]);
  s.approve();
  const day = new Date().toISOString().slice(0, 10);
  s.given['method-read'] = () => ({ data: [{ what: 'Hay un local', who: 'la IA', day, episode: map, quote: 'La tienda tiene un local' }], traits: [] });
  s.given['method-tree'] = () => ({ ...EMPTY, nodes: [leaf('tienda/local', 'tienda', 'Local', [1])] });
  await s.method();
  assert.ok(s.prompts('tree')[0].includes('"quote":"La tienda tiene un local"'));
  assert.deepEqual((await s.node('tienda/local'))!.episodes, [map]);
});

const asking = (s: ReturnType<typeof setup>) => (content: string) =>
  s.brain.log.append({ source: 'chatgpt', kind: 'extraction.chats', content, metadata: { title: 'Mapa de chats de ChatGPT' } }, 'extractor').episode.id;

test('each map is a chat of its own: a new one is proposed, the project that has the one before does not read it, and what it says enriches but never invalidates', async (t) => {
  const s = setup(t);
  const ask = asking(s);
  const first = ask('No hay respuesta');
  await s.method();
  assert.deepEqual(s.projects().none, ['chat-4', `map:chatgpt:${first}`]);
  s.approve();
  await s.method();
  const second = ask('La tienda abre los sábados');
  s.given['method-projects'] = () => ({ projects: [{ id: 'tienda', name: 'Tienda', project: true, chats: [second] }] });
  assert.equal((await s.method()).ending, 'waiting-projects');
  // Only what is new: the map, and not the chats that have their place.
  assert.ok(s.prompts('projects')[1].includes('abre los sábados') && !s.prompts('projects')[1].includes('Cobros de la tienda'));
  assert.deepEqual([s.projects().projects[0].chats, s.projects().none], [['chat-1', 'chat-2', `map:chatgpt:${second}`], ['chat-4', `map:chatgpt:${first}`]]);
  s.approve();
  const day = new Date().toISOString().slice(0, 10);
  s.given['method-read'] = () => ({ data: [{ what: 'Abre los sábados', who: 'la IA', day, episode: second, quote: 'La tienda abre los sábados' }], traits: [] });
  s.given['method-tree'] = () => ({ ...EMPTY, nodes: [leaf('tienda/sabados', 'tienda', 'Sábados', [1])] });
  await s.method();
  const tree = s.calls.filter(({ name }) => name === 'method-tree').at(-1)!;
  assert.ok(tree.prompt.includes('"map":true') && tree.instructions.includes('it never invalidates one: if it contradicts what is there, it is a doubt'));
  assert.deepEqual((await s.node('tienda/sabados'))!.episodes, [second]);
  // A map of something else, of no project: the shop keeps the one that it was given, and reads nothing.
  const third = ask('El taller cierra en agosto');
  s.given['method-projects'] = () => ({ projects: [] });
  assert.equal((await s.method()).ending, 'waiting-projects');
  assert.deepEqual([s.projects().projects[0].chats, s.projects().none.at(-1)], [['chat-1', 'chat-2', `map:chatgpt:${second}`], `map:chatgpt:${third}`]);
  s.approve();
  const reads = s.prompts('read').length;
  await s.method();
  assert.equal(s.prompts('read').length, reads);
});

test('a list from before each map had a name of its own keeps, where it was, the map that it had then, and only the ones after it are proposed', async (t) => {
  const s = setup(t);
  const ask = asking(s);
  const [first, second] = [ask('No hay respuesta'), ask('La tienda abre los sábados')];
  await s.method();
  // The shop has the map of its source, which was the second one when it was proposed: the first is the one it replaced.
  s.approve((list) => {
    list.projects[0].chats = ['chat-1', 'chat-2', 'map:chatgpt'];
    list.none = ['chat-4'];
    list.titles = { 'map:chatgpt': 'Mapa de chats de ChatGPT' };
    list.maps = { 'map:chatgpt': second };
  });
  const third = ask('El taller cierra en agosto');
  assert.equal((await s.method()).ending, 'waiting-projects');
  assert.ok(s.prompts('projects').at(-1)!.includes('cierra en agosto') && !s.prompts('projects').at(-1)!.includes('abre los sábados'));
  const list = s.projects();
  assert.deepEqual(
    [list.projects[0].chats, list.none, list.maps, list.titles[`map:chatgpt:${second}`], list.titles['map:chatgpt']],
    [['chat-1', 'chat-2', `map:chatgpt:${second}`], ['chat-4', `map:chatgpt:${first}`, `map:chatgpt:${third}`], undefined, 'Mapa de chats de ChatGPT', undefined],
  );
  // Without `maps`, the list is from before a map was proposed again: it had the first one.
  s.approve((list) => {
    list.projects[0].chats = ['chat-1', 'chat-2'];
    list.none = ['chat-4', 'map:chatgpt'];
    list.titles = {};
  });
  assert.equal((await s.method()).ending, 'waiting-projects');
  const asked = s.prompts('projects').at(-1)!;
  assert.ok(asked.includes('abre los sábados') && asked.includes('cierra en agosto') && !asked.includes('No hay respuesta'));
});

test('the model of the method has no tool, no server and nothing it may declare, and its failures say nothing of what it read', async (t) => {
  const s = setup(t);
  await s.method();
  s.approve();
  await s.method();
  assert.deepEqual([...new Set(s.phases())].sort(), ['projects', 'read', 'relations', 'reports', 'suns', 'tree']);
  for (const recipe of s.calls) {
    const { tools, servers, allows, extraArgs, strictMcpConfig, quiet, declares, maxSeconds } = recipe;
    assert.deepEqual({ tools, servers, allows, extraArgs, strictMcpConfig, quiet, maxSeconds }, { tools: [], servers: undefined, allows: undefined, extraArgs: undefined, strictMcpConfig: true, quiet: true, maxSeconds: 1200 });
    assert.equal(objection({ tools: ['StructuredOutput'], mcp_servers: [], apiKeySource: 'none' }, declares), undefined);
    for (const tool of ['Read', 'Bash', 'mcp__brain__read_episodes']) assert.equal(objection({ tools: [tool], mcp_servers: [], apiKeySource: 'none' }, declares), `it declares the tool ${tool}`);
    assert.equal(objection({ tools: [], mcp_servers: [{ name: 'brain' }], apiKeySource: 'none' }, declares), 'it declares the MCP server brain');
  }
});
