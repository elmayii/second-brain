import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Episode, Log } from './log.ts';

// The graph is derived from the log, episode by episode, and everything the projector needs to know is in Neo4j: the
// cursor too. A Neo4j that comes back empty is filled again from the first episode, and nobody has to say so.

const INTERVAL = 1000; // between two cycles, and between two attempts
const TIMEOUT = 5000; // for each request: a paused Neo4j accepts the connection and never answers

// The log takes these events like any other, whatever they say and whoever writes them: their shape and their author
// are looked at here.
const WRITER = 'brain'; // the agent of the Brain, the only one whose events declare the structure; it comes from its token
export const nodeId = z.string().regex(/^[a-z0-9][a-z0-9:_./-]{0,127}$/);
const text = z.string().min(1);
// The ids of the episodes it comes from. Safe integers only: a larger one would not reach Neo4j as an integer.
const episodes = z.array(z.number().int().positive()).min(1);
// What a node says: its text in a line, its body in Markdown, and the idea of a group, which names its centre.
const says = { text: text.optional(), idea: text.optional(), body: text.optional() };
// Exported for the agent of the Brain, which checks what its model answers against the same shape.
export const declarationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('structure.node'),
    content: z.string(),
    metadata: z.object({
      node: nodeId,
      type: text,
      parent: nodeId,
      episodes,
      ...says,
      saidBy: z.enum(['user', 'source', 'ai', 'inferred']).optional(),
      memory: z.enum(['identity', 'decision', 'knowledge', 'episodic']).optional(),
      // Not z.url(), which trims what it gives back: the graph keeps the text as it came.
      url: z.string().refine((url) => URL.canParse(url)).optional(),
      tags: z.array(text).min(1).optional(),
    }),
  }),
  // A declaration never changes a node that is there: this does, and only in what it brings. Its name is the content.
  z.object({ kind: z.literal('structure.revise'), content: z.string(), metadata: z.object({ node: nodeId, episodes, ...says }) }),
  // Every relation is born proposed, with its reason if it brings one.
  z.object({ kind: z.literal('structure.relation'), metadata: z.object({ from: nodeId, to: nodeId, type: text, reason: text.optional() }) }),
  // Nothing is ever deleted: a node moves to another parent, or is invalidated where it is.
  z.object({ kind: z.literal('structure.move'), metadata: z.object({ node: nodeId, parent: nodeId }) }),
  z.object({
    kind: z.literal('structure.invalidate'),
    metadata: z
      .object({ node: nodeId, reason: text, replacement: nodeId.optional() })
      .refine(({ node, replacement }) => replacement !== node),
  }),
  // A relation moves on once, from proposed: proposed is not a verdict.
  z.object({
    kind: z.literal('structure.verdict'),
    metadata: z.object({ from: nodeId, to: nodeId, type: text, status: z.enum(['accepted', 'rejected']), reason: text }),
  }),
]);

// What an episode declares about the structure, and only that. Undefined for another kind, for another agent and for an
// event out of shape. structure.contains is retired: it declares nothing. Whether the graph lets it do anything is for
// APPLY to say: the root, a node that is not there, a cycle.
export const declaration = (episode: Episode) => (episode.agent === WRITER ? declarationSchema.safeParse(episode).data : undefined);

// Why an event that says it is about the structure declares nothing, as far as its author and its shape tell: who comes
// first, then the shape. The graph gives the other reasons, in APPLY. Undefined for what declares and for any other kind.
export function unplaced(episode: Episode): 'not-brain' | 'retired' | 'malformed' | undefined {
  if (!episode.kind.startsWith('structure.')) return undefined;
  if (episode.agent !== WRITER) return 'not-brain';
  if (episode.kind === 'structure.contains') return 'retired';
  return declaration(episode) ? undefined : 'malformed';
}

const CURSOR = 'MATCH (p:Projector) RETURN p.cursor';

