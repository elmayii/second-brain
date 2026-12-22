import { dataDir } from './config.ts';
import { openLog, ValidationError } from './log.ts';
import type { Log } from './log.ts';
import { decide, DEFAULT_AGENT, pending } from './oauth.ts';

const USAGE = `usage: node src/cli.ts token create <agent>
       node src/cli.ts token list
       node src/cli.ts token revoke <id>
       node src/cli.ts oauth list
       node src/cli.ts oauth approve <request> [agent]
       node src/cli.ts oauth reject <request>`;

// The connections that wait for the user (src/oauth.ts): the request, the client, the domain it goes back to and when.
function connections(log: Log, command: string, id: string, agent = DEFAULT_AGENT): number {
  if (command === 'list') {
    for (const r of pending(log)) console.log([r.id, r.clientName, new URL(r.redirectUri).host, r.createdAt].join('\t'));
    return 0;
  }
  const answer = decide(log, id, command === 'approve' ? agent : null);
  if (answer === 'approved') console.log(`approved ${id} as ${agent}`);
  else if (answer === 'rejected') console.log(`rejected ${id}`);
  else {
    console.error({ unknown: `no request ${id}`, expired: `request ${id} expired`, decided: `request ${id} was already decided` }[answer]);
    return 1;
  }
  return 0;
}

function main(args: string[]): number {
  const [group, command, arg] = args;
  const valid =
    (group === 'token' &&
      ((command === 'list' && args.length === 2) ||
        (command === 'create' && args.length === 3) ||
        (command === 'revoke' && args.length === 3 && /^\d+$/.test(arg)))) ||
    (group === 'oauth' &&
      ((command === 'list' && args.length === 2) ||
        (command === 'approve' && (args.length === 3 || args.length === 4)) ||
        (command === 'reject' && args.length === 3)));
  // Checked before the log is opened: a typo must not create a data directory.
  if (!valid) {
    console.error(USAGE);
    return 2;
  }
  const log = openLog(dataDir(process.env));
  try {
    if (group === 'oauth') return connections(log, command, arg, args[3]);
    if (command === 'create') {
      // The only time a token is shown: the log keeps its hash and cannot give it back.
      console.log(log.createToken(arg).token);
    } else if (command === 'list') {
      for (const t of log.listTokens()) {
        console.log([t.id, t.agent, t.createdAt, t.revokedAt ?? '-'].join('\t'));
      }
    } else if (log.revokeToken(Number(arg))) {
      console.log(`revoked ${arg}`);
    } else {
      console.error(`no active token with id ${arg}`);
      return 1;
    }
    return 0;
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    console.error(err.message);
    return 1;
  } finally {
    log.close();
  }
}

process.exitCode = main(process.argv.slice(2));
