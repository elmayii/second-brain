import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Recipe } from './claude.ts';
import { connectors, extract, Missing } from './extraction.ts';
import type { Source } from './extraction.ts';
import type { Episode, NewEpisode } from './log.ts';
import { method } from './method.ts';
import { record } from './pass.ts';
import type { BrainPort } from './pass.ts';
import { claudeChats, reviewOf, sessionChats, told, writeChats } from './transcripts.ts';
import type { Chat, ChatCounts } from './transcripts.ts';

// The heavy sleep, the first one: with the OK of the user, the engine of the extraction goes through every source, one
// after another: it asks the connectors, and writes the chats with Claude and with Claude Code. ChatGPT is asked only
// when the user asks, from the web (2026-12-19). Then the method (src/method.ts) turns the chats into projects, with the
// user between its two steps. The rest of the log is for the worker (src/worker.ts), which does not process while
// home/sleep.lock says that a sleep runs. A source that fails does not stop the others. What it did is in agent.jsonl,
// with a last line, slept, without a content. A sleep halfway, launched again, goes on: it asks only what is missing,
// and writes nothing twice. One that finished starts a new one, which goes through its sources again.

const MAX_TIME = 8 * 60 * 60 * 1000; // from the launch, looked at before each call: a night

/**
 * How a sleep ended: `consumed` when the method went through all it had. With `waiting-projects` it waits for the user
 * to approve the projects, and it is not a failure.
 */
export type Ending = 'consumed' | 'waiting-projects' | 'method-failed' | 'max-time';

// What happened to a source: written now, written by this sleep before, already in the log, not there or with nothing to
// write, failed, or not one of the sources that the user wants.
type Outcome = 'wrote' | 'done' | 'already' | 'skipped' | 'failed' | 'off';

// home/sleep.json: when the sleep started, the sources it wrote with their episode, the last one if there are many, and
// whether it finished.
const state = z.strictObject({ start: z.iso.datetime(), sources: z.record(z.string(), z.number().int().min(1)), finished: z.boolean() });
type State = z.infer<typeof state>;

function readState(file: string): State | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return state.parse(JSON.parse(text));
  } catch {
    throw new Error(`${file} is not the state of a sleep: delete it, and the next sleep is a new one`);
  }
}

// Written aside and renamed, as the cursor: a sleep cut short never leaves half a file.
function saveState(file: string, sleep: State): void {
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(sleep)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

/** The sources of a sleep, in the order of today: the AIs first (the decision of the user, 2026-12-11). */
export const SOURCES = ['chatgpt', 'claude', 'claude-code-sessions', 'claude-code'] as const;

/** What home/priority.json holds: the sources that go, one at least, in their order. */
export const orderSchema = z.array(z.enum(SOURCES)).min(1).refine((names) => new Set(names).size === names.length);

/**
 * The sources in home/priority.json, which the web writes: one that is not there does not go. Without the file, the
 * order of today; with one that is not a list of sources, that one too, and why.
 */
export function priority(home: string): { order: readonly (typeof SOURCES)[number][]; reason?: string } {
  const file = path.join(home, 'priority.json');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { order: SOURCES };
    throw error;
  }
  try {
    return { order: orderSchema.parse(JSON.parse(text)) };
  } catch {
    return { order: SOURCES, reason: `${file} is not a list of sources: the order of today` };
  }
}

/**
 * Keeps the Mac awake, and its screen on, until `pid` ends: the caffeinate of the system, which is not waited for. The
 * screen, because ChatGPT is read with screenshots. With -w it ends with that process, also if it dies. It rejects if
 * it does not start. On Linux, systemd-inhibit holds idle and sleep while a tail waits for that process.
 */
export function caffeinate(pid: number, platform = process.platform): Promise<ChildProcess> {
  const [command, ...args] =
    platform === 'linux'
      ? ['systemd-inhibit', '--what=idle:sleep', '--who=Second Brain', '--why=the heavy sleep', 'tail', `--pid=${pid}`, '-f', '/dev/null']
      : ['/usr/bin/caffeinate', '-di', '-w', String(pid)];
  const child = spawn(command, args, { stdio: 'ignore' });
  child.unref();
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve(child));
    child.once('error', reject);
  });
}

/**
 * One heavy sleep. `run` is the engine of the extraction and of the method, `write` its writer, with the token of
 * extractor, and `brain` the Brain of the method, with the token of brain. `home` is SECOND_BRAIN_AGENT_HOME, `user` the HOME whose
 * sessions are read, and `zips` the ZIPs of the export of Claude. `awake` goes first, `say` gets each line for the user.
 * It finishes when the log is consumed and no source and no project failed.
 */
