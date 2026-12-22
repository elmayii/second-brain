import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { markdown } from '../web/atlas-markdown.js';
import { atlasTree } from '../web/atlas-tree.js';
import { startWeb } from '../src/web-server.ts';
import { request, tempDir } from './helpers.ts';

// The data of the Atlas: from a made-up structure, with the shape of docs/develop/reports/s03-b05.md, to the tree that
// the page draws. How it looks is for the user to see, with the steps of the README.

const structure = {
  cursor: 40,
  nodes: [
    { id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [] },
    { id: 'trabajo', type: 'galaxy', name: 'Trabajo', parent: 'me', episodes: [1] },
    { id: 'trabajo/brain', type: 'group', name: 'Second Brain', parent: 'trabajo', episodes: [2], tags: ['proyecto'] },
    { id: 'trabajo/brain/log', type: 'leaf', name: 'El log', parent: 'trabajo/brain', episodes: [3], text: 'Solo inserción', saidBy: 'user', memory: 'decision' },
    {
      id: 'trabajo/brain/neo4j-viejo',
      type: 'leaf',
      name: 'Neo4j con driver',
      parent: 'trabajo/brain',
      episodes: [4],
      invalidated: { at: '2026-12-10T10:00:00.000Z', reason: 'Se habla por HTTP', replacedBy: 'trabajo/brain/neo4j' },
    },
    { id: 'trabajo/brain/neo4j', type: 'leaf', name: 'Neo4j por HTTP', parent: 'trabajo/brain', episodes: [5], url: 'https://example.com/neo4j' },
    { id: 'casa', type: 'galaxy', name: 'Casa', parent: 'me', episodes: [6] },
    { id: 'doubts', type: 'group', name: 'Bandeja de dudas', parent: 'me', episodes: [7] },
    { id: 'duda/ana', type: 'leaf', name: '¿Quién es Ana?', parent: 'doubts', episodes: [7, 8] },
  ],
  relations: [
    { from: 'trabajo/brain/log', to: 'trabajo/brain/neo4j', type: 'feeds', status: 'accepted', reason: 'Lo dijo el usuario' },
    { from: 'casa', to: 'trabajo', type: 'about', status: 'proposed' },
    { from: 'duda/ana', to: 'casa', type: 'about', status: 'rejected', reason: 'No' },
  ],
  unplaced: [
    { episode: 9, kind: 'structure.node', code: 'parent-missing' },
    { episode: 10, kind: 'structure.relation', code: 'unknown-node' },
  ],
};

test('the containment comes out with me at the root, and the tray of doubts as one more group', () => {
  const { root, nodes } = atlasTree(structure);
  assert.equal(root.id, 'me');
  const ids = (node: { children: { id: string }[] }) => node.children.map(({ id }) => id);
  assert.deepEqual(ids(root), ['trabajo', 'casa', 'doubts']);
  assert.deepEqual(ids(nodes.get('trabajo')!), ['trabajo/brain']);
  assert.deepEqual(ids(nodes.get('trabajo/brain')!), ['trabajo/brain/log', 'trabajo/brain/neo4j-viejo', 'trabajo/brain/neo4j']);
  const tray = nodes.get('doubts')!;
  assert.equal(tray.group, true);
  assert.deepEqual(ids(tray), ['duda/ana']);
  assert.deepEqual(
    nodes.get('duda/ana')!.path.map(({ id }) => id),
    ['me', 'doubts', 'duda/ana'],
  );
  // A galaxy without anything inside is still a sphere; a leaf is not.
  assert.equal(nodes.get('casa')!.group, true);
  assert.equal(nodes.get('trabajo/brain/log')!.group, false);
  assert.equal(root.leaves, 4);
  assert.equal(nodes.get('trabajo/brain')!.leaves, 3);
  // Its fields go as they came.
  const log = nodes.get('trabajo/brain/log')!;
  assert.deepEqual([log.text, log.saidBy, log.memory, log.episodes], ['Solo inserción', 'user', 'decision', [3]]);
  assert.deepEqual(nodes.get('trabajo/brain')!.tags, ['proyecto']);
  assert.equal(nodes.get('trabajo/brain/neo4j')!.url, 'https://example.com/neo4j');
});

