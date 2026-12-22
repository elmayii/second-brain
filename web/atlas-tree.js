// From the structure of the Brain (docs/develop/reports/s03-b05.md, section 3) to the tree that the Atlas draws. Pure:
// no page and no fetch, so that the tests run it.

/**
 * @typedef {{ from: string, to: string, type: string, status?: string, reason?: string }} Relation
 * @typedef {{ id: string, type: string, name: string, parent: string | null, episodes: number[], text?: string,
 *   idea?: string, body?: string, saidBy?: string, memory?: string, url?: string, tags?: string[],
 *   invalidated?: { at?: string, reason?: string, replacedBy?: string } }} StructureNode
 * @typedef {StructureNode & { group: boolean, children: Node[], up: Node | null, path: Node[], leaves: number,
 *   relations: (Relation & { other: Node, out: boolean })[], substitute?: Node, sun?: Node }} Node
 */

/**
 * The tree, from `me` down by containment: a group holds its children, and the tray of doubts is one more group. Each
 * node carries its relations, from it and to it, with their state, and an invalidated one its substitute. What was not
 * placed is only a count. A node whose parent is not there hangs from the root: none is lost. A group with a body has a
 * sun, one more node at its centre, made here: its name is the idea of the group, and it is not a leaf.
 * @param {{ cursor: number, nodes: StructureNode[], relations: Relation[], unplaced: unknown[] }} structure
 * @returns {{ root: Node, nodes: Map<string, Node>, unplaced: number, cursor: number }}
 */
export function atlasTree(structure) {
  /** @type {Map<string, Node>} */
  const nodes = new Map();
  for (const node of structure.nodes) nodes.set(node.id, { ...node, group: node.type !== 'leaf', children: [], up: null, path: [], leaves: 0, relations: [] });
  let root = nodes.get('me');
  if (!root) {
    // The name that the projector gives to `me` (src/projector.ts): data of the Brain, which the page shows as it is.
    root = { id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [], group: true, children: [], up: null, path: [], leaves: 0, relations: [] };
    nodes.set('me', root);
  }
  for (const node of nodes.values()) {
    if (node === root) continue;
    node.up = (node.parent !== null && nodes.get(node.parent)) || root;
    node.up.children.push(node);
    node.up.group = true;
  }
  for (const group of [...nodes.values()]) {
    if (!group.group || !group.body) continue;
    // With a ~, which no id of the Brain has: the sun never takes the place of a node.
    const id = `${group.id}/~sun`;
    const name = group.idea ?? group.name;
    group.sun = { id, type: 'sun', name, parent: group.id, episodes: group.episodes, body: group.body, saidBy: 'inferred', group: false, children: [], up: group, path: [], leaves: 0, relations: [] };
    group.children.push(group.sun);
    nodes.set(id, group.sun);
  }
  // From the root, so that a loop of parents, which the projector does not allow, would leave its nodes out and not hang.
  (function walk(node, path) {
    node.path = [...path, node];
    for (const child of node.children) walk(child, node.path);
    node.leaves = node.group ? node.children.reduce((sum, child) => sum + child.leaves, 0) : node.type === 'sun' ? 0 : 1;
  })(root, []);
  for (const relation of structure.relations) {
    const from = nodes.get(relation.from);
    const to = nodes.get(relation.to);
    if (!from || !to) continue;
    from.relations.push({ ...relation, other: to, out: true });
    to.relations.push({ ...relation, other: from, out: false });
  }
  for (const node of nodes.values()) {
    const by = node.invalidated?.replacedBy;
    if (by !== undefined && nodes.has(by)) node.substitute = nodes.get(by);
  }
  return { root, nodes, unplaced: structure.unplaced.length, cursor: structure.cursor };
}
