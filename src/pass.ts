import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Episode, ListQuery, NewEpisode } from './log.ts';
import type { SearchHit, Structure } from './projector.ts';

// What the agent of the Brain needs wherever it runs, in the worker of the Mac (src/worker.ts) and in the method of the
// sleep (src/method.ts): the Brain as it sees it, its folder, its record, its cursor, and the structure caught up. The
// agent is one more client of the Brain: it never opens log.db and never talks to neo4j. The pass that placed the news
// with the whole structure in front was here until the Batch 17 of the Sprint 04: the round of the worker took its place.

export const AGENT = 'brain'; // its own events are not news
export const MAX_READ = 20; // episodes in a page, and in each read of the model
export const WAIT = 10_000; // for the structure to catch up with what was read
export const TRAY = 'doubts'; // where a doubt goes: its parent

// The whole chats and the maps that the engine of the extraction leaves are for the method (src/method.ts), and not news
// for the worker: it would cut them, and place them without it.
export const METHOD = ['chat', 'extraction.chats', 'extraction.connectors'];
export const ofMethod = ({ agent, kind }: Episode) => agent === 'extractor' && METHOD.includes(kind);

/** The Brain as its agent sees it. Every operation rejects when the Brain does not answer or refuses. */
export type BrainPort = {
  readEpisodes(query: ListQuery): Promise<Episode[]>;
  /** Whole and without what each node says, or with it, from a node down. */
  readStructure(node?: string): Promise<Structure>;
  /** Where to start: the nodes that best match `q`, each with its path. */
  search(q: string, limit?: number): Promise<{ nodes: SearchHit[] }>;
  writeEvent(event: NewEpisode): Promise<{ episode: Episode; created: boolean }>;
};

const MAX_TEXT = 2_000; // of every text of an episode that the model reads, in UTF-16 units

// From ../victus/src/engine.ts: the log puts no size on what a client writes, and all of it would go to the model.
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  // toWellFormed: a cut through an emoji leaves half of it, and that is not valid text.
  return `${text.slice(0, max).toWellFormed()}… [cut: ${max} of ${text.length} characters]`;
}

export function bounded(episode: Episode, max = MAX_TEXT): Episode {
  const metadata = JSON.stringify(episode.metadata);
  return {
    ...episode,
    source: cut(episode.source, max),
    kind: cut(episode.kind, max),
    content: cut(episode.content, max),
    externalId: episode.externalId && cut(episode.externalId, max),
    // As its JSON text, because half an object is not an object.
    metadata: metadata.length > max ? { cut: cut(metadata, max) } : episode.metadata,
  };
}

/** SECOND_BRAIN_AGENT_HOME, where the cursor and agent.jsonl live. Empty counts as not set. */
export const agentHome = (env: NodeJS.ProcessEnv) => env.SECOND_BRAIN_AGENT_HOME || path.join(os.homedir(), '.second-brain-agent');

const cursorFile = (home: string) => path.join(home, 'cursor');

/** A writer of facts in home/agent.jsonl, one JSON line each, with its time: ids, codes and counts, never a content. */
export const record = (home: string) => (fact: Record<string, unknown>) =>
  fs.appendFileSync(path.join(home, 'agent.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...fact })}\n`);

/** The id of the last episode a pass already went through. 0 without the file: the log is read from the start. */
export function readCursor(home: string): number {
  let text: string;
  try {
    text = fs.readFileSync(cursorFile(home), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const cursor = Number(text);
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error(`${cursorFile(home)} does not hold an episode id`);
  return cursor;
}

export function saveCursor(home: string, id: number): void {
  // Written aside and renamed: a pass cut short never leaves half a number.
  fs.writeFileSync(`${cursorFile(home)}.tmp`, `${id}\n`);
  fs.renameSync(`${cursorFile(home)}.tmp`, cursorFile(home));
}

// What made a round of the worker fail, as a code: the message of what failed can quote what was read.
export class RoundFailure extends Error {
  code: string;
  constructor(code: string, cause?: unknown) {
    super(`the round failed: ${code}`, { cause });
    this.code = code;
  }
}

export async function step<T>(code: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw cause instanceof RoundFailure ? cause : new RoundFailure(code, cause);
  }
}

/** home/sleep.lock holds the pid of a heavy sleep while it runs. One whose process is gone does not count. */
export function sleeping(home: string): boolean {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(path.join(home, 'sleep.lock'), 'utf8'));
  } catch {
    return false;
  }
  try {
    return Number.isSafeInteger(pid) && pid > 0 && process.kill(pid, 0);
  } catch (error) {
    // EPERM: it is there, and of another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// The structure up to the last episode read: placing against an older one would place what is there already.
export async function caughtUp(brain: BrainPort, last: number, wait: number, node?: string): Promise<Structure> {
  const until = Date.now() + wait;
  for (;;) {
    const structure = await step('read-structure', () => brain.readStructure(node));
    if (structure.cursor >= last) return structure;
    if (Date.now() >= until) throw new RoundFailure('structure-behind');
    await sleep(Math.min(250, until - Date.now()));
  }
}