test('an invalidated node carries its substitute, and every relation its state, from both ends', () => {
  const { nodes } = atlasTree(structure);
  const old = nodes.get('trabajo/brain/neo4j-viejo')!;
  assert.equal(old.substitute, nodes.get('trabajo/brain/neo4j'));
  assert.deepEqual(old.invalidated, { at: '2026-12-10T10:00:00.000Z', reason: 'Se habla por HTTP', replacedBy: 'trabajo/brain/neo4j' });
  assert.equal(nodes.get('trabajo/brain/neo4j')!.substitute, undefined);
  const of = (id: string) => nodes.get(id)!.relations.map(({ type, status, reason, other, out }) => ({ type, status, reason, other: other.id, out }));
  assert.deepEqual(of('trabajo/brain/log'), [{ type: 'feeds', status: 'accepted', reason: 'Lo dijo el usuario', other: 'trabajo/brain/neo4j', out: true }]);
  assert.deepEqual(of('trabajo/brain/neo4j'), [{ type: 'feeds', status: 'accepted', reason: 'Lo dijo el usuario', other: 'trabajo/brain/log', out: false }]);
  assert.deepEqual(of('casa'), [
    { type: 'about', status: 'proposed', reason: undefined, other: 'trabajo', out: true },
    { type: 'about', status: 'rejected', reason: 'No', other: 'duda/ana', out: false },
  ]);
});

test('a group with a body has a sun at its centre, which is not a leaf, and nothing else has one', () => {
  const says = (id: string, more: object) => structure.nodes.map((node) => (node.id === id ? { ...node, ...more } : node));
  const body = '**Idea central.** Todo entra por el log.';
  const { root, nodes } = atlasTree({ ...structure, nodes: says('trabajo/brain', { idea: 'Un cerebro que se mantiene solo', body }) });
  const group = nodes.get('trabajo/brain')!;
  const { id, type, name, up, path, leaves, children } = group.sun!;
  assert.deepEqual([type, name, group.sun!.body, leaves, children], ['sun', 'Un cerebro que se mantiene solo', body, 0, []]);
  assert.deepEqual([up, path.map((node) => node.id), group.sun!.group], [group, ['me', 'trabajo', 'trabajo/brain', id], false]);
  // It is drawn with the others, and reached by its id, which no node of the Brain can have.
  assert.deepEqual([group.children.filter((node) => node.type === 'sun'), nodes.get(id)], [[group.sun], group.sun]);
  assert.doesNotMatch(id, /^[a-z0-9][a-z0-9:_./-]{0,127}$/);
  assert.deepEqual([root.leaves, group.leaves], [4, 3]);
  assert.deepEqual([...nodes.values()].filter((node) => node.sun).map((node) => node.id), ['trabajo/brain']);

  // Without an idea it takes the name of its group. An idea alone, or the report of a leaf, is no sun.
  assert.equal(atlasTree({ ...structure, nodes: says('casa', { body }) }).nodes.get('casa')!.sun!.name, 'Casa');
  for (const [where, more] of [['casa', { idea: 'Sola' }], ['trabajo/brain/log', { body }]] as const) {
    const tree = atlasTree({ ...structure, nodes: says(where, more) });
    assert.deepEqual([tree.nodes.size, [...tree.nodes.values()].some((node) => node.sun)], [structure.nodes.length, false], where);
  }
});