// A constraint and data do not fit in one transaction, so each of these is a request, and the cursor comes last.
// A request cut by its time limit may still run later, after another one like it: the last statement never leaves two
// projectors, whatever the order.
const SETUP = [
  'CREATE CONSTRAINT episode_id IF NOT EXISTS FOR (e:Episode) REQUIRE e.id IS UNIQUE',
  'CREATE CONSTRAINT structure_node_id IF NOT EXISTS FOR (n:StructureNode) REQUIRE n.id IS UNIQUE',
  'CREATE CONSTRAINT projector_cursor IF NOT EXISTS FOR (p:Projector) REQUIRE p.cursor IS UNIQUE',
  // The user, at the top of everything: the only node without a parent and without an origin, and no event makes it.
  "MERGE (n:StructureNode {id: 'me'}) ON CREATE SET n.type = 'user', n.name = 'Tú'",
  'MERGE (p:Projector {cursor: 0}) WITH p MATCH (other:Projector) WHERE other <> p DELETE p',
];

// One statement is one transaction: the episode, what it declares, the origins it hangs and the cursor move together or
// not at all. It returns a row only if the cursor was still the one that was read.
// `+ 0` is what makes that check true: Neo4j reads without locking, and only a value computed from the old one takes
// the lock first. Compared before the lock, a cursor that another write is moving would still look right.
// The structure is applied only by an episode that is new to the graph: one that is there already was applied in its
// turn, and applying it again over a later graph could place what it could not place then. Its reason too: an episode
// applied again keeps the one it got in its turn, and a node it made does not make it already-declared.
// Each rule of the structure goes in its own CALL without RETURN, which always gives back the row it took. A MATCH out
// here that found nothing would drop the row and keep the write, and the cursor would look like another one's.
// A node is placed once, under a parent that is there, and from origins that came before it in the log: they are all in
// the graph, because the episodes are applied in order. What it would need and is missing leaves it out, whole, and its
// episode says why: the first reason of the table that holds, in the order of the CASE. The same with a revision,
// a move, an invalidation and a verdict: each does all it says or nothing.
const APPLY = `
  MATCH (p:Projector)
  SET p.cursor = p.cursor + 0
  WITH p WHERE p.cursor = $cursor
  SET p.cursor = $episode.id
  WITH p, NOT EXISTS { (:Episode {id: $episode.id}) } AS fresh
  MERGE (e:Episode {id: $episode.id})
  WITH p, fresh, e, e.unplaced AS kept
  SET e = $episode
  SET e.unplaced = CASE WHEN fresh THEN $unplaced ELSE kept END
  WITH p, fresh, e
  CALL (fresh, e) {
    WITH $declared AS declared, e WHERE fresh AND declared.kind = 'structure.node'
    WITH declared, e, CASE
      WHEN EXISTS { (:StructureNode {id: declared.metadata.node}) } THEN 'already-declared'
      WHEN NOT EXISTS { (:StructureNode {id: declared.metadata.parent}) } THEN 'unknown-parent'
      WHEN NOT all(id IN declared.metadata.episodes WHERE id < $episode.id AND EXISTS { (:Episode {id: id}) }) THEN 'missing-origin'
    END AS unplaced
    SET e.unplaced = unplaced
    WITH declared WHERE unplaced IS NULL
    MATCH (parent:StructureNode {id: declared.metadata.parent})
    CREATE (parent)-[:CONTAINS]->(n:StructureNode {id: declared.metadata.node, type: declared.metadata.type, name: declared.content})
    SET n.text = declared.metadata.text, n.idea = declared.metadata.idea, n.body = declared.metadata.body,
      n.saidBy = declared.metadata.saidBy, n.memory = declared.metadata.memory, n.url = declared.metadata.url,
      n.tags = declared.metadata.tags
    WITH n, declared
    UNWIND declared.metadata.episodes AS id
    MATCH (origin:Episode {id: id})
    MERGE (n)-[:HAS_EPISODE]->(origin)
  }
  CALL (fresh, e) {
    WITH $declared AS declared, e WHERE fresh AND declared.kind = 'structure.revise'
    WITH declared, e, CASE
      WHEN declared.metadata.node = 'me' THEN 'root'
      WHEN NOT EXISTS { (:StructureNode {id: declared.metadata.node}) } THEN 'unknown-node'
      WHEN EXISTS { (n:StructureNode {id: declared.metadata.node}) WHERE n.invalidatedAt IS NOT NULL } THEN 'already-invalidated'
      WHEN NOT all(id IN declared.metadata.episodes WHERE id < $episode.id AND EXISTS { (:Episode {id: id}) }) THEN 'missing-origin'
    END AS unplaced
    SET e.unplaced = unplaced
    WITH declared WHERE unplaced IS NULL
    MATCH (n:StructureNode {id: declared.metadata.node})
    // What it does not bring stays, its origins too. What it said before is in the log.
    SET n.name = declared.content, n.text = coalesce(declared.metadata.text, n.text),
      n.idea = coalesce(declared.metadata.idea, n.idea), n.body = coalesce(declared.metadata.body, n.body)
    WITH n, declared
    UNWIND declared.metadata.episodes AS id
    MATCH (origin:Episode {id: id})
    MERGE (n)-[:HAS_EPISODE]->(origin)
  }
  CALL (fresh, e) {
    WITH $declared AS declared, e WHERE fresh AND declared.kind = 'structure.relation'
    // A relation that is there has both its ends: the two reasons never hold together.
    WITH declared, e, CASE
      WHEN EXISTS { (:StructureNode {id: declared.metadata.from})-[:RELATION {type: declared.metadata.type}]->(:StructureNode {id: declared.metadata.to}) }
        THEN 'already-declared'
      WHEN NOT EXISTS { (:StructureNode {id: declared.metadata.from}) } OR NOT EXISTS { (:StructureNode {id: declared.metadata.to}) }
        THEN 'unknown-node'
    END AS unplaced
    SET e.unplaced = unplaced
    WITH declared WHERE unplaced IS NULL
    MATCH (from:StructureNode {id: declared.metadata.from})
    MATCH (to:StructureNode {id: declared.metadata.to})
    MERGE (from)-[r:RELATION {type: declared.metadata.type}]->(to)
    SET r.status = 'proposed', r.reason = declared.metadata.reason
  }
  CALL (fresh, e) {
    WITH $declared AS declared, e WHERE fresh AND declared.kind = 'structure.move'
    // The node keeps exactly one parent, and never goes inside itself: the parent is not the node, nor anything in it.
    WITH declared, e, CASE
      WHEN declared.metadata.node = 'me' THEN 'root'
      WHEN NOT EXISTS { (:StructureNode {id: declared.metadata.node}) } THEN 'unknown-node'
      WHEN NOT EXISTS { (:StructureNode {id: declared.metadata.parent}) } THEN 'unknown-parent'
      WHEN EXISTS { (:StructureNode {id: declared.metadata.parent})-[:CONTAINS]->(:StructureNode {id: declared.metadata.node}) } THEN 'already-there'
      WHEN EXISTS { (:StructureNode {id: declared.metadata.node})-[:CONTAINS*0..]->(:StructureNode {id: declared.metadata.parent}) } THEN 'cycle'
    END AS unplaced
    SET e.unplaced = unplaced
    WITH declared WHERE unplaced IS NULL
    MATCH ()-[old:CONTAINS]->(n:StructureNode {id: declared.metadata.node})
    MATCH (parent:StructureNode {id: declared.metadata.parent})
    DELETE old
    CREATE (parent)-[:CONTAINS]->(n)
  }
  CALL (fresh, e) {
    WITH $declared AS declared, e WHERE fresh AND declared.kind = 'structure.invalidate'
    // Once, and for good: what it contains is not touched, and nothing here looks at what is invalidated.
    WITH declared, e, CASE
      WHEN declared.metadata.node = 'me' THEN 'root'
      WHEN NOT EXISTS { (:StructureNode {id: declared.metadata.node}) } THEN 'unknown-node'
      WHEN EXISTS { (n:StructureNode {id: declared.metadata.node}) WHERE n.invalidatedAt IS NOT NULL } THEN 'already-invalidated'
      WHEN declared.metadata.replacement IS NOT NULL AND NOT EXISTS { (:StructureNode {id: declared.metadata.replacement}) }
        THEN 'unknown-replacement'
    END AS unplaced
    SET e.unplaced = unplaced
    WITH declared WHERE unplaced IS NULL
    MATCH (n:StructureNode {id: declared.metadata.node})
    SET n.invalidatedAt = $episode.occurredAt, n.invalidatedReason = declared.metadata.reason, n.replacedBy = declared.metadata.replacement
  }
  CALL (fresh, e) {
    WITH $declared AS declared, e WHERE fresh AND declared.kind = 'structure.verdict'
    OPTIONAL MATCH (:StructureNode {id: declared.metadata.from})-[r:RELATION {type: declared.metadata.type}]->(:StructureNode {id: declared.metadata.to})
    WITH declared, e, r, CASE WHEN r IS NULL THEN 'unknown-relation' WHEN r.status <> 'proposed' THEN 'already-decided' END AS unplaced
    SET e.unplaced = unplaced
    WITH declared, r WHERE unplaced IS NULL
    // Only the reason of the state it is in: the one before is in the log.
    SET r.status = declared.metadata.status, r.reason = declared.metadata.reason
  }
  RETURN p.cursor`;

