import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { BrainPort } from './pass.ts';
import type { WorkerBrain } from './worker.ts';

// The Brain as its agent reaches it: over MCP, with the token of the agent brain, like any other client
// (docs/develop/reports/s01-b05.md and s03-b05.md). Adapted from ../victus/src/brain-mcp.ts.

/**
 * SECOND_BRAIN_URL is the whole URL of the MCP endpoint, by default the one of the user's Brain, and the variable named
 * by `variable` the token of the agent in it: SECOND_BRAIN_AGENT_TOKEN, for brain. Without the token nothing is made
 * and nothing is called. An empty variable counts as not set.
 */
export function brainClient(env: NodeJS.ProcessEnv, variable = 'SECOND_BRAIN_AGENT_TOKEN'): BrainPort & WorkerBrain & { close(): Promise<void> } {
  const token = env[variable];
  if (!token) throw new Error(`${variable} is not set`);
  const url = new URL(env.SECOND_BRAIN_URL || 'http://127.0.0.1:7420/mcp');
  // Text from outside goes into some messages, and a server that repeated the request would hand the token back in it.
  const safe = (text: string) => text.replaceAll(token, '[token]');
  // One connection, also for calls that come at the same time. A failed one is tried again by the next call.
  let connected: Promise<Client> | undefined;
  const connect = async () => {
    const client = new Client({ name: 'brain-agent', version: '0.1.0' });
    const headers = { Authorization: `Bearer ${token}` };
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    return client;
  };

  // Calls a tool and gives back its answer, parsed: a single block of text with JSON, or the reason with isError.
  async function call(tool: string, input: object): Promise<any> {
    let result: Awaited<ReturnType<Client['callTool']>>;
    try {
      connected ??= connect().catch((error) => {
        connected = undefined;
        throw error;
      });
      result = await (await connected).callTool({ name: tool, arguments: { ...input } });
    } catch (error) {
      // Of an HTTP error only the code is kept: the SDK puts the whole body in its message.
      if (error instanceof StreamableHTTPError) throw new Error(`the Brain answered HTTP ${error.code}`);
      throw new Error(safe(`the Brain does not answer: ${error instanceof Error ? error.message : String(error)}`));
    }
    const [{ text }] = result.content as { text: string }[];
    // The reason is for people: it is passed on, never read.
    if (result.isError) throw new Error(safe(`the Brain refused ${tool}: ${text}`));
    return JSON.parse(text);
  }

  return {
    readEpisodes: async (query) => (await call('read_episodes', query)).episodes,
    readStructure: (node) => call('read_structure', { node }),
    writeEvent: (event) => call('write_event', event),
    search: (q, limit) => call('search', { q, limit }),
    // Only with the token brain: with another one the Brain does not list these tools.
    claimJob: async () => (await call('claim_job', {})).job,
    finishJob: (job, answer, nodes) => call('finish_job', { job, answer, nodes }),
    close: async () => connected?.then((client) => client.close(), () => {}),
  };
}
