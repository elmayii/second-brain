import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { newEpisodeSchema, parse } from './log.ts';
import type { Job, Log } from './log.ts';

// The queue of questions (docs/superpowers/specs/2026-12-19-fuentes-activas-design.md, 5.1): a source asks, the agent of
// the Mac claims the question and answers it. The Brain only keeps them: no model runs here.

const job = z.number().int().min(1);
export const askSchema = z.object({ question: newEpisodeSchema.shape.content }).strict();
export const getAnswerSchema = z.object({ job }).strict();
export const claimJobSchema = z.object({}).strict();
export const finishBodySchema = z.object({ answer: newEpisodeSchema.shape.content, nodes: z.array(z.string().min(1)) }).strict();
export const finishJobSchema = finishBodySchema.extend({ job }).strict();

const ALIVE = 2 * 60 * 1000; // an agent that has not claimed work for this long is taken as stopped
const POLL = 200; // how often a waiting question looks for its answer

export type Answer = { answered: true; job: number; answer: string; nodes: string[] } | { answered: false; job: number; hint: string };

export class NotFound extends Error {}
export class Conflict extends Error {}

/** One per server: it keeps in memory, and only there, when the agent last asked for work. */
export function createQueue(log: Log, waitSeconds: number) {
  let lastClaim = -Infinity;

  function answerOf(id: number, agent: string): Answer {
    const found = log.questionOf(id, agent);
    if (!found) throw new NotFound('not found');
    if (!found.answer) return { answered: false, job: id, hint: `No answer yet to job ${id}: ask for it later with get_answer.` };
    return { answered: true, job: id, answer: found.answer.answer, nodes: found.answer.nodes };
  }

  return {
    /** Waits for the answer up to the configured time, and no time at all when nobody is there to answer. */
    async ask(agent: string, input: unknown, signal?: AbortSignal): Promise<Answer> {
      const { question } = parse(askSchema, input);
      const { id } = log.createJob('question', agent, question);
      if (Date.now() - lastClaim > ALIVE) {
        return {
          answered: false,
          job: id,
          hint: `The agent of the Brain is not running: your question waits in the queue as job ${id}. Ask for its answer later with get_answer.`,
        };
      }
      for (const deadline = Date.now() + waitSeconds * 1000; ; ) {
        const answer = answerOf(id, agent);
        // Nobody reads the answer of a request that is gone: the database may be closing behind it.
        if (answer.answered || Date.now() >= deadline || signal?.aborted) return answer;
        await sleep(Math.min(POLL, deadline - Date.now()), undefined, { signal }).catch(() => {});
      }
    },
    answer(agent: string, input: unknown): Answer {
      return answerOf(parse(getAnswerSchema, input).job, agent);
    },
    claim(input: unknown = {}): { job: Job | null } {
      parse(claimJobSchema, input);
      lastClaim = Date.now();
      return { job: log.claimJob() ?? null };
    },
    finish(input: unknown): { finished: true } {
      const { job, answer, nodes } = parse(finishJobSchema, input);
      const done = log.finishJob(job, answer, nodes);
      if (done === 'unknown') throw new NotFound('not found');
      if (done === 'answered') throw new Conflict('already answered');
      return { finished: true };
    },
  };
}
export type Queue = ReturnType<typeof createQueue>;
