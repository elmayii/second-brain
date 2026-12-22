import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Episode } from '../src/log.ts';
import { declaration, unplaced } from '../src/projector.ts';

// What an event declares, and why one that says it is about the structure declares nothing, are read without Neo4j.
// What the graph does with it, and the reasons only the graph can give, are in test/docker.e2e.ts.

const event = (kind: string, metadata: Record<string, unknown> | null, agent = 'brain'): Episode => ({
  id: 9,
  recordedAt: '2026-12-12T09:30:00.000Z',
  occurredAt: '2026-12-12T09:30:00.000Z',
  agent,
  source: agent,
  kind,
  content: 'Second Brain',
  metadata,
  externalId: null,
});

const required = { node: 'p', type: 'group', parent: 'me', episodes: [3] };
const optional = {
  text: 'El texto de la hoja',
  idea: 'La idea que la resume',
  body: '**Conclusión.** El informe.\n\n## Qué queda abierto\nNada.',
  saidBy: 'user',
  memory: 'decision',
  url: 'https://example.com/hoja',
  tags: ['etiqueta'],
};

// What an episode that declares something declares: it never has a reason of its own.
function declares(episode: Episode) {
  assert.equal(unplaced(episode), undefined, `${episode.kind} ${JSON.stringify(episode.metadata)}`);
  return declaration(episode);
}

// It declares nothing, and says why.
const refused = (episode: Episode, reason: string, message?: string) => assert.deepEqual([declaration(episode), unplaced(episode)], [undefined, reason], message);

test('structure.node of brain declares a node under its parent, from its origins: its name is the content', () => {
  assert.deepEqual(declares(event('structure.node', required)), { kind: 'structure.node', content: 'Second Brain', metadata: required });
  assert.deepEqual(declares(event('structure.node', { ...required, ...optional }))?.metadata, { ...required, ...optional });
  // The shape of an identifier, at its limits, in the node and in its parent.
  for (const id of ['0', 'a'.repeat(128), 'p/tech', 'a:b_c.d/e-f', 'p//', '9..', 'me']) {
    assert.deepEqual(declares(event('structure.node', { ...required, node: id }))?.metadata, { ...required, node: id });
    assert.deepEqual(declares(event('structure.node', { ...required, parent: id }))?.metadata, { ...required, parent: id });
  }
  // One origin or several, and a repeated one is kept: the graph hangs it once. Whether they exist is for the graph.
  for (const episodes of [[1], [1, 2, 3], [2, 2], [Number.MAX_SAFE_INTEGER]]) {
    assert.deepEqual(declares(event('structure.node', { ...required, episodes }))?.metadata, { ...required, episodes });
  }
  // A type, a text and a tag are any text that is not empty, and they are not touched.
  for (const value of [' ', 'Parte técnica', '`x` {y: $z}\n']) {
    const metadata = { ...required, type: value, text: value, idea: value, body: value, tags: [value, value] };
    assert.deepEqual(declares(event('structure.node', metadata))?.metadata, metadata);
  }
  for (const saidBy of ['user', 'source', 'ai', 'inferred']) {
    assert.deepEqual(declares(event('structure.node', { ...required, saidBy }))?.metadata, { ...required, saidBy });
  }
  for (const memory of ['identity', 'decision', 'knowledge', 'episodic']) {
    assert.deepEqual(declares(event('structure.node', { ...required, memory }))?.metadata, { ...required, memory });
  }
  // An absolute URL of any scheme, kept as it came.
  for (const url of ['https://example.com/x?q=1#f', 'obsidian://open?vault=v&file=n', 'mailto:a@b.c', 'file:///tmp/x', ' https://example.com ']) {
    assert.deepEqual(declares(event('structure.node', { ...required, url }))?.metadata, { ...required, url });
  }
});

test('structure.relation of brain declares a relation, with its type', () => {
  const metadata = { from: 'a', to: 'a'.repeat(128), type: 'depends on' };
  assert.deepEqual(declares(event('structure.relation', metadata)), { kind: 'structure.relation', metadata });
  // Both ends can be the same node, or the root, and the type is as free as the one of a node.
  for (const type of [' ', 'Depende de', '`x` {y: $z}\n']) {
    assert.deepEqual(declares(event('structure.relation', { from: 'me', to: 'me', type }))?.metadata, { from: 'me', to: 'me', type });
  }
});

