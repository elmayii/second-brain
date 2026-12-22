import os from 'node:os';
import { brainClient } from './brain-client.ts';
import { claudeEngine } from './claude.ts';
import { caffeinate, heavySleep } from './heavy-sleep.ts';
import { agentHome } from './pass.ts';

// The command of the heavy sleep, run by hand on the host: launching it is the OK of the user. It runs in its terminal
// until it ends, with the Mac awake. Each source that failed or was skipped says so in a line; the last line says how
// it ended. What it did is in agent.jsonl, in SECOND_BRAIN_AGENT_HOME.

const USAGE = 'usage: node src/sleep.ts [<zip>…]';

async function main(zips: string[]): Promise<number> {
  if (zips.some((zip) => zip.startsWith('-'))) {
    console.error(USAGE);
    return 2;
  }
  let writer: ReturnType<typeof brainClient> | undefined;
  let brain: ReturnType<typeof brainClient> | undefined;
  try {
    // The engine and the two tokens first: without them nothing is launched, caffeinate neither.
    const run = claudeEngine(process.env);
    writer = brainClient(process.env, 'SECOND_BRAIN_EXTRACTOR_TOKEN');
    brain = brainClient(process.env);
    const { ending, finished } = await heavySleep({
      run,
      write: writer.writeEvent,
      brain,
      home: agentHome(process.env),
      user: os.homedir(),
      zips,
      awake: () => caffeinate(process.pid),
      say: (line) => console.error(line),
    });
    console.log(`slept: ${ending}`);
    // Waiting for the user is not a failure.
    return finished || ending === 'waiting-projects' ? 0 : 1;
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  } finally {
    await writer?.close();
    await brain?.close();
  }
}

const code = await main(process.argv.slice(2));
// As in src/agent.ts: what was written goes out first, and the process does not wait for a connection still open.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', () => {});
  await new Promise((written) => stream.write('', written));
}
process.exit(code);