// What an agent reads of the structure: every node with its parent, its fields and its origins, every relation with its
// state, why each event that placed nothing did not, and the cursor all of it is up to.
export type Structure = {
  cursor: number;
  nodes: Record<string, unknown>[];
  relations: Record<string, unknown>[];
  unplaced: Record<string, unknown>[];
};

// Created on every start, not only with the first cycle: a graph made before it existed gets it too. Neo4j fills it in the
// background, and keeps it up to date with every write.
const INDEX = 'CREATE FULLTEXT INDEX structure_text IF NOT EXISTS FOR (n:StructureNode) ON EACH [n.name, n.idea, n.text, n.body]';

// A node that search finds: where it is, by the names from the root down to its parent, and no body.
export type SearchHit = { id: string; type: string; name: string; path: string[]; score: number };

/** Lucene reads these signs, and AND, OR and NOT as whole words, as its own syntax: what a client writes is only text. */
export const escapeLucene = (q: string) => q.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, '\\$&').replace(/\b(AND|OR|NOT)\b/g, (word) => word.toLowerCase());

// The best first, and only what is still valid. Its path is the one from the root: in a tree there is only one.
const SEARCH = `
  CALL db.index.fulltext.queryNodes('structure_text', $q) YIELD node, score
  WITH node, score WHERE node.invalidatedAt IS NULL
  ORDER BY score DESC LIMIT $limit
  OPTIONAL MATCH path = (:StructureNode {id: 'me'})-[:CONTAINS*0..]->(node)
  WITH node, score, head(collect([n IN nodes(path)[..-1] | n.name])) AS path
  RETURN node.id, node.type, node.name, coalesce(path, []), score
  ORDER BY score DESC`;