const move = { node: 'x', parent: 'b' };
const invalidate = { node: 'x', reason: 'Ya no vale', replacement: 'y' };
const verdict = { from: 'a', to: 'b', type: 'x', status: 'accepted', reason: 'El usuario dijo que sí' };
const revise = { node: 'x', episodes: [3], text: 'Otro resumen', idea: 'Otra idea', body: '**Sin cerrar.** Otro informe.' };

test('structure.revise of brain declares what a node says now: its name is the content, and the rest only if it comes', () => {
  assert.deepEqual(declares(event('structure.revise', revise)), { kind: 'structure.revise', content: 'Second Brain', metadata: revise });
  // With nothing else it still gives a name and an origin. The root and a node that is not there are for the graph to say.
  for (const node of ['x', 'me']) assert.deepEqual(declares(event('structure.revise', { node, episodes: [1, 2] }))?.metadata, { node, episodes: [1, 2] });
  // Where it is, its type and the rest are not for a revision to change.
  assert.deepEqual(declares(event('structure.revise', { ...revise, type: 'leaf', parent: 'me', saidBy: 'user', tags: ['x'] }))?.metadata, revise);
});

test('structure.move, structure.invalidate and structure.verdict of brain declare, and a relation may say why', () => {
  const declared: [string, Record<string, unknown>][] = [
    ['structure.move', move],
    // The root, the same parent and a cycle are for the graph to say.
    ['structure.move', { node: 'me', parent: 'a'.repeat(128) }],
    ['structure.move', { node: 'x', parent: 'x' }],
    ['structure.move', { node: 'x', parent: 'me' }],
    ['structure.invalidate', invalidate],
    ['structure.invalidate', { node: 'x', reason: ' ' }],
    ['structure.invalidate', { node: 'me', reason: '`x` {y: $z}\n', replacement: 'me/x' }],
    ['structure.relation', { from: 'a', to: 'b', type: 'x', reason: 'Lo propone el agente' }],
    ['structure.verdict', verdict],
    ['structure.verdict', { from: 'me', to: 'me', type: '`x`\n', status: 'rejected', reason: '`x` {y: $z}\n' }],
  ];
  for (const [kind, metadata] of declared) assert.deepEqual(declares(event(kind, metadata)), { kind, metadata });
});

test('only brain declares: the same events written by another agent declare nothing, and they are not-brain', () => {
  for (const agent of ['e2e', 'brains', 'brain-1', 'xbrain', 'victus', 'Brain']) {
    refused(event('structure.node', { ...required, ...optional }, agent), 'not-brain', agent);
    refused(event('structure.relation', { from: 'a', to: 'b', type: 'x' }, agent), 'not-brain', agent);
    refused(event('structure.move', move, agent), 'not-brain', agent);
    refused(event('structure.invalidate', invalidate, agent), 'not-brain', agent);
    refused(event('structure.verdict', verdict, agent), 'not-brain', agent);
    refused(event('structure.verdict', { ...verdict, status: 'proposed' }, agent), 'not-brain', agent);
    refused(event('structure.revise', revise, agent), 'not-brain', agent);
    // Who comes before anything else: out of shape, retired or unknown, it is still not-brain.
    refused(event('structure.node', { node: 'P' }, agent), 'not-brain', agent);
    refused(event('structure.node', null, agent), 'not-brain', agent);
    refused(event('structure.relation', { from: 'a' }, agent), 'not-brain', agent);
    refused(event('structure.contains', { parent: 'me', child: 'p' }, agent), 'not-brain', agent);
    refused(event('structure.contains', null, agent), 'not-brain', agent);
    refused(event('structure.other', { ...required }, agent), 'not-brain', agent);
  }
});

