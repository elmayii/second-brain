import type http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { deposit, depositSchema, myDeposits, myDepositsSchema } from './deposits.ts';
import { listQuerySchema, newEpisodeSchema, searchQuerySchema, structureQuerySchema } from './log.ts';
import type { Log } from './log.ts';
import type { SearchHit, Structure } from './projector.ts';
import { askSchema, claimJobSchema, finishJobSchema, getAnswerSchema } from './queue.ts';
import type { Queue } from './queue.ts';

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

// What every AI reads on initialize: with only this, a task that runs many times knows what to do each time.
export const INSTRUCTIONS = `This is the user's Second Brain: everything the user has said and decided, kept as a log and ordered into projects, groups and leaves.
- ask: before you answer something about the user, their projects or what they decided, ask the Brain in plain words. It answers citing the nodes it used.
- deposit: when something about one topic was said or decided in this conversation, leave it as a note.
- my_deposits: call it before you deposit, to leave only what is new since your last note on each scope.
A good note is about one topic: what happened and what was decided, with the user's own words quoted, the project or chat it comes from, the period it covers (coveredFrom, coveredUntil), and a stable key such as <chat>:<date>:<topic>.
Never deposit a whole conversation: the Brain reads the user's chats on its own.
When in doubt, ask before you deposit. Every answer of the Brain that leaves you a choice says in its hint what to do next.`;

// Stateless: a server and a transport per request, and nothing kept between requests.
export async function handleMcp(
  log: Log,
  agent: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: unknown,
  structure: (node?: string) => Promise<Structure>,
  search: (q: string, limit?: number) => Promise<{ nodes: SearchHit[] }>,
  queue: Queue,
): Promise<void> {
  const server = new McpServer({ name: 'second-brain', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  // The schemas of the API, whole and strict: an unknown field is an error here too.
  // The agent is the token of this request: without a session, the client's initialize never reaches a tool call.
  server.registerTool(
    'write_event',
    {
      description:
        "Record something that happened in the user's Second Brain log: a message, an action you took. Events are permanent: to correct one, write a new one. For a note of what was said or decided in a conversation, use deposit instead.",
      inputSchema: newEpisodeSchema,
    },
    (args) => text(log.append(args, agent)),
  );
  server.registerTool(
    'read_episodes',
    {
      description:
        "Read episodes from the user's Second Brain log, newest first. Filter by source, kind or text (q); pass after=<id> to read forward from an id.",
      inputSchema: listQuerySchema,
      annotations: { readOnlyHint: true },
    },
    (args) => text({ episodes: log.list(args) }),
  );
  // Always listed: whether neo4j is there is said by the call, which fails with a message like any other tool.
  server.registerTool(
    'read_structure',
    {
      description:
        "Read the structure of the user's Second Brain as it is now: every node with its parent, its fields and the episodes it comes from, every relation with its status, and why a structure event placed nothing. With node, only that node and everything in it, each with its body: the report of a leaf, or the text at the centre of a group. cursor is the last episode it includes.",
      inputSchema: structureQuerySchema,
      annotations: { readOnlyHint: true },
    },
    async ({ node }) => text(await structure(node)),
  );
  server.registerTool(
    'search',
    {
      description:
        "Find where to start in the structure of the user's Second Brain: the nodes whose name, idea, text or report best match q, the best first, each with its path from the root. Read one whole with read_structure and its node.",
      inputSchema: searchQuerySchema,
      annotations: { readOnlyHint: true },
    },
    async ({ q, limit }) => text(await search(q, limit)),
  );
  // Read-only for the client: asking changes nothing of the user, and ChatGPT would ask to confirm every question.
  server.registerTool(
    'ask',
    {
      description:
        "Ask the user's Second Brain a question in plain words. Its agent looks through everything the user has said and decided, and answers citing the nodes it used. If the answer takes long, you get a job id: ask for it later with get_answer.",
      inputSchema: askSchema,
      annotations: { readOnlyHint: true },
    },
    (args, extra) => queue.ask(agent, args, extra.signal).then(text),
  );
  server.registerTool(
    'get_answer',
    {
      description: 'The answer to a question you asked with ask, by its job id, or that it is still coming.',
      inputSchema: getAnswerSchema,
      annotations: { readOnlyHint: true },
    },
    (args) => text(queue.answer(agent, args)),
  );
  // Only the agent of the Brain claims work: for any other token these tools are not there.
  if (agent === 'brain') {
    server.registerTool(
      'claim_job',
      {
        description: 'Claim the oldest job of the queue that nobody is working on, for 5 minutes, or null when there is none.',
        inputSchema: claimJobSchema,
      },
      (args) => text(queue.claim(args)),
    );
    server.registerTool(
      'finish_job',
      {
        description: 'Give the answer to a job you claimed, with the ids of the nodes it cites. A job takes one answer.',
        inputSchema: finishJobSchema,
      },
      (args) => text(queue.finish(args)),
    );
  }
  // A refused deposit is an answer, not an error: the caller reads the hint and goes on.
  server.registerTool(
    'deposit',
    {
      description:
        "Leave a note in the user's Second Brain: what was said or decided in this conversation about one topic, written by you, with the user's own words quoted. One note per topic, with a stable key such as <chat>:<date>:<topic>. The Brain refuses what it already has and says why.",
      inputSchema: depositSchema,
    },
    (args) => text(deposit(log, args, agent)),
  );
  server.registerTool(
    'my_deposits',
    {
      description:
        'What you have deposited in the Second Brain, by scope: how many notes, the last ones, and up to when each scope is covered. Call it before depositing, to leave only what is new.',
      inputSchema: myDepositsSchema,
      annotations: { readOnlyHint: true },
    },
    () => text(myDeposits(log, agent)),
  );
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(console.error);
    server.close().catch(console.error);
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