// One statement, so that everything comes from the same graph. Neo4j reads without locking, though, and alone that
// would not be enough: the write of an episode could land between two of its reads. The lock on the cursor, taken as
// APPLY takes it, leaves every write of the projector all in or all out, and the cursor says up to where.
// Asked for a node, it gives that one and everything in it, with their bodies. Without one, all of them and no body: who
// places something reads it whole each time, and the bodies weigh more than everything else.
const read = (whole: boolean) => `
  MATCH (p:Projector)
  SET p.cursor = p.cursor + 0
  WITH p
  CALL () {
    MATCH ${whole ? '(n:StructureNode)' : '(:StructureNode {id: $node})-[:CONTAINS*0..]->(n:StructureNode)'}
    OPTIONAL MATCH (parent:StructureNode)-[:CONTAINS]->(n)
    WITH n, parent ORDER BY n.id
    RETURN collect([n.id, n.type, n.name, parent.id, COLLECT { MATCH (n)-[:HAS_EPISODE]->(e:Episode) RETURN e.id ORDER BY e.id },
      n.text, n.saidBy, n.memory, n.url, n.tags, n.invalidatedAt, n.invalidatedReason, n.replacedBy, n.idea${whole ? '' : ', n.body'}]) AS nodes
  }
  CALL () {
    MATCH (from:StructureNode)-[r:RELATION]->(to:StructureNode)
    WITH from, r, to ORDER BY from.id, to.id, r.type
    RETURN collect([from.id, to.id, r.type, r.status, r.reason]) AS relations
  }
  CALL () {
    MATCH (e:Episode) WHERE e.unplaced IS NOT NULL
    WITH e ORDER BY e.id
    RETURN collect([e.id, e.kind, e.unplaced]) AS unplaced
  }
  RETURN p.cursor, nodes, relations, unplaced`;

// As in the graph, what was never set is not there: it is left out, never sent as null.
const given = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null));

// Only a code or a name: the message of an error can quote what was sent.
function reason(err: unknown): string {
  const { name, code, cause } = err as Error & { code?: unknown; cause?: { code?: unknown } };
  return String(cause?.code ?? (typeof code === 'string' ? code : name));
}