test('the keys of metadata that are not part of the event are left out', () => {
  const extra = { child: 'c', from: 'a', node: 'x', title: 'Un título', proposalId: 7, deep: { x: [] } };
  assert.deepEqual(declares(event('structure.node', { ...extra, ...required, ...optional }))?.metadata, { ...required, ...optional });
  assert.deepEqual(declares(event('structure.relation', { ...extra, parent: 'p', episodes: [1], from: 'a', to: 'b', type: 'x' }))?.metadata, {
    from: 'a',
    to: 'b',
    type: 'x',
  });
  for (const [kind, metadata] of [['structure.move', move], ['structure.invalidate', invalidate], ['structure.verdict', verdict]] as const) {
    assert.deepEqual(declares(event(kind, { ...extra, ...metadata }))?.metadata, metadata, kind);
  }
});

// Absent, empty, not a text, or a text of another shape.
const badIds = [undefined, '', null, 7, true, ['p'], { id: 'p' }, 'P', 'pA', 'a b', ' a', 'a\n', 'ñ', '/a', '-a', 'a'.repeat(129)];
const badTexts = [undefined, '', null, 7, false, ['x'], { x: 'x' }];

test('a structure.node out of shape declares nothing', () => {
  const malformed = (metadata: Record<string, unknown> | null, message?: string) => refused(event('structure.node', metadata), 'malformed', message);
  malformed(null);
  malformed({});
  for (const key of Object.keys(required)) malformed({ ...required, [key]: undefined }, `without ${key}`);
  // The shape of the Sprint 02: no parent and no origins.
  malformed({ node: 'p', type: 'group' });
  for (const id of badIds) {
    malformed({ ...required, node: id }, `node ${JSON.stringify(id)}`);
    malformed({ ...required, parent: id }, `parent ${JSON.stringify(id)}`);
  }
  for (const episodes of [[], 3, '3', null, { 0: 3 }, [0], [-1], [1.5], ['3'], [null], [3, 0], [Number.MAX_SAFE_INTEGER + 1]]) {
    malformed({ ...required, episodes }, `episodes ${JSON.stringify(episodes)}`);
  }
  for (const value of badTexts) malformed({ ...required, type: value }, `type ${JSON.stringify(value)}`);
  // An optional key that is there has to be right too.
  for (const value of badTexts.slice(1)) {
    for (const key of ['text', 'idea', 'body']) malformed({ ...required, [key]: value }, `${key} ${JSON.stringify(value)}`);
    malformed({ ...required, tags: [value] }, `tag ${JSON.stringify(value)}`);
    malformed({ ...required, tags: ['ok', value] }, `second tag ${JSON.stringify(value)}`);
  }
  for (const tags of [[], 'etiqueta', null, { 0: 'x' }]) malformed({ ...required, tags }, `tags ${JSON.stringify(tags)}`);
  for (const saidBy of ['User', 'USER', 'me', 'human', '', null, 7, ['user']]) malformed({ ...required, saidBy }, `saidBy ${JSON.stringify(saidBy)}`);
  for (const memory of ['Decision', 'DECISION', 'semantic', '', null, 7, ['decision']]) malformed({ ...required, memory }, `memory ${JSON.stringify(memory)}`);
  for (const url of ['example.com/x', '/tmp/x', 'hoja', '', 'http://', 'a b://c', null, 7, ['https://example.com']]) {
    malformed({ ...required, url }, `url ${JSON.stringify(url)}`);
  }
});

test('a structure.relation out of shape declares nothing', () => {
  const metadata = { from: 'a', to: 'b', type: 'x' };
  const malformed = (value: Record<string, unknown> | null, message?: string) => refused(event('structure.relation', value), 'malformed', message);
  for (const value of [null, {}]) malformed(value);
  for (const id of badIds) {
    malformed({ ...metadata, from: id }, `from ${JSON.stringify(id)}`);
    malformed({ ...metadata, to: id }, `to ${JSON.stringify(id)}`);
  }
  for (const type of badTexts) malformed({ ...metadata, type }, `type ${JSON.stringify(type)}`);
  // Its reason may be left out, but one that is there is a text that is not empty.
  for (const reason of badTexts.slice(1)) malformed({ ...metadata, reason }, `reason ${JSON.stringify(reason)}`);
});