// The few things of a page that the Markdown uses. `seen` is what would be on it: text, and elements by their tag.
type Element = { tag: string; children: (Element | string)[]; href?: string; target?: string; rel?: string; start?: number; click?: (event: object) => void };
const seen = (child: Element | string): unknown => (typeof child === 'string' ? child : [child.tag, ...child.children.map(seen)]);
function page(text: string, names: Record<string, string> = {}) {
  const went: string[] = [];
  const all: Element[] = [];
  const document = {
    createElement(tag: string) {
      const element: Element & Record<string, unknown> = { tag, children: [] };
      element.append = (...children: (Element | string)[]) => element.children.push(...children);
      element.addEventListener = (_: string, listener: (event: object) => void) => (element.click = listener);
      all.push(element);
      return element;
    },
  };
  Object.assign(globalThis, { document });
  try {
    const find = (id: string) => (names[id] ? { id, name: names[id] } : undefined);
    const blocks = markdown(text, find, (node: { id: string }) => went.push(node.id)) as Element[];
    return { blocks: blocks.map(seen), links: all.filter(({ tag }) => tag === 'a'), went };
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
}

test('the Markdown of a node becomes elements, each form its own', () => {
  const text = `**Conclusión.** Todo entra por el log,
que no se borra.

## Cómo cambió
- uno
- dos con \`código\`

3. tres
4. cuatro

> «no se borra»
> — tú, 4 mar 2026

| Dolor | Respuesta |
|---|---|
| Se pierde | **El log** |`;
  assert.deepEqual(page(text).blocks, [
    ['p', ['strong', 'Conclusión.'], ' Todo entra por el log, que no se borra.'],
    ['h3', 'Cómo cambió'],
    ['ul', ['li', 'uno'], ['li', 'dos con ', ['code', 'código']]],
    ['ol', ['li', 'tres'], ['li', 'cuatro']],
    ['blockquote', '«no se borra» — tú, 4 mar 2026'],
    ['table', ['thead', ['tr', ['th', 'Dolor'], ['th', 'Respuesta']]], ['tbody', ['tr', ['td', 'Se pierde'], ['td', ['strong', 'El log']]]]],
  ]);
  // A table without its line of dashes loses no row.
  assert.deepEqual(page('| a |\n| b |').blocks, [['table', ['thead', ['tr', ['th', 'a']]], ['tbody', ['tr', ['td', 'b']]]]]);
  assert.deepEqual(page('').blocks, []);
});

test('a link goes only to https, or to a node that is there, with its name', () => {
  const { blocks, links, went } = page('Ve [la nota](https://example.com/a) y **[[trabajo/log]]**', { 'trabajo/log': 'El log' });
  assert.deepEqual(blocks, [['p', 'Ve ', ['a', 'la nota'], ' y ', ['strong', ['a', 'El log']]]]);
  assert.deepEqual([links[0].href, links[0].target, links[0].rel], ['https://example.com/a', '_blank', 'noopener noreferrer']);
  assert.equal(links[1].href, '#trabajo%2Flog');
  links[1].click!({ preventDefault() {} });
  assert.deepEqual(went, ['trabajo/log']);
});

test('what the Markdown does not know, and anything of HTML, is only text', () => {
  for (const text of [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[pulsa](javascript:alert(1))',
    '[pulsa](http://example.com)',
    '[pulsa](data:text/html,x)',
    '[pulsa](//example.com)',
    '[[no-existe]]',
    '### Tercer nivel',
  ]) {
    assert.deepEqual(page(text).blocks, [['p', text]], text);
  }
  assert.deepEqual(page('- <b>x</b>').blocks, [['ul', ['li', '<b>x</b>']]]);
});

test('what was not placed is a count, and a node whose parent is not there hangs from the root', () => {
  const tree = atlasTree({ ...structure, nodes: [...structure.nodes, { id: 'suelto', type: 'leaf', name: 'Suelto', parent: 'no-existe', episodes: [11] }] });
  assert.equal(tree.unplaced, 2);
  assert.equal(tree.cursor, 40);
  assert.equal(tree.nodes.get('suelto')!.up, tree.root);
  // Before the first cycle of the projector there may be no root: the tree makes one, and nothing is lost.
  const bare = atlasTree({ cursor: 0, nodes: [], relations: [], unplaced: [] });
  assert.deepEqual([bare.root.id, bare.root.children, bare.unplaced], ['me', [], 0]);
});

test('the files served from web/ load nothing from outside: no address of another site in them', async (t) => {
  const key = 'llave-del-atlas';
  const web = await startWeb(
    { env: {}, home: tempDir(), user: tempDir(), key, docker: '/usr/bin/false', repo: tempDir(), sleep: () => assert.fail('no sleep'), worker: () => assert.fail('no worker'), chatgpt: () => assert.fail('no chatgpt'), chatgptTask: () => assert.fail('no task'), say: () => {} },
    0,
  );
  t.after(() => web.stop());
  const served = ['/', '/app.js', '/app.css', '/atlas', '/atlas.js', '/atlas.css', '/atlas-tree.js', '/atlas-markdown.js'];
  const texts: string[] = [];
  for (const where of served) {
    const { status, headers, text } = await request(web.port, { path: where, headers: { cookie: `sb_web=${key}` } });
    assert.equal(status, 200, where);
    assert.match(headers['content-type'] as string, where.endsWith('.js') ? /^text\/javascript/ : where.endsWith('.css') ? /^text\/css/ : /^text\/html/, where);
    texts.push(text);
  }
  // Every file of web/ is one of those, and none names a page outside.
  const dir = path.join(import.meta.dirname, '..', 'web');
  const files = fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));
  assert.deepEqual(files.toSorted(), texts.toSorted());
  for (const text of files) {
    // The Markdown knows a link to https by its start, in a pattern: that is not an address.
    assert.doesNotMatch(text, /https?:\/\//);
  }
});