export async function heavySleep({
  run,
  write,
  brain,
  home,
  user,
  zips,
  awake,
  say,
  maxTime = MAX_TIME,
  wait,
}: {
  run: (recipe: Recipe, note: (fact: Record<string, unknown>) => void) => Promise<unknown>;
  write: (event: NewEpisode) => Promise<{ episode: Episode; created: boolean }>;
  brain: BrainPort;
  home: string;
  user: string;
  zips: string[];
  awake(): Promise<unknown>;
  say(line: string): void;
  maxTime?: number;
  wait?: number;
}): Promise<{ ending: Ending; finished: boolean }> {
  const until = Date.now() + maxTime;
  fs.mkdirSync(home, { recursive: true });
  // While it is there, with this pid, the worker does not process. Taken away when the sleep ends, also if it fails.
  const lock = path.join(home, 'sleep.lock');
  fs.writeFileSync(lock, `${process.pid}\n`);
  try {
    return await sleepOnce();
  } finally {
    fs.rmSync(lock, { force: true });
  }

  async function sleepOnce(): Promise<{ ending: Ending; finished: boolean }> {
    const note = record(home);
    try {
      await awake();
    } catch (error) {
      // With the lid closed the Mac sleeps anyway: the README asks to leave it open, and plugged in.
      say(`caffeinate: ${(error as Error).message}: the Mac may go to sleep`);
      note({ fact: 'caffeinate-failed' });
    }

    const file = path.join(home, 'sleep.json');
    const before = readState(file);
    const fresh = before === undefined || before.finished;
    // A new start, after the one before even in the same millisecond: the start is what tells the two sleeps apart.
    const start = () => new Date(Math.max(Date.now(), before ? Date.parse(before.start) + 1 : 0)).toISOString();
    const sleep: State = fresh ? { start: start(), sources: {}, finished: false } : before;
    // What the method kept for a sleep that is not this one: it holds contents, and its events are of that sleep.
    const work = path.join(home, 'work');
    if (fresh) fs.rmSync(work, { recursive: true, force: true });
    // At once: a sleep cut short goes on from here.
    saveState(file, sleep);

    // One Claude Code at a time, on the plan of the user, in the order of the user. Every answer with the start of the
    // sleep: the log does not take a pair of source and externalId twice. ChatGPT is never asked here: the user asks for
    // what is new in it, from the web (the decision of the user, 2026-12-19).
    const asked = { 'claude-code': (): Source => connectors(home) };
    const written = { claude: (): Chat[] => claudeChats(zips), 'claude-code-sessions': (): Chat[] => sessionChats(user) };
    const { order: wanted, reason } = priority(home);
    const order = wanted.filter((name) => name !== 'chatgpt');
    if (reason) say(`priority: ${reason}`);
    const outcomes: Record<string, Outcome> = {};
    const counts: Record<string, ChatCounts> = {};
    for (const name of order) {
      if (name in sleep.sources) {
        outcomes[name] = 'done';
        continue;
      }
      try {
        if (name === 'claude-code') {
          const { episode, created } = (await extract(asked[name](), run, write, note, `sleep:${sleep.start}`)).written!;
          sleep.sources[name] = episode.id;
          outcomes[name] = created ? 'wrote' : 'already';
        } else {
          const done = await writeChats(name, written[name](), reviewOf(home), write, note);
          counts[name] = done.counts;
          // The ones left out are not a failure: the next sleep looks at them again.
          if (done.counts.waiting + done.counts.large > 0) say(`${name}: ${told(done.counts)}`);
          if (done.episode !== undefined) sleep.sources[name] = done.episode;
          outcomes[name] = done.counts.wrote > 0 ? 'wrote' : done.episode !== undefined ? 'already' : 'skipped';
        }
        saveState(file, sleep);
      } catch (error) {
        // One line, with the source, as the command of the extraction says it. Its message names no content.
        const missing = error instanceof Missing;
        outcomes[name] = missing ? 'skipped' : 'failed';
        say(`${name}: ${missing ? 'skipped: ' : ''}${(error as Error).message}`);
      }
    }
    for (const name of SOURCES) if (!(order as string[]).includes(name)) outcomes[name] = 'off';

    // The projects.
    let ending: Ending | undefined;
    let ordered: Omit<Awaited<ReturnType<typeof method>>, 'ending'> | undefined;
    try {
      ({ ending, ...ordered } = await method({ run, brain, home, start: sleep.start, until, note, say, wait }));
    } catch (error) {
      say((error as Error).message);
      ending = 'method-failed';
    }
    if (ending === 'waiting-projects') say('projects: waiting for your review, in the web or in projects.json. Launch the sleep again when they are approved');
    ending ??= 'consumed';

    const finished = ending === 'consumed' && ordered?.failed === 0 && !Object.values(outcomes).includes('failed');
    saveState(file, { ...sleep, finished });
    if (finished) fs.rmSync(work, { recursive: true, force: true });
    note({ fact: 'slept', start: sleep.start, fresh, sources: outcomes, chats: counts, method: ordered, ending });
    return { ending, finished };
  }
}
