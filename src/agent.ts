import { brainClient } from './brain-client.ts';
import { claudeProcessor } from './claude.ts';
import { agentHome } from './pass.ts';
import { round } from './worker.ts';

// The command of the agent of the Brain, run by hand on the host: one round of the worker, without its loop, which
// processes what arrived after its cursor with Claude Code as its model. What it did is in agent.jsonl, in
// SECOND_BRAIN_AGENT_HOME. It says nothing when it went well.

async function main(args: string[]): Promise<number> {
  if (args.length > 0) {
    console.error('usage: node src/agent.ts');
    return 2;
  }
  let brain: ReturnType<typeof brainClient> | undefined;
  try {
    // The model first: without Claude Code, or with an API key, nothing is read from the Brain.
    const model = claudeProcessor(process.env);
    brain = brainClient(process.env);
    await round({ brain, model, home: agentHome(process.env) });
    return 0;
  } catch (error) {
    // What failed, and why: the reason of the Brain or of Claude Code. Neither carries the token, which Claude Code never
    // gets and the client takes out of every message.
    const { message, cause } = error as Error;
    console.error(cause instanceof Error ? `${message}: ${cause.message}` : message);
    return 1;
  } finally {
    await brain?.close();
  }
}

const code = await main(process.argv.slice(2));
// From ../victus/src/cli.ts: the work is done, so the process ends here, and does not wait for a connection that is
// still open. What was written goes out first, because exit() cuts short what a pipe has not taken yet.
for (const stream of [process.stdout, process.stderr]) {
  // A reader that has gone, as with `| head`, is not a failure of the command.
  stream.on('error', () => {});
  await new Promise((written) => stream.write('', written));
}
process.exit(code);
