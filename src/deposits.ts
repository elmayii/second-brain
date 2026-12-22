import { z } from 'zod';
import { newEpisodeSchema, parse } from './log.ts';
import type { Episode, Log } from './log.ts';

// A note that an AI of the user leaves in the Brain, and what each AI has left there
// (docs/superpowers/specs/2026-12-19-fuentes-activas-design.md, 5.2 and 5.3). Filter 1 runs here, without a model: what is
// the same said in other words is for the agent of the Brain to see when it places the note.

export const depositSchema = z
  .object({
    content: newEpisodeSchema.shape.content,
    scope: z.string().min(1),
    title: z.string().min(1),
    key: z.string().min(1),
    // The rule of occurredAt: coveredUntil becomes the occurredAt of the deposit.
    coveredFrom: newEpisodeSchema.shape.occurredAt,
    coveredUntil: newEpisodeSchema.shape.occurredAt,
  })
  .strict();
export const myDepositsSchema = z.object({}).strict();

const WINDOW = 30 * 24 * 60 * 60 * 1000; // how far back a note is compared
const SIZE = 5; // words in a piece: fewer would match common phrases, more would break on a small change
const KNOWN = 0.9; // the share of the pieces of a note already deposited that makes it known
const LATEST = 5; // deposits of a scope that my_deposits lists

export type Deposited =
  | { deposited: true; episode: Episode; hint: string }
  | { deposited: false; reason: 'same-key' | 'same-text' | 'mostly-known'; known: number[]; share?: number; hint: string };

// Lower case, without accents or signs: what is left is the words.
const words = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** The pieces of a text: every run of five words in a row. A text of fewer words is one piece, and one of none, none. */
export function shingles(text: string): Set<string> {
  const all = words(text);
  if (all.length < SIZE) return new Set(all.length > 0 ? [all.join(' ')] : []);
  return new Set(all.slice(SIZE - 1).map((_, i) => all.slice(i, i + SIZE).join(' ')));
}

function refused(reason: 'same-key' | 'same-text' | 'mostly-known', known: number[], share?: number): Deposited {
  const which = known.join(', ');
  const hint = {
    'same-key': `This key was already deposited, as episode ${which}: nothing was written. New content needs a new key.`,
    'same-text': `The Brain already has this text, in episode ${which}: nothing was written. Do not deposit it again.`,
    'mostly-known': `Most of this note is already in the Brain, in episodes ${which}: nothing was written. Deposit only what is new.`,
  }[reason];
  return { deposited: false, reason, known, ...(share !== undefined && { share }), hint };
}

/** Filter 1, and the deposit when it passes. `now` is for the tests: the window of 30 days ends there. */
export function deposit(log: Log, input: unknown, agent: string, now = new Date()): Deposited {
  const note = parse(depositSchema, input);
  const same = log.depositsOf(agent).find((episode) => episode.externalId === note.key);
  if (same) return refused('same-key', [same.id]);

  // shortcut: every recent deposit is cut into pieces on each call, fine for hundreds a month; past that, keep the pieces in a table.
  const recent = log.depositsSince(new Date(now.getTime() - WINDOW).toISOString());
  const text = words(note.content).join(' ');
  const twin = recent.find((episode) => words(episode.content).join(' ') === text);
  if (twin) return refused('same-text', [twin.id]);

  const pieces = shingles(note.content);
  const shared = recent
    .map((episode) => {
      const theirs = shingles(episode.content);
      return { id: episode.id, pieces: [...pieces].filter((piece) => theirs.has(piece)) };
    })
    .filter(({ pieces }) => pieces.length > 0);
  const known = new Set(shared.flatMap(({ pieces }) => pieces));
  const share = pieces.size > 0 ? known.size / pieces.size : 0;
  if (share >= KNOWN) {
    shared.sort((a, b) => b.pieces.length - a.pieces.length || b.id - a.id);
    return refused('mostly-known', shared.slice(0, 3).map(({ id }) => id), Math.round(share * 100) / 100);
  }

  const { scope, title, key, coveredFrom, coveredUntil } = note;
  const { episode, created } = log.append(
    {
      kind: 'deposit',
      content: note.content,
      occurredAt: coveredUntil,
      metadata: { scope, title, ...(coveredFrom && { coveredFrom }), ...(coveredUntil && { coveredUntil }) },
      externalId: key,
    },
    agent,
  );
  // The key was taken by an episode that is not a deposit of this agent: the log keeps the one it had.
  if (!created) return refused('same-key', [episode.id]);
  return {
    deposited: true,
    episode,
    hint: `Deposited as episode ${episode.id}. The Brain places it on its own: deposit the next topic, one note per topic.`,
  };
}

const field = (episode: Episode, name: string) => {
  const value = episode.metadata?.[name];
  return typeof value === 'string' ? value : null;
};

/** What an agent has deposited, by scope: the scope with the newest deposit first. */
export function myDeposits(log: Log, agent: string) {
  const byScope = new Map<string | null, Episode[]>();
  for (const episode of log.depositsOf(agent)) {
    const scope = field(episode, 'scope');
    byScope.set(scope, [...(byScope.get(scope) ?? []), episode]);
  }
  const scopes = [...byScope].map(([scope, episodes]) => {
    const covered = episodes.map((episode) => field(episode, 'coveredUntil')).filter((value) => value !== null);
    const last = episodes.at(-1)!;
    return {
      scope,
      count: episodes.length,
      lastRecordedAt: last.recordedAt,
      coveredUntil: covered.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null,
      latest: episodes
        .slice(-LATEST)
        .reverse()
        .map((episode) => ({ id: episode.id, title: field(episode, 'title'), key: episode.externalId, recordedAt: episode.recordedAt })),
      newest: last.id,
    };
  });
  scopes.sort((a, b) => b.newest - a.newest);
  return {
    scopes: scopes.map(({ newest, ...scope }) => scope),
    hint: 'Deposit only what happened after coveredUntil, or after lastRecordedAt, in each scope: one note per topic, with a stable key such as <chat>:<date>:<topic>.',
  };
}
