import fs from 'node:fs';
import os from 'node:os';
import { brainClient } from './brain-client.ts';
import { claudeEngine } from './claude.ts';
import { chats, connectors, extract, HOUR, rehearsal, taskOfChatgpt } from './extraction.ts';
import { priority } from './heavy-sleep.ts';
import { agentHome, record } from './pass.ts';
import { claudeChats, reviewOf, sessionChats, suspects, told, writeChats } from './transcripts.ts';
import { dayOf } from './worker.ts';

// The command of the engine of the extraction, run by hand on the host. `chats` asks ChatGPT, in the Chrome of the user,
// and `chats --new` only for what is new since the day of its last map in the log (the button of the web);
// `connectors`, the connectors of claude.ai of the user; `rehearsal`, the fake pages of test/fake-chat.ts; and
// `chatgpt-task HH:MM`, ChatGPT, to make or change its scheduled task (the other button of the web). These two write
// nothing: they say what came back. The others launch no Claude Code: `claude-export` writes the chats of the
// export of the data of the user from Claude, out of its ZIPs, and `sessions`, the ones of the user with Claude Code, in
// ~/.claude/projects of HOME, and each says how many; `review` lists the ones of both that may hold credentials, one
// JSON line each, and writes nothing. What it did is in agent.jsonl, in SECOND_BRAIN_AGENT_HOME.

const USAGE =
  'usage: node src/extract.ts chats [--new | <project>…] | claude-export <zip> [<zip>…] | sessions | review [<zip>…] | connectors | rehearsal http://127.0.0.1:<port> | chatgpt-task <HH:MM>';

async function main([what, ...rest]: string[]): Promise<number> {
  const trial =
    what === 'rehearsal' && rest.length === 1 ? rehearsal(rest[0]) : what === 'chatgpt-task' && rest.length === 1 && HOUR.test(rest[0]) ? taskOfChatgpt(rest[0]) : undefined;
  const fresh = what === 'chats' && rest.includes('--new');
  if ((!trial && !['claude-export', 'review'].includes(what) && !(['sessions', 'connectors'].includes(what) && rest.length === 0) && what !== 'chats') || (fresh && rest.length > 1)) {
    console.error(USAGE);
    return 2;
  }
  let brain: ReturnType<typeof brainClient> | undefined;
  try {
    const home = agentHome(process.env);
    if (what === 'review') {
      const { chats, reasons } = suspects(home, os.homedir(), rest, priority(home).order);
      for (const chat of chats) console.log(JSON.stringify(chat));
      for (const { source, reason } of reasons) console.error(`${source}: ${reason}`);
      return 0;
    }
    if (what === 'claude-export' || what === 'sessions') {
      brain = brainClient(process.env, 'SECOND_BRAIN_EXTRACTOR_TOKEN');
      const source = what === 'sessions' ? 'claude-code-sessions' : 'claude';
      // Without its ZIPs, or without a session, nothing is written: one line, with the source, as when a source fails.
      try {
        const reviewed = reviewOf(home);
        const found = what === 'sessions' ? sessionChats(os.homedir()) : claudeChats(rest);
        fs.mkdirSync(home, { recursive: true });
        console.log(`${source}: ${told((await writeChats(source, found, reviewed, brain.writeEvent, record(home))).counts)}`);
        return 0;
      } catch (error) {
        console.error(`${source}: ${(error as Error).message}`);
        return 1;
      }
    }
    // The engine first: without Claude Code, or with an API key, nothing is read and nothing is launched.
    const run = claudeEngine(process.env);
    // The rehearsal and the task write nothing, and need no token.
    if (!trial) brain = brainClient(process.env, 'SECOND_BRAIN_EXTRACTOR_TOKEN');
    // The day of the last map, newest first: without one, the whole map.
    const last = fresh ? (await brain!.readEpisodes({ source: 'chatgpt', kind: 'extraction.chats', limit: 1 }))[0] : undefined;
    const source = trial ?? (fresh ? chats([], last && dayOf(new Date(last.recordedAt)))[0] : what === 'chats' ? chats(rest)[0] : connectors(home));
    try {
      const { content } = await extract(source, run, brain?.writeEvent, record(home));
      if (trial) console.log(content);
      return 0;
    } catch (error) {
      // One line, with what failed and why: never the token, which the client takes out.
      console.error(`${source.source}: ${(error as Error).message}`);
      return 1;
    }
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  } finally {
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