export function startProjector(
  log: Log,
  url: string,
  password?: string,
): { stop(): Promise<void>; structure(node?: string): Promise<Structure>; search(q: string, limit: number): Promise<SearchHit[]> } {
  const stopping = new AbortController();
  // The image gives the password to one user, and it is always this one.
  const credentials = password && { authorization: `Basic ${Buffer.from(`neo4j:${password}`).toString('base64')}` };

  async function query(statement: string, parameters: object = {}): Promise<unknown[][]> {
    const res = await fetch(new URL('/db/neo4j/query/v2', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...credentials },
      body: JSON.stringify({ statement, parameters }),
      signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(TIMEOUT)]),
    });
    const { data, errors } = (await res.json()) as { data?: { values: unknown[][] }; errors?: { code: string }[] };
    // The status is not enough: an error found while the statement runs comes inside a 202.
    if (errors?.length || !data) throw new Error('rejected', { cause: errors?.[0] ?? { code: `HTTP ${res.status}` } });
    return data.values;
  }

  let indexed = false;

  // Applies everything the log has after the cursor.
  async function cycle(): Promise<void> {
    const [row] = await query(CURSOR);
    // A graph without its cursor is a new one, also when its volume went while brain ran: it needs the index again.
    if (!indexed || !row) indexed = (await query(INDEX), true);
    if (!row) for (const statement of SETUP) await query(statement);
    let cursor = row ? Number(row[0]) : 0;
    while (!stopping.signal.aborted) {
      // One at a time: an episode takes up to 2 MiB, and the log is read on the thread that answers the requests.
      const [episode] = log.list({ after: cursor, limit: 1 });
      if (!episode) return;
      const { id, kind, source, agent, occurredAt, recordedAt, metadata } = episode;
      // Any text, also an empty one. Another value leaves no title: undefined is not sent.
      const title = typeof metadata?.title === 'string' ? metadata.title : undefined;
      const applied = await query(APPLY, {
        cursor,
        episode: { id, kind, source, agent, occurredAt, recordedAt, title },
        declared: declaration(episode) ?? null, // a parameter that is left out is an error
        unplaced: unplaced(episode) ?? null,
      });
      // Not the cursor that was read: the next cycle reads it again.
      if (applied.length === 0) return;
      cursor = id;
    }
  }

  async function run(): Promise<void> {
    let failing = false;
    while (!stopping.signal.aborted) {
      try {
        await cycle();
        if (failing) console.error('projector: writing to neo4j again');
        failing = false;
      } catch (err) {
        // Whatever it was, the cursor did not move: the same episode is tried again.
        if (!failing && !stopping.signal.aborted) console.error(`projector: cannot write to neo4j (${reason(err)}), will keep trying`);
        failing = true;
      }
      await sleep(INTERVAL, undefined, { signal: stopping.signal }).catch(() => {});
    }
  }

  // With the same time limit as a write. A failure is not said here: the cycle already says once that neo4j is not there.
  async function structure(node?: string): Promise<Structure> {
    const [row] = await query(read(node === undefined), { node });
    // Before the first cycle there is no cursor and no root yet: there is nothing to read.
    if (!row) throw new Error('no cursor yet');
    const [cursor, nodes, relations, unplaced] = row as [number, unknown[][], unknown[][], unknown[][]];
    return {
      cursor,
      nodes: nodes.map(([id, type, name, parent, episodes, text, saidBy, memory, url, tags, at, reason, replacedBy, idea, body = null]) => ({
        id,
        type,
        name,
        parent, // null for the root, and only for it
        episodes,
        ...given({ text, idea, body, saidBy, memory, url, tags }),
        ...(at !== null && { invalidated: given({ at, reason, replacedBy }) }),
      })),
      relations: relations.map(([from, to, type, status, reason]) => ({ from, to, type, ...given({ status, reason }) })),
      unplaced: unplaced.map(([episode, kind, code]) => ({ episode, kind, code })),
    };
  }

  // With the same time limit as a read of the structure. A query of signs alone has nothing to look for, and is not sent.
  async function search(q: string, limit: number): Promise<SearchHit[]> {
    if (!/[\p{L}\p{N}]/u.test(q)) return [];
    const rows = await query(SEARCH, { q: escapeLucene(q), limit });
    return rows.map(([id, type, name, path, score]) => ({ id, type, name, path, score }) as SearchHit);
  }

  const running = run();
  return {
    structure,
    search,
    // Once this resolves, the projector does not touch the log again.
    stop() {
      stopping.abort();
      return running;
    },
  };
}
