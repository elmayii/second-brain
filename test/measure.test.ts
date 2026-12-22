import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers.ts';

// The numbers of a structure, for the rehearsal and for the real sleep: made-up nodes, with one fault of each kind.

const words = (n: number) => `**Conclusión.** ${Array(n - 1).fill('palabra').join(' ')}`;
const sun = (...links: string[]) => ({ idea: 'Idea-inventada', body: `**Idea central.** ${links.map((id) => `[[${id}]]`).join(' ')}` });
const leaves = (parent: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `${parent}/${i}`, type: 'leaf', name: 'Hoja-inventada', parent, body: words(100 + i) }));

function measured(structure: object) {
  const file = path.join(tempDir(), 'structure.json');
  fs.writeFileSync(file, JSON.stringify(structure));
  return execFileSync(process.execPath, [path.join(import.meta.dirname, '..', 'scripts', 'measure-structure.ts'), file], { encoding: 'utf8', stdio: 'pipe' });
}

test('the numbers of each project, in the order of the structure, and no name', () => {
  const invalidated = { at: '2026-03-04T10:00:00.000Z', reason: 'motivo-inventado' };
  const out = measured({
    cursor: 9,
    nodes: [
      { id: 'me', type: 'user', name: 'Tú', parent: null },
      { id: 'doubts', type: 'group', name: 'Bandeja', parent: 'me' },
      { id: 'doubts/una', type: 'leaf', name: 'Duda-inventada', parent: 'doubts' },
      // One with nothing wrong: 2 aspects, a branch, 4 leaves.
      { id: 'tienda', type: 'galaxy', name: 'Tienda-inventada', parent: 'me', ...sun('tienda/a', 'tienda/b') },
      { id: 'tienda/a', type: 'group', name: 'A', parent: 'tienda', ...sun('tienda/a/rama') },
      { id: 'tienda/b', type: 'group', name: 'B', parent: 'tienda', ...sun('tienda/b/0') },
      { id: 'tienda/a/rama', type: 'group', name: 'Rama', parent: 'tienda/a', ...sun('tienda/a/rama/0') },
      ...leaves('tienda/a/rama', 3),
      { id: 'tienda/b/0', type: 'leaf', name: 'Con cita', parent: 'tienda/b', body: `${words(200)}\n\n> «cita-inventada» — tú, 4 mar 2026` },
      { id: 'tienda/vieja', type: 'leaf', name: 'Vieja', parent: 'tienda', invalidated },
      // One with a fault of each kind.
      { id: 'casa', type: 'galaxy', name: 'Casa-inventada', parent: 'me', body: 'sin idea, y con un enlace a [[ninguna-parte]]' },
      ...leaves('casa', 8),
      { id: 'casa/sin-cuerpo', type: 'leaf', name: 'Sin cuerpo', parent: 'casa' },
    ],
    relations: [
      { from: 'tienda/a', to: 'casa', type: 'depende de', status: 'proposed' },
      { from: 'tienda/a', to: 'tienda/b', type: 'va antes de', status: 'proposed' },
    ],
    unplaced: [{ episode: 5, kind: 'structure.node', code: 'unknown-parent' }],
  });
  assert.deepEqual(JSON.parse(out), {
    projects: [
      { aspects: 2, branches: 1, leaves: 4, depth: 3, relations: 2, withoutBody: 0, withoutIdea: 0, medianWords: 101.5, crowded: 0, brokenLinks: 0, quotes: 1 },
      { aspects: 0, branches: 0, leaves: 9, depth: 1, relations: 1, withoutBody: 1, withoutIdea: 1, medianWords: 103.5, crowded: 1, brokenLinks: 1, quotes: 0 },
    ],
    relations: 2,
    doubts: 1,
    unplaced: 1,
  });
  for (const part of ['nventad', 'tienda', 'casa']) assert.ok(!out.includes(part), part);
});

test('without a file, or with one that is not a structure, it says so and ends with an error', () => {
  assert.throws(() => measured({ error: 'structure unavailable' }), /is not an answer of \/api\/structure/);
});
