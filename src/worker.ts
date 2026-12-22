import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { brainClient } from './brain-client.ts';
import type { Recipe } from './claude.ts';
import { claudeAnswerer, claudeEngine, claudeProcessor } from './claude.ts';
import { newEpisodeSchema } from './log.ts';
import type { Episode, Job, NewEpisode } from './log.ts';
import { ANSWERS, checkText, flat, idOf, recipe, spoken } from './method.ts';
import { agentHome, AGENT, bounded, caughtUp, MAX_READ, ofMethod, readCursor, record, RoundFailure, saveCursor, sleeping, step, TRAY, WAIT } from './pass.ts';
import type { BrainPort } from './pass.ts';
import { declarationSchema, nodeId } from './projector.ts';
import type { Structure } from './projector.ts';

// The worker of the Mac (docs/superpowers/specs/2026-12-19-fuentes-activas-design.md, 6.3 and 6.4): a long-running agent
// of the Brain. It claims from the queue the questions of the sources and answers them; it processes what arrives in the
// log, one episode after another, against what is there already; and once a day it writes again the suns of the groups
// that it touched. It is one more client of the Brain, with the token brain. Run by hand, or from the web:
// `node src/worker.ts`.

/** What the worker asks of the Brain: the reads of its model, the writes of what it processes, and the queue. */
export type WorkerBrain = BrainPort & {
  claimJob(): Promise<Job | null>;
  finishJob(job: number, answer: string, nodes: string[]): Promise<unknown>;
};

/** The three reads of the models of the worker. */
export type Reads = Pick<BrainPort, 'search' | 'readStructure' | 'readEpisodes'>;

/** One run of the model that answers: the question, and the three reads. What it answers is checked here. */
export type Answerer = (run: { question: string; read: Reads }) => Promise<unknown>;
export const answerSchema = z.object({ answer: z.string().min(1), nodes: z.array(z.string()) });

/**
 * One run of the model that processes: an episode, the day its quotes have, the three reads and, the second time, what
 * it answered and what was wrong in it. What it answers is checked here.
 */
export type Processor = (run: { episode: Episode; day: string; read: Reads; again?: { answered: unknown; faults: string[] } }) => Promise<unknown>;

/** The engine of Claude Code: one run of a recipe, with its facts to `note`. */
export type Engine = (recipe: Recipe, note: (fact: Record<string, unknown>) => void) => Promise<unknown>;

const text = z.string().min(1);
/** What the model that processes decides of an episode: what is kept of it, and how. Nothing is a list without one. */
export const processedSchema = z.object({
  operations: z
    .array(
      z.discriminatedUnion('op', [
        z.object({ op: z.literal('nothing'), reason: text }),
        z.object({
          op: z.literal('leaf'),
          id: text,
          parent: text,
          name: text,
          text,
          body: text,
          memory: z.enum(['identity', 'decision', 'knowledge', 'episodic']).optional(),
        }),
        z.object({ op: z.literal('extend'), id: text, body: text, text: text.optional() }),
        z.object({ op: z.literal('relation'), from: text, to: text, type: text, reason: text }),
        z.object({ op: z.literal('doubt'), name: text, text: text.optional() }),
      ]),
    )
    .max(MAX_READ),
});
type Processed = z.infer<typeof processedSchema>;

export const workerConfigSchema = z
  .object({
    concurrency: z.number().int().min(1).max(4),
    notesEveryMinutes: z.number().int().min(1).max(1440),
    dailyBudgetUsd: z.number().min(0).nullable(),
  })
  .strict();
export type WorkerConfig = z.infer<typeof workerConfigSchema>;
export const DEFAULTS: WorkerConfig = { concurrency: 2, notesEveryMinutes: 5, dailyBudgetUsd: null };

const EVERY = 2_000; // between two claims: cheap, without a model, and how the Brain knows the worker is there
const ATTEMPTS = 2; // a question that fails this many times is answered with why
const MAX_EPISODE = 50_000; // of every text of the episode that the model processes, in UTF-16 units
const MAX_REASON = 300; // of the reason of a "nothing", which goes to agent.jsonl
const OPENINGS = ['**Conclusión.**', '**Sin cerrar.**']; // of a report, docs/METODO.md, section 5