test('a move, an invalidation or a verdict out of shape declares nothing', () => {
  const malformed = (kind: string, metadata: Record<string, unknown> | null, message = JSON.stringify(metadata)) =>
    refused(event(kind, metadata), 'malformed', `${kind} ${message}`);
  for (const [kind, metadata] of [['structure.move', move], ['structure.invalidate', invalidate], ['structure.verdict', verdict]] as const) {
    malformed(kind, null);
    malformed(kind, {});
    for (const key of Object.keys(metadata)) if (key !== 'replacement') malformed(kind, { ...metadata, [key]: undefined }, `without ${key}`);
  }
  for (const id of badIds) {
    malformed('structure.move', { ...move, node: id });
    malformed('structure.move', { ...move, parent: id });
    malformed('structure.invalidate', { ...invalidate, node: id });
    // The replacement may be left out.
    if (id !== undefined) malformed('structure.invalidate', { ...invalidate, replacement: id });
    malformed('structure.verdict', { ...verdict, from: id });
    malformed('structure.verdict', { ...verdict, to: id });
  }
  for (const value of badTexts) {
    malformed('structure.invalidate', { ...invalidate, reason: value });
    malformed('structure.verdict', { ...verdict, type: value });
    malformed('structure.verdict', { ...verdict, reason: value });
  }
  // A node is not its own replacement, the root neither.
  malformed('structure.invalidate', { ...invalidate, replacement: 'x' });
  malformed('structure.invalidate', { node: 'me', reason: 'x', replacement: 'me' });
  // A verdict accepts or rejects: proposed is where a relation starts, not a verdict.
  for (const status of ['proposed', 'Accepted', 'REJECTED', 'accept', '', null, 7, ['accepted']]) malformed('structure.verdict', { ...verdict, status });
});

test('a structure.revise out of shape declares nothing', () => {
  const malformed = (metadata: Record<string, unknown> | null) => refused(event('structure.revise', metadata), 'malformed', JSON.stringify(metadata));
  for (const value of [null, {}, { ...revise, node: undefined }, { ...revise, episodes: undefined }]) malformed(value);
  for (const id of badIds) malformed({ ...revise, node: id });
  for (const episodes of [[], 3, null, [0], ['3']]) malformed({ ...revise, episodes });
  for (const value of badTexts.slice(1)) for (const key of ['text', 'idea', 'body']) malformed({ ...revise, [key]: value });
});

test('structure.contains is retired, and another kind declares nothing, whatever its metadata says', () => {
  const metadata = { ...required, ...optional, child: 'c', from: 'p', to: 'c' };
  // Retired, in shape or not: it comes before the shape.
  for (const value of [{ parent: 'me', child: 'p' }, metadata, { parent: 'P' }, {}, null]) {
    refused(event('structure.contains', value), 'retired', JSON.stringify(value));
  }
  // A kind that starts with structure. and is not in the table is out of shape.
  // Nothing is deleted, so there is no structure.delete either.
  for (const kind of ['structure.other', 'structure.', 'structure.nodes', 'structure.node ', 'structure.Node', 'structure.Move', 'structure.delete']) {
    refused(event(kind, metadata), 'malformed', kind);
  }
  // Any other kind is an episode in the raw: it declares nothing, and has no reason either.
  for (const kind of ['structure', 'Structure.node', 'STRUCTURE.NODE', ' structure.node', 'note', 'constructor']) {
    for (const agent of ['brain', 'e2e']) {
      assert.deepEqual([declaration(event(kind, metadata, agent)), unplaced(event(kind, metadata, agent))], [undefined, undefined], `${agent} ${kind}`);
    }
  }
});

test('an episode in the raw has no reason, whoever writes it, also with metadata.node', () => {
  for (const agent of ['brain', 'e2e', 'victus']) {
    for (const metadata of [null, {}, { node: 'g' }, { node: 'g', type: 'area', parent: 'me', episodes: [1] }, { title: 'Un título', proposalId: 7 }]) {
      assert.equal(unplaced(event('note', metadata, agent)), undefined, `${agent} ${JSON.stringify(metadata)}`);
    }
  }
});
