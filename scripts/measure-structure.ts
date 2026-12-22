import fs from 'node:fs';

// The numbers of a structure, to tell whether a sleep ordered the chats well (README.md, «El ensayo»): an answer of
// GET /api/structure?node=me, in a file, as JSON. By project, in the order of the answer, and only numbers: what it
// says can be shown to anyone. What no longer holds is not counted.

type Node = { id: string; type: string; parent: string | null; idea?: string; body?: string; invalidated?: unknown };

const [file] = process.argv.slice(2);
if (file === undefined) {
  console.error('usage: node scripts/measure-structure.ts <file>');
  process.exit(2);
}
const { nodes: all, relations, unplaced } = JSON.parse(fs.readFileSync(file, 'utf8')) as { nodes: Node[]; relations: { from: string; to: string }[]; unplaced: unknown[] };
if (!Array.isArray(all)) throw new Error(`${file} is not an answer of /api/structure`);

const ids = new Set(all.map(({ id }) => id));
const nodes = all.filter(({ invalidated }) => !invalidated);
const childrenOf = (id: string) => nodes.filter(({ parent }) => parent === id);
const within = (node: Node, depth = 0): { node: Node; depth: number }[] => [{ node, depth }, ...childrenOf(node.id).flatMap((child) => within(child, depth + 1))];
const median = (numbers: number[]) => {
  const sorted = numbers.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return sorted.length === 0 ? 0 : (sorted[Math.ceil(middle) - 1] + sorted[Math.floor(middle)]) / 2;
};

const projects = childrenOf('me')
  .filter(({ id }) => id !== 'doubts')
  .map((project) => {
    const inside = within(project);
    const own = new Set(inside.map(({ node }) => node.id));
    const groups = inside.filter(({ node }) => node.type !== 'leaf');
    const leaves = inside.filter(({ node }) => node.type === 'leaf');
    const bodies = inside.flatMap(({ node }) => node.body ?? []);
    return {
      aspects: groups.filter(({ depth }) => depth === 1).length,
      branches: groups.filter(({ depth }) => depth > 1).length,
      leaves: leaves.length,
      depth: Math.max(...inside.map(({ depth }) => depth)),
      relations: relations.filter(({ from, to }) => own.has(from) || own.has(to)).length,
      withoutBody: inside.filter(({ node }) => !node.body).length,
      withoutIdea: groups.filter(({ node }) => !node.idea).length,
      medianWords: median(leaves.flatMap(({ node }) => node.body?.trim().split(/\s+/).length ?? [])),
      crowded: groups.filter(({ node }) => childrenOf(node.id).length > 7).length,
      brokenLinks: bodies.flatMap((body) => [...body.matchAll(/\[\[([^[\]]*)\]\]/g)]).filter(([, id]) => !ids.has(id)).length,
      quotes: bodies.flatMap((body) => [...body.matchAll(/«.+?» — (?:tú|la IA), \d/g)]).length,
    };
  });
console.log(JSON.stringify({ projects, relations: relations.length, doubts: childrenOf('doubts').length, unplaced: unplaced.length }, null, 2));