/** worker.json, read on every turn. A value out of its limits is not taken: its default is, and it is said in `ignored`. */
export function readWorkerConfig(home: string): { config: WorkerConfig; ignored: string[] } {
  let given: Record<string, unknown>;
  try {
    given = JSON.parse(fs.readFileSync(path.join(home, 'worker.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { config: { ...DEFAULTS }, ignored: [] };
    return { config: { ...DEFAULTS }, ignored: ['worker.json'] };
  }
  const config = { ...DEFAULTS };
  const ignored: string[] = [];
  for (const field of Object.keys(DEFAULTS) as (keyof WorkerConfig)[]) {
    if (!(field in given)) continue;
    const parsed = workerConfigSchema.shape[field].safeParse(given[field]);
    if (parsed.success) (config as Record<string, unknown>)[field] = parsed.data;
    else ignored.push(field);
  }
  return { config, ignored };
}

/** What the model of the worker cost today, on this Mac's calendar: only its runs, never those of a pass or a sleep. */
export function spentToday(home: string, now = new Date()): number {
  const file = path.join(home, 'agent.jsonl');
  if (!fs.existsSync(file)) return 0;
  const today = now.toDateString();
  // shortcut: agent.jsonl is read whole on every question; when it grows to many MB, keep a running sum per day.
  let spent = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"worker"')) continue;
    const fact = JSON.parse(line);
    if (fact.of === 'worker' && fact.fact === 'answered' && new Date(fact.at).toDateString() === today) spent += fact.costUsd ?? 0;
  }
  return Math.round(spent * 1e6) / 1e6;
}

const LIMIT =
  "The agent of the Brain has reached today's spending limit, so this question was not answered. Ask again tomorrow, or raise the limit in the local web of the Brain.";

/** The local day of `when`, as YYYY-MM-DD: the suns are written again once in each, and a map of ChatGPT has its own. */
export const dayOf = (when: Date) => `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`;

// home/touched.json: the groups that the worker touched, each with the episodes that touched it, and the last day their
// suns were written again.
const touchedSchema = z.object({ groups: z.record(z.string(), z.array(z.number().int().positive()).min(1)), rewritten: z.string().optional() });
type Touched = z.infer<typeof touchedSchema>;
const touchedFile = (home: string) => path.join(home, 'touched.json');

export function readTouched(home: string): Touched {
  try {
    return touchedSchema.parse(JSON.parse(fs.readFileSync(touchedFile(home), 'utf8')));
  } catch {
    // Without it, or broken: no group waits. Its suns are written again the next time one of them is touched.
    return { groups: {} };
  }
}

function saveTouched(home: string, touched: Touched): void {
  // Written aside and renamed, as the cursor.
  fs.writeFileSync(`${touchedFile(home)}.tmp`, `${JSON.stringify(touched)}\n`);
  fs.renameSync(`${touchedFile(home)}.tmp`, touchedFile(home));
}

/** Whether the suns are due: groups wait, and today they were not written again yet. */
export const sunsDue = (home: string, now = new Date()) => {
  const { groups, rewritten } = readTouched(home);
  return Object.keys(groups).length > 0 && rewritten !== dayOf(now);
};

/** What a round did: the episodes it read, the news among them, the events it wrote and the doubts among those. */
export type Counts = { read: number; news: number; written: number; doubts: number; consumed: boolean };

// Each event with its n: the place of its operation in the answer, and 0 for the tray. The same answer again gives each
// event the same externalId, whatever was written of it before.
type Plan = { events: [number, Omit<NewEpisode, 'externalId'>][]; faults: string[]; removed: number; reasons: string[]; touched: Set<string> };

/**
 * What an answer does to the structure, with the rules of section 7 of docs/METODO.md: what breaks one is a fault, and it
 * is left out; a quote that nobody said, and a link to no node, are taken out of their report, and a report without its
 * opening goes without it. The quotes of an episode are of the AI that wrote it, on the day it was written.
 */
function planOf({ operations }: Processed, episode: Episode, structure: Structure, day: string): Plan {
  const holding = new Map(structure.nodes.filter(({ invalidated }) => !invalidated).map((node) => [node.id as string, node]));
  const taken = new Set(structure.nodes.map(({ id }) => id as string));
  const links = new Set([...taken, ...operations.flatMap((op) => (op.op === 'leaf' ? [op.id] : []))]);
  const plan: Plan = { events: [], faults: [], removed: 0, reasons: [], touched: new Set() };
  const wasSaid = (quote: string, who: string, when: string) => who === 'la IA' && when === day && flat(quote) !== '' && flat(episode.content).includes(flat(quote));
  const report = (written: string, what: string) => {
    const { body, faults, removed } = checkText(written, OPENINGS, [], wasSaid, links);
    plan.faults.push(...faults.map((fault) => `${what}: ${fault}`));
    plan.removed += removed;
    return body;
  };
  // The groups whose sun says something of a node: its parent and the ones above it, but the root and the tray.
  const groups = (id: string): string[] => {
    const parent = holding.get(id)?.parent as string | undefined;
    return parent === undefined || parent === 'me' || parent === TRAY || !holding.has(parent) ? [] : [parent, ...groups(parent)];
  };
  let n = 0;
  const add = (what: string, event: Omit<NewEpisode, 'externalId'>, at = n) => {
    // Through JSON: what is not there is left out.
    const whole = { ...event, metadata: JSON.parse(JSON.stringify(event.metadata)) };
    if (!declarationSchema.safeParse(whole).success || !newEpisodeSchema.safeParse(whole).success) return void plan.faults.push(`${what}: it is out of shape`);
    plan.events.push([at, whole]);
  };
  const origin = [episode.id];
  // A leaf of this episode that is there was written by this same answer, in a round that failed after it.
  const mine = (id: string) => (holding.get(id)?.episodes as number[] | undefined)?.includes(episode.id) === true;
  for (const op of operations) {
    n += 1;
    if (op.op === 'nothing') plan.reasons.push(op.reason);
    else if (op.op === 'leaf') {
      const parent = holding.get(op.parent);
      if (!nodeId.safeParse(op.id).success || (taken.has(op.id) && !mine(op.id))) plan.faults.push(`leaf: ${op.id} is there already, or it is not an id`);
      else if (!parent || parent.type === 'leaf' || op.parent === 'me' || op.parent === TRAY) plan.faults.push(`leaf: its parent, ${op.parent}, is not a group that is there`);
      else {
        taken.add(op.id);
        const { id, name, memory } = op;
        add(`leaf ${id}`, { kind: 'structure.node', content: name, metadata: { node: id, type: 'leaf', parent: op.parent, episodes: origin, text: op.text, body: report(op.body, `leaf ${id}`), saidBy: 'ai', memory } });
        for (const group of [op.parent, ...groups(op.parent)]) plan.touched.add(group);
      }
    } else if (op.op === 'extend') {
      const node = holding.get(op.id);
      if (node?.type !== 'leaf' || op.id.startsWith(`${TRAY}/`)) plan.faults.push(`extend: ${op.id} is not a leaf that is there`);
      else {
        add(`extend ${op.id}`, { kind: 'structure.revise', content: node.name as string, metadata: { node: op.id, episodes: origin, text: op.text, body: report(op.body, `extend ${op.id}`) } });
        for (const group of groups(op.id)) plan.touched.add(group);
      }
    } else if (op.op === 'relation') {
      const { from, to, type, reason } = op;
      if (from === to || !holding.has(from) || !holding.has(to) || from === 'me' || to === 'me') plan.faults.push(`relation: ${from} and ${to} are not two nodes that are there`);
      // One that is there already is not proposed again.
      else if (!structure.relations.some((there) => there.from === from && there.to === to && there.type === type)) {
        add(`relation ${from} ${to}`, { kind: 'structure.relation', content: type, metadata: { from, to, type, reason } });
      }
    } else {
      // The tray first, if it is not there, with the origin of its first doubt: no node is an orphan.
      if (!taken.has(TRAY)) add('doubt', { kind: 'structure.node', content: 'Bandeja de dudas', metadata: { node: TRAY, type: 'group', parent: 'me', episodes: origin } }, 0);
      taken.add(TRAY);
      const id = `${TRAY}/${idOf(op.name, (id) => taken.has(`${TRAY}/${id}`))}`;
      taken.add(id);
      add(`doubt ${id}`, { kind: 'structure.node', content: op.name, metadata: { node: id, type: 'leaf', parent: TRAY, episodes: origin, text: op.text, saidBy: 'inferred' } });
    }
  }
  return plan;
}

/**
 * One round of processing, from the cursor in `home` to the end of the log, one episode at a time and in order. Its own
 * events and what is for the method are not news, and the cursor goes past them. Each news goes to `model`, with what
 * it answered checked here and asked again once with its faults; what it decides goes to the log with the externalId
 * worker:<episode>:<n>, and the cursor moves to that episode. A round that fails leaves the cursor at the last episode
 * it finished, and the same round again writes nothing twice. It stops before an episode when `enough` says so. Its
 * facts go to home/agent.jsonl, with ids, codes and counts, and the reason of each "nothing".
 */
export async function round({ brain, model, home, wait = WAIT, enough = () => false }: { brain: BrainPort; model: Processor; home: string; wait?: number; enough?: () => boolean }): Promise<Counts> {
  fs.mkdirSync(home, { recursive: true });
  const write = record(home);
  const note = (fact: Record<string, unknown>) => write({ of: 'worker', ...fact });
  const counts: Counts = { read: 0, news: 0, written: 0, doubts: 0, consumed: false };
  const read: Reads = {
    readEpisodes: async (query) => (await brain.readEpisodes({ ...query, limit: Math.min(query.limit ?? MAX_READ, MAX_READ) })).map((episode) => bounded(episode)),
    readStructure: (node) => brain.readStructure(node),
    search: (q, limit) => brain.search(q, limit),
  };
  let cursor = readCursor(home);
  // The last event written: the structure has it before the next episode is weighed against it.
  let last = 0;

  async function processOne(episode: Episode) {
    const structure = await caughtUp(brain, Math.max(episode.id, last), wait);
    const day = spoken(dayOf(new Date(episode.recordedAt)));
    const ask = async (again?: { answered: unknown; faults: string[] }) => {
      const answered = processedSchema.safeParse(await step('model', () => model({ episode: bounded(episode, MAX_EPISODE), day, read, again })));
      if (!answered.success) throw new RoundFailure('answer');
      return answered.data;
    };
    const first = await ask();
    let plan = planOf(first, episode, structure, day);
    let operations = first.operations.length;
    if (plan.faults.length > 0) {
      const second = await ask({ answered: first, faults: plan.faults });
      plan = planOf(second, episode, structure, day);
      operations = second.operations.length;
    }
    for (const [n, event] of plan.events) {
      const { episode: done, created } = await step('write', () => brain.writeEvent({ ...event, externalId: `worker:${episode.id}:${n}` }));
      note({ fact: 'wrote', n, episode: done.id, created });
      last = Math.max(last, done.id);
      counts.written += 1;
      if (event.metadata?.parent === TRAY) counts.doubts += 1;
    }
    if (plan.touched.size > 0) {
      const touched = readTouched(home);
      for (const group of plan.touched) touched.groups[group] = [...new Set([...(touched.groups[group] ?? []), episode.id])];
      saveTouched(home, touched);
    }
    for (const reason of plan.reasons) note({ fact: 'nothing', episode: episode.id, reason: reason.slice(0, MAX_REASON).toWellFormed() });
    // Faults left after asking again, and quotes taken out: what did not go.
    note({ fact: 'processed', episode: episode.id, operations, written: plan.events.length, faults: plan.faults.length, removed: plan.removed });
  }

  try {
    note({ fact: 'started', cursor });
    for (;;) {
      const page = await step('read-episodes', () => brain.readEpisodes({ after: cursor, limit: MAX_READ }));
      if (page.length === 0) {
        counts.consumed = true;
        break;
      }
      counts.read += page.length;
      for (const episode of page) {
        if (episode.agent !== AGENT && !ofMethod(episode)) {
          if (enough()) {
            note({ fact: 'stopped', cursor });
            return counts;
          }
          counts.news += 1;
          await processOne(episode);
        }
        cursor = episode.id;
        saveCursor(home, cursor);
      }
    }
    note({ fact: 'finished', cursor, read: counts.read, news: counts.news, written: counts.written });
    return counts;
  } catch (error) {
    note({ fact: 'failed', code: error instanceof RoundFailure ? error.code : 'unexpected', written: counts.written });
    throw error;
  }
}

/**
 * The suns of the groups in home/touched.json, from the bottom up, with the step of the suns of the method and its
 * checks, and the list emptied. A quote of a sun is one that a child of its group has. Written with the externalId
 * worker:sun:<day>:<group>: the same day again writes nothing twice.
 */
export async function rewriteSuns({ brain, run, home, note, wait = WAIT, now = new Date() }: { brain: BrainPort; run: Engine; home: string; note: (fact: Record<string, unknown>) => void; wait?: number; now?: Date }) {
  const touched = readTouched(home);
  const day = dayOf(now);
  const [newest] = await step('read-episodes', () => brain.readEpisodes({ limit: 1 }));
  const whole = await caughtUp(brain, newest?.id ?? 0, wait);
  const nodes = new Map(whole.nodes.map((node) => [node.id as string, node]));
  const depth = (id: string): number => (nodes.has(nodes.get(id)?.parent as string) ? 1 + depth(nodes.get(id)!.parent as string) : 0);
  const top = (id: string): string => (nodes.get(id)?.parent === 'me' || !nodes.has(nodes.get(id)?.parent as string) ? id : top(nodes.get(id)!.parent as string));
  const groups = Object.keys(touched.groups)
    .filter((id) => nodes.has(id) && !nodes.get(id)!.invalidated && nodes.get(id)!.type !== 'leaf')
    .sort((a, b) => depth(b) - depth(a));
  const links = new Set(nodes.keys());
  // The suns of this round, which the ones above read before the projector has them.
  const fresh = new Map<string, { idea: string; body: string }>();
  let written = 0;
  for (const id of groups) {
    const below = await step('read-structure', () => brain.readStructure(id));
    const group = below.nodes.find((node) => node.id === id)!;
    const children = below.nodes
      .filter(({ parent, invalidated }) => parent === id && !invalidated)
      .map(({ id, name, type, text, idea, body }) => ({ id: id as string, name, type, text, idea, body, ...fresh.get(id as string) }));
    if (children.length === 0) continue;
    const project = nodes.get(top(id))!;
    const title = JSON.stringify({ project: { id: project.id, name: project.name } });
    const relations = whole.relations.filter(({ from, to }) => [id, ...children.map((child) => child.id)].some((one) => one === from || one === to));
    const given = { id, name: group.name, before: group.body && { idea: group.idea, body: group.body }, children, relations };
    const wasSaid = (quote: string, who: string, when: string) => children.some(({ body }) => typeof body === 'string' && body.includes(`«${quote}» — ${who}, ${when}`));
    const ask = async (again?: object) => {
      const answered = ANSWERS.suns.safeParse(await step('model', () => run(recipe('suns', `${title}\n\nTo write:\n${JSON.stringify({ write: { ...given, ...again } })}`), note)));
      if (!answered.success) throw new RoundFailure('answer');
      const sun = answered.data.texts.find((text) => text.id === id);
      const checked = sun ? checkText(sun.body, ['**Idea central.**'], children.map((child) => child.id), wasSaid, links) : { faults: ['there is no text for it'], removed: 0 };
      return { sun, ...checked };
    };
    let sun = await ask();
    if (sun.faults.length > 0) sun = await ask({ wrong: sun.sun?.body, faults: sun.faults });
    // An old sun stays until there is a new one that is right.
    if (!sun.sun || sun.body === undefined) continue;
    fresh.set(id, { idea: sun.sun.idea, body: sun.body });
    const metadata = { node: id, episodes: touched.groups[id], idea: sun.sun.idea, body: sun.body };
    await step('write', () => brain.writeEvent({ kind: 'structure.revise', content: group.name as string, metadata, externalId: `worker:sun:${day}:${id}` }));
    written += 1;
  }
  saveTouched(home, { groups: {}, rewritten: day });
  note({ fact: 'suns', groups: groups.length, written });
}

/**
 * Claims and answers until `signal`, and between questions processes what arrives, with `model`, every notesEveryMinutes,
 * and writes the suns again, with `run`, once a day. What it has in hand is finished before it ends.
 */
export async function work({
  brain,
  answer,
  model,
  run,
  home,
  signal,
  every = EVERY,
  wait,
}: {
  brain: WorkerBrain;
  answer: Answerer;
  model: Processor;
  run: Engine;
  home: string;
  signal: AbortSignal;
  every?: number;
  wait?: number;
}) {
  fs.mkdirSync(home, { recursive: true });
  const write = record(home);
  const note = (fact: Record<string, unknown>) => write({ of: 'worker', ...fact });
  const read = { search: brain.search, readStructure: brain.readStructure, readEpisodes: brain.readEpisodes };
  const spent = (config: WorkerConfig) => config.dailyBudgetUsd !== null && spentToday(home) >= config.dailyBudgetUsd;

  async function respond(job: Job, config: WorkerConfig): Promise<void> {
    // The limit is looked at before the model, never after: what it already spent is spent.
    if (spent(config)) {
      await brain.finishJob(job.id, LIMIT, []);
      return note({ fact: 'budget-reached', job: job.id });
    }
    let reason = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const given = answerSchema.parse(await answer({ question: job.question, read }));
        // The last word is the model's; the code only checks what can be checked: that what it cites is there.
        const there = new Set((await brain.readStructure()).nodes.map(({ id }) => id as string));
        const nodes = [...new Set(given.nodes)].filter((id) => there.has(id));
        await brain.finishJob(job.id, given.answer, nodes);
        return note({ fact: 'job-answered', job: job.id, nodes: nodes.length, dropped: given.nodes.length - nodes.length });
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
        note({ fact: 'job-failed', job: job.id, attempt });
      }
    }
    // Answered, so that a question that always fails does not go back to the queue for ever.
    await brain.finishJob(job.id, `The agent of the Brain could not answer this question: ${reason}`, []);
  }

  note({ fact: 'worker-started' });
  const busy = new Set<Promise<void>>();
  let ignoredBefore = '';
  let failing = false;
  let processing = false;
  let processed = 0; // when the last round started
  let pending = true; // whether episodes may be waiting: until a round reaches the end of the log
  let slept = false;
  const start = (work: () => Promise<void>) => {
    const task = work().finally(() => busy.delete(task));
    busy.add(task);
  };
  while (!signal.aborted) {
    const { config, ignored } = readWorkerConfig(home);
    // Said once, when it changes: the file is read every 2 seconds.
    if (ignored.join() !== ignoredBefore && ignored.length > 0) note({ fact: 'config-ignored', fields: ignored });
    ignoredBefore = ignored.join();
    try {
      while (busy.size < config.concurrency && !signal.aborted) {
        const job = await brain.claimJob();
        if (!job) break;
        note({ fact: 'claimed', job: job.id });
        const task = respond(job, config)
          .catch(() => note({ fact: 'finish-failed', job: job.id }))
          .finally(() => busy.delete(task));
        busy.add(task);
      }
      if (failing) note({ fact: 'brain-back' });
      failing = false;
    } catch {
      // The Brain does not answer: tried again on the next turn, and said once.
      if (!failing) note({ fact: 'brain-unreachable' });
      failing = true;
    }
    // While the heavy sleep runs, what arrives waits for it: the worker only answers (the decision of the user, 2026-12-19).
    const asleep = sleeping(home);
    if (asleep !== slept) note({ fact: asleep ? 'sleep-running' : 'sleep-over' });
    slept = asleep;
    const due = Date.now() - processed >= config.notesEveryMinutes * 60_000;
    if (!failing && !processing && !asleep && due && busy.size < config.concurrency && !spent(config) && !signal.aborted) {
      processing = true;
      processed = Date.now();
      // A round that fails said why in its facts, and the next one goes on from its cursor.
      start(() =>
        round({ brain, model, home, wait, enough: () => signal.aborted || spent(readWorkerConfig(home).config) })
          .then(({ consumed }) => void (pending = !consumed))
          .catch(() => void (pending = true))
          .finally(() => (processing = false)),
      );
    }
    // The suns, once a day, when there is nothing else to do.
    if (!failing && !asleep && busy.size === 0 && !pending && !spent(config) && sunsDue(home) && !signal.aborted) {
      start(() => rewriteSuns({ brain, run, home, note, wait }).catch(() => note({ fact: 'suns-failed' })));
    }
    await sleep(every, undefined, { signal }).catch(() => {});
  }
  await Promise.all(busy);
  note({ fact: 'worker-stopped' });
}

async function main(args: string[]): Promise<number> {
  if (args.length > 0) {
    console.error('usage: node src/worker.ts');
    return 2;
  }
  let brain: ReturnType<typeof brainClient> | undefined;
  try {
    // The models first: without Claude Code, or with an API key, nothing is asked of the Brain.
    const answer = claudeAnswerer(process.env);
    const model = claudeProcessor(process.env);
    const run = claudeEngine(process.env);
    brain = brainClient(process.env);
    const stop = new AbortController();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());
    await work({ brain, answer, model, run, home: agentHome(process.env), signal: stop.signal });
    return 0;
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  } finally {
    await brain?.close();
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', () => {});
    await new Promise((written) => stream.write('', written));
  }
  process.exit(code);
}
