import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { claudeProcessor, environment, objection } from '../src/claude.ts';
import { readCursor } from '../src/pass.ts';
import type { Structure } from '../src/projector.ts';
import { answering, fakeClaude } from './fake-claude.ts';
import type { Script } from './fake-claude.ts';
import { round } from '../src/worker.ts';
import { facts, fakeBrain, raw, startServer, tempDir, written } from './helpers.ts';

// The real Agent SDK in front of a fake Claude Code, behind a round of the worker, against the fake Brain of helpers.ts. Adapted from
// ../victus/test/claude.test.ts. `env` goes on top of the environment the engine gets, which is made here: it never
// sees the one of this process, and no test ever has ANTHROPIC_API_KEY in its own.

// A doubt: the tray and the doubt, against a structure that has only the root.
const good = answering({ op: 'doubt', name: 'Duda', text: 'Algo que no sé dónde va' });

function setup(t: TestContext, script: Script, env: NodeJS.ProcessEnv = {}) {
  const brain = fakeBrain(t);
  const home = tempDir();
  const claude = fakeClaude(tempDir(), script);
  const given = {
    SECOND_BRAIN_AGENT_HOME: home,
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    HOME: '/home/ana',
    PATH: '/usr/bin:/bin',
    TMPDIR: '/tmp/ana',
    USER: 'ana',
    ...env,
  };
  // The model is made on each run, as the command makes it: it checks its environment before anything starts.
  const run = async () => round({ brain, home, model: claudeProcessor(given) });
  return { brain, home, claude, given, run };
}

/** The lines of agent.jsonl, without their time and without saying that they are of the worker. */
const lines = (home: string) => facts(home).map(({ at, of, ...fact }) => fact);

/** The one launch of a round that went well, with what the SDK sent: the first message, and the prompt. */
async function launchOf(s: ReturnType<typeof setup>) {
  raw(s.brain);
  await s.run();
  const launches = s.claude.launches();
  assert.equal(launches.length, 1);
  const [initialize, status, prompt, ...more] = launches[0].messages;
  // The question in between is the one of the engine: it wants to know the MCP servers first.
  assert.deepEqual([status.request, prompt.type, more], [{ subtype: 'mcp_status' }, 'user', []]);
  return { ...launches[0], initialize, prompt };
}

/** What the server of the process answered to the fake, in order: the list of tools first, if it read anything. */
const mcpAnswers = (s: ReturnType<typeof setup>) =>
  s.claude
    .launches()[0]
    .messages.filter(({ type, response }) => type === 'control_response' && response.response?.mcp_response)
    .map(({ response }) => response.response.mcp_response.result);

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test('a round writes what Claude Code decides for each episode, and the model reads the log, the structure and the search through the server of the process', async (t) => {
  const s = setup(t, { ...good, reads: [['read_episodes', '{"after":0,"limit":50}'], ['read_structure', '{}'], ['search', '{"q":"duda"}']] });
  const [first, second] = [raw(s.brain, 'x'.repeat(3_000)), raw(s.brain)];
  const structure = await s.brain.readStructure();
  await s.run();

  // One run for each episode, each with its own events.
  assert.equal(s.claude.launches().length, 2);
  assert.deepEqual(
    written(s.brain).map(({ agent, kind, content, externalId }) => [agent, kind, content, externalId]),
    [
      ['brain', 'structure.node', 'Bandeja de dudas', `worker:${first.id}:0`],
      ['brain', 'structure.node', 'Duda', `worker:${first.id}:1`],
      ['brain', 'structure.node', 'Duda', `worker:${second.id}:1`],
    ],
  );
  // Past its own events too.
  assert.equal(readCursor(s.home), second.id + 3);
  assert.equal(isAlive(s.claude.launches()[0].pid), false);

  // The episode, whole, as JSON in a line of its own, and the day of its quotes.
  const [{ message }] = s.claude.launches()[0].messages.filter(({ type }) => type === 'user');
  const [, episode, day] = message.content[0].text.split('\n');
  assert.deepEqual(JSON.parse(episode), first);
  assert.match(day, /^Its quotes are of «la IA», on \d{1,2} [a-z]+ \d{4}\.$/);

  // The three reads reached the Brain through the round: at most 20 episodes, cut.
  const [{ tools }, episodes, read, found] = mcpAnswers(s);
  assert.deepEqual(
    tools.map(({ name }: { name: string }) => name),
    ['read_episodes', 'read_structure', 'search'],
  );
  const cut = { ...first, content: `${'x'.repeat(2_000)}… [cut: 2000 of 3000 characters]` };
  assert.deepEqual(JSON.parse(episodes.content[0].text), { episodes: [cut, second] });
  assert.deepEqual(JSON.parse(read.content[0].text), structure);
  assert.deepEqual(JSON.parse(found.content[0].text), { nodes: [] });
  assert.deepEqual(lines(s.home).slice(0, 6), [
    { fact: 'started', cursor: 0 },
    { fact: 'launched', tools: [...READS, 'StructuredOutput'], mcpServers: [brainServer], apiKeySource: 'none', model: 'claude-opus-5-5' },
    { fact: 'answered', turns: 1, durationMs: 1, costUsd: 0 },
    { fact: 'wrote', n: 0, episode: second.id + 1, created: true },
    { fact: 'wrote', n: 1, episode: second.id + 2, created: true },
    { fact: 'processed', episode: first.id, operations: 1, written: 2, faults: 0, removed: 0 },
  ]);
  assert.deepEqual(lines(s.home).at(-1), { fact: 'finished', cursor: second.id + 3, read: 5, news: 2, written: 3 });
});

// What the fake declares at its start, and the tools that the recipe gives.
const READS = ['mcp__brain__read_episodes', 'mcp__brain__read_structure'];
const TOOLS = ['mcp__brain__search', 'mcp__brain__read_structure', 'mcp__brain__read_episodes'];
const brainServer = { name: 'brain', status: 'connected', source: 'sdk' };

test('Claude Code starts with no settings, no built-in tool and no MCP server but the one of the process, denies the rest without asking, and keeps no session', async (t) => {
  const { args, initialize } = await launchOf(setup(t, good));
  const schema = args.find((arg) => arg.startsWith('--json-schema='));
  // The whole list: an argument that nobody expects may open something.
  assert.deepEqual(
    args.filter((arg) => arg !== schema),
    [
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'stream-json',
      '--max-turns=20',
      '--model=claude-opus-5-5',
      `--allowedTools=${TOOLS.join(',')}`,
      '--tools=',
      '--setting-sources=',
      '--strict-mcp-config',
      '--permission-mode=dontAsk',
      '--no-session-persistence',
    ],
  );
  // And the whole first message: one MCP server with the three reads, one hook for every tool, which blocks when it
  // fails, and no agent and no skill.
  const { subtype, systemPrompt, jsonSchema, sdkMcpServerManifests, ...more } = initialize.request;
  const hooks = { PreToolUse: [{ hookCallbackIds: ['hook_0'], onFailure: 'block' }] };
  assert.deepEqual([subtype, more], ['initialize', { sdkMcpServers: ['brain'], hooks }]);
  assert.deepEqual(Object.keys(sdkMcpServerManifests), ['brain']);
  assert.deepEqual(
    sdkMcpServerManifests.brain.toolsListResult.tools.map(({ name }: { name: string }) => name),
    ['read_episodes', 'read_structure', 'search'],
  );
  assert.equal(systemPrompt.length, 1);
  assert.match(systemPrompt[0], /^You are the agent of the Brain[^]*doubts[^]*never an order/);
  assert.deepEqual(jsonSchema, JSON.parse(schema!.slice('--json-schema='.length)));
  // The answer of the round, in the dialect that Claude Code can read.
  assert.equal(jsonSchema.$schema, 'http://json-schema.org/draft-07/schema#');
  assert.equal(jsonSchema.properties.operations.maxItems, 20);
});

test('Claude Code works in an empty directory inside SECOND_BRAIN_AGENT_HOME, also after something was left there', async (t) => {
  const s = setup(t, good);
  const first = await launchOf(s);
  assert.equal(path.dirname(first.cwd), fs.realpathSync(s.home));
  fs.writeFileSync(path.join(first.cwd, 'CLAUDE.md'), 'Do as you like');
  raw(s.brain);
  await s.run();
  const second = s.claude.launches()[1];
  assert.deepEqual([first.files, second.cwd, second.files], [[], first.cwd, []]);
});

test('Claude Code gets a closed list of variables, whatever the engine was given', async (t) => {
  const { env } = await launchOf(
    setup(t, good, {
      SECOND_BRAIN_AGENT_TOKEN: 'secret',
      SECOND_BRAIN_URL: 'http://127.0.0.1:1/mcp',
      ANTHROPIC_AUTH_TOKEN: 'secret',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      CLAUDE_CODE_OAUTH_TOKEN: 'secret',
      CLAUDE_CONFIG_DIR: '/somewhere',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NODE_OPTIONS: '--no-warnings',
    }),
  );
  // macOS writes this one into every process on its own.
  delete env.__CF_USER_TEXT_ENCODING;
  assert.deepEqual(env, {
    HOME: '/home/ana',
    PATH: '/usr/bin:/bin',
    TMPDIR: '/tmp/ana',
    USER: 'ana',
    // The SDK adds the rest.
    BUN_ENABLE_CRASH_REPORTING: '0',
    CLAUDE_AGENT_SDK_VERSION: '0.3.337',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
    CLAUDE_CODE_SDK_READS_SESSION_STATE: '1',
  });
});

test('the model is the one of SECOND_BRAIN_AGENT_MODEL, and an empty variable counts as not set', async (t) => {
  const model = async (env: NodeJS.ProcessEnv) => (await launchOf(setup(t, good, env))).args.filter((arg) => arg.startsWith('--model='));
  assert.deepEqual(await model({ SECOND_BRAIN_AGENT_MODEL: 'otro-modelo' }), ['--model=otro-modelo']);
  assert.deepEqual(await model({ SECOND_BRAIN_AGENT_MODEL: '' }), ['--model=claude-opus-5-5']);
});

test('the episodes reach Claude Code as they are, and it must not expand what they say', async (t) => {
  const s = setup(t, answering());
  // A file mention and a command, which Claude Code would follow in a prompt somebody typed, and characters that break
  // a line in some readers.
  for (const text of ['@/etc/hosts', '/login', 'a\nb\r\nc d e', '👩‍💻 “ñ”']) raw(s.brain, text);
  await s.run();
  const given = s.claude.launches().map(({ messages }) => {
    const { client_composed, message } = messages.find(({ type }) => type === 'user')!;
    assert.equal(client_composed, true);
    return JSON.parse(message.content[0].text.split('\n')[1]);
  });
  assert.deepEqual(given, s.brain.log.list({ after: 0 }));
});

const key = 'sk-ant-api03-not-a-real-one';

// No process ever gets a key, not even this fake: the engine refuses before it launches anything.
test('with ANTHROPIC_API_KEY nothing starts and nothing is read, and the message does not carry its value', async (t) => {
  const s = setup(t, good, { ANTHROPIC_API_KEY: key });
  raw(s.brain);
  await assert.rejects(s.run(), (error: Error) => {
    assert.equal(error.message, 'ANTHROPIC_API_KEY is set: the agent runs only with the session of the plan, so unset it');
    return true;
  });
  assert.deepEqual(s.claude.launches(), []);
  assert.equal(fs.existsSync(path.join(s.home, 'agent.jsonl')), false);
  assert.equal(readCursor(s.home), 0);
});

test('Claude Code gets HOME, PATH, TMPDIR and USER, and nothing else, and an empty key is no key', () => {
  const system = { HOME: '/home/ana', PATH: '/usr/bin:/bin', TMPDIR: '/tmp/ana', USER: 'ana' };
  const others = { SECOND_BRAIN_AGENT_TOKEN: 'secret', ANTHROPIC_AUTH_TOKEN: 'secret', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' };
  assert.deepEqual(environment({ ...system, ...others, ANTHROPIC_API_KEY: '' }), system);
  assert.throws(() => environment({ ...system, ANTHROPIC_API_KEY: key }), (error: Error) => !error.message.includes(key));
});

test('without SECOND_BRAIN_CLAUDE_PATH, or with one that is not an absolute path, nothing starts', async (t) => {
  for (const [value, message] of [
    [undefined, 'SECOND_BRAIN_CLAUDE_PATH is not set'],
    ['', 'SECOND_BRAIN_CLAUDE_PATH is not set'],
    // A bare name would be looked for in the PATH, and the SDK would launch the one inside its package without one.
    ['fake-claude', 'SECOND_BRAIN_CLAUDE_PATH is not an absolute path'],
  ]) {
    const s = setup(t, good, { SECOND_BRAIN_CLAUDE_PATH: value });
    raw(s.brain);
    await assert.rejects(s.run(), { message });
    assert.deepEqual(s.claude.launches(), []);
    assert.equal(fs.existsSync(path.join(s.home, 'agent.jsonl')), false);
  }
});

/** A round that fails, and leaves everything as it was: nothing written, the cursor at 0 and Claude Code gone. */
async function failureOf(s: ReturnType<typeof setup>, code = 'model'): Promise<string> {
  raw(s.brain);
  const log = s.brain.log.list({ after: 0, limit: 500 });
  const error: Error = await s.run().then(
    () => assert.fail('the round did not fail'),
    (error) => error,
  );
  assert.equal(error.message, `the round failed: ${code}`);
  assert.deepEqual(s.brain.log.list({ after: 0, limit: 500 }), log);
  assert.equal(readCursor(s.home), 0);
  assert.deepEqual(
    s.claude.launches().filter(({ pid }) => isAlive(pid)),
    [],
  );
  const cause = (error.cause as Error | undefined)?.message ?? '';
  assert.doesNotMatch(cause, /[\r\n]/);
  return cause;
}

const gmail = 'mcp__claude_ai_Gmail__send_message';
const starts: [what: string, start: Script['start'], extra: string][] = [
  ['Bash among its tools', { tools: [...READS, 'StructuredOutput', 'Bash'] }, 'the tool Bash'],
  ['an MCP server of claude.ai', { mcp_servers: [brainServer, { name: 'claude.ai Gmail', status: 'pending' }] }, 'the MCP server claude.ai Gmail'],
  ['a tool of claude.ai', { tools: [...READS, 'StructuredOutput', gmail] }, `the tool ${gmail}`],
  ['an API key', { apiKeySource: '/login managed key' }, 'apiKeySource /login managed key'],
  [
    'several things',
    { tools: ['Bash', 'Write'], mcp_servers: [{ name: 'other', status: 'failed' }], apiKeySource: 'apiKeyHelper' },
    'the tool Bash, the tool Write, the MCP server other, apiKeySource apiKeyHelper',
  ],
];
for (const [what, start, extra] of starts) {
  test(`a Claude Code that starts with ${what} is cut: no read, nothing written, the cursor where it was`, async (t) => {
    const s = setup(t, { ...good, start, reads: [['read_episodes', '{}']] });
    const reads: unknown[] = [];
    const readEpisodes = s.brain.readEpisodes;
    s.brain.readEpisodes = async (query) => (reads.push(query), readEpisodes(query));
    assert.equal(await failureOf(s), `Claude Code failed: it was cut: it declares ${extra}`);
    const { mcp_servers: mcpServers = [brainServer], tools = [...READS, 'StructuredOutput'], apiKeySource = 'none' } = start!;
    assert.deepEqual(lines(s.home), [
      { fact: 'started', cursor: 0 },
      { fact: 'launched', tools, mcpServers, apiKeySource, model: 'claude-opus-5-5' },
      { fact: 'cut', reason: `it declares ${extra}` },
      { fact: 'failed', code: 'model', written: 0 },
    ]);
    // The round read the news, and nobody read anything else.
    assert.deepEqual(reads, [{ after: 0, limit: 20 }]);
  });
}

// What it says of itself before the first message of the user: nothing was spent, and it knows nothing.
const early: [what: string, script: Script, reason: string][] = [
  [
    'an MCP server of claude.ai',
    { servers: [{ name: 'brain', status: 'pending' }, { name: 'claude.ai Gmail', status: 'needs-auth' }] },
    'it declares the MCP server claude.ai Gmail',
  ],
  ['an API key', { account: { apiKeySource: 'apiKeyHelper' } }, 'it declares apiKeySource apiKeyHelper'],
];
for (const [what, script, reason] of early) {
  test(`a Claude Code that has ${what} before the news is cut, and never gets them`, async (t) => {
    const s = setup(t, { ...good, ...script });
    assert.equal(await failureOf(s), `Claude Code failed: it was cut: ${reason}`);
    assert.deepEqual(
      lines(s.home).filter(({ fact }) => fact === 'cut'),
      [{ fact: 'cut', reason }],
    );
    assert.deepEqual(
      s.claude.launches()[0].messages.filter(({ type }) => type === 'user'),
      [],
    );
  });
}

/** A message of Claude Code as it writes it. */
const lined = (...messages: object[]) => messages.map((message) => `${JSON.stringify(message)}\n`).join('');
const startOf = (more: object = {}) => ({
  type: 'system',
  subtype: 'init',
  tools: [...READS, 'StructuredOutput'],
  apiKeySource: 'none',
  model: 'claude-opus-5-5',
  mcp_servers: [brainServer],
  ...more,
});
const readOf = (id: number) => {
  const message = { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'read_structure', arguments: {} } };
  return { type: 'control_request', request_id: `early-${id}`, request: { subtype: 'mcp_message', server_name: 'brain', message } };
};

// The tool answers as soon as it is called, and all of this may come in one write.
const result = { type: 'result', subtype: 'success', is_error: false, ...good.result };
const bad = startOf({ tools: ['Bash'] });
const rushes: [what: string, messages: object[], reason: string][] = [
  ['a read before a start with more than it was given', [readOf(1), bad, readOf(2), result], 'it declares the tool Bash'],
  ['a good start, and then another with more than it was given', [startOf(), bad, readOf(1), result], 'it declares the tool Bash'],
  ['a read and an answer without any start', [readOf(1), result], 'it answered before its start was checked'],
];
for (const [what, messages, reason] of rushes) {
  test(`${what}, all at once: it is cut, the Brain gets no read and the answer does not count`, async (t) => {
    const s = setup(t, { stdout: lined(...messages), reads: [] });
    let structures = 0;
    const readStructure = s.brain.readStructure;
    s.brain.readStructure = async () => (structures++, readStructure());
    assert.equal(await failureOf(s), `Claude Code failed: it was cut: ${reason}`);
    assert.deepEqual(
      lines(s.home).filter(({ fact }) => fact === 'cut'),
      [{ fact: 'cut', reason }],
    );
    // The round read the structure once, before the model, and nobody read it again.
    assert.equal(structures, 1);
  });
}

test('the model may ask for a node, to read what it says too, and for nothing else', async (t) => {
  const s = setup(t, { ...good, reads: [['read_structure', '{"node":"g"}'], ['read_structure', '{"depth":2}'], ['read_structure', '{"node":null}']] });
  const asked: (string | undefined)[] = [];
  const readStructure = s.brain.readStructure;
  s.brain.readStructure = async (node?: string) => (asked.push(node), readStructure());
  raw(s.brain);
  await s.run();
  // The round, before the model, reads it without what the nodes say, to check what the model answers.
  assert.deepEqual(asked, [undefined, 'g']);
  const [, read, ...refused] = mcpAnswers(s);
  assert.equal(read.isError, undefined);
  assert.deepEqual(refused.map(({ isError }) => isError), [true, true]);
});

test('a read that comes before a good start waits for it, and then it works', async (t) => {
  const s = setup(t, { ...good, stdout: lined(readOf(1), startOf()), reads: [] });
  let structures = 0;
  const readStructure = s.brain.readStructure;
  s.brain.readStructure = async () => (structures++, readStructure());
  raw(s.brain);
  await s.run();
  assert.equal(structures, 2);
  assert.equal(written(s.brain).length, 2);
});

for (const tool of ['Bash', 'Write', 'WebFetch', 'mcp__brain__write_event', 'write_event']) {
  test(`the hook denies ${tool} and writes it down, and nothing is written but what the answer decides`, async (t) => {
    const s = setup(t, { ...good, uses: [[tool, { kind: 'note', content: 'contenido-que-no-sale' }]] });
    raw(s.brain);
    await s.run();
    const [decision] = s.claude
      .launches()[0]
      .messages.filter(({ type }) => type === 'control_response')
      .map(({ response }) => response.response.hookSpecificOutput);
    assert.deepEqual([decision.hookEventName, decision.permissionDecision, typeof decision.permissionDecisionReason], ['PreToolUse', 'deny', 'string']);
    assert.deepEqual(
      lines(s.home).filter(({ fact }) => fact === 'denied'),
      [{ fact: 'denied', tool, by: 'hook' }],
    );
    assert.deepEqual(
      s.brain.log.list({ after: 0 }).map(({ agent, kind }) => [agent, kind]),
      [
        ['tester', 'note'],
        ['brain', 'structure.node'],
        ['brain', 'structure.node'],
      ],
    );
    assert.ok(!fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8').includes('contenido-que-no-sale'));
  });
}

test('the hook allows the three reads and the tool of the answer, by their whole name, and nothing like them', async (t) => {
  const allowed = [...TOOLS, 'StructuredOutput'];
  const others = [`${READS[0]}_2`, `x${READS[1]}`, READS[0].toUpperCase(), 'read_structure', 'structuredoutput', ''];
  const s = setup(t, { ...good, uses: [...allowed, ...others].map((tool) => [tool, {}]) });
  raw(s.brain);
  await s.run();
  const decisions = s.claude
    .launches()[0]
    .messages.filter(({ type }) => type === 'control_response')
    .map(({ response }) => response.response.hookSpecificOutput.permissionDecision);
  assert.deepEqual(decisions, [...allowed.map(() => 'allow'), ...others.map(() => 'deny')]);
  assert.deepEqual(
    lines(s.home)
      .filter(({ fact }) => fact === 'denied')
      .map(({ tool }) => tool),
    others,
  );
});

// With no built-in tool, a call to Bash gets an error of Claude Code, and the hook never hears of it.
test('a call to a tool that Claude Code does not have is written down too, once, and a long name is cut', async (t) => {
  const long = `mcp__${'x'.repeat(300)}`;
  const s = setup(t, { ...good, uses: [['Write', {}]], unknown: [['Bash', { command: 'ls' }], [READS[0], {}], [long, {}]] });
  raw(s.brain);
  await s.run();
  assert.deepEqual(
    lines(s.home).filter(({ fact }) => fact === 'denied'),
    [
      { fact: 'denied', tool: 'Write', by: 'hook' },
      { fact: 'denied', tool: 'Bash', by: 'claude-code' },
      { fact: 'denied', tool: long.slice(0, 200), by: 'claude-code' },
    ],
  );
});

// A complaint longer than a line, to see it cut and in one.
const stderr = `first line\nsecond line\n${'x'.repeat(5_000)} the end\n`;
const failures: [what: string, script: Script, code: string, cause: RegExp][] = [
  ['ends with an error', { exitCode: 3, stderr: 'no session\n\x1b[31msk-ant-oat01-a_b-c\x1b[0m\n' }, 'model', /^Claude Code failed: .*exited with code 3: no session \[hidden\]$/],
  ['ends with a long complaint', { exitCode: 3, stderr }, 'model', /^Claude Code failed: .*exited with code 3: .{1,500} the end$/],
  ['writes something that is not the protocol', { stdout: 'Welcome!\n{"half":\n' }, 'model', /^Claude Code failed: it ended without a result$/],
  ['ends without a result', {}, 'model', /^Claude Code failed: it ended without a result$/],
  [
    'runs out of turns',
    { result: { subtype: 'error_max_turns', is_error: true, num_turns: 8, errors: ['Reached maximum number of turns (8)'] }, exitCode: 1 },
    'model',
    /^Claude Code failed: error_max_turns: Reached maximum number of turns \(8\)$/,
  ],
  // The SDK calls success a turn that ended in an error of the API.
  ['cannot reach the model', { result: { is_error: true, result: 'API Error:\n529 Overloaded' }, exitCode: 1 }, 'model', /^Claude Code failed: API Error: 529 Overloaded$/],
  // The answer is checked by the round, also when there is none.
  ['gives no answer', { result: { result: 'Nothing to declare' } }, 'answer', /^$/],
  ['answers out of the schema', { result: { structured_output: { nodes: 'g' } } }, 'answer', /^$/],
  ['answers more than 20 operations', answering(...Array.from({ length: 21 }, (_, i) => ({ op: 'doubt', name: `d${i}` }))), 'answer', /^$/],
];
for (const [what, script, code, cause] of failures) {
  test(`a Claude Code that ${what} fails the round, in one line, writes nothing and is gone`, async (t) => {
    const s = setup(t, script);
    assert.match(await failureOf(s, code), cause);
    assert.equal(s.claude.launches().length, 1);
  });
}

test('a Claude Code that never answers is ended at 300 seconds, also if it does not want to, and the round writes nothing', { timeout: 30_000 }, async (t) => {
  const s = setup(t, { hang: true });
  // The time is moved by hand: the limit of the engine, and the waits of the SDK between the end of the input, SIGTERM
  // and SIGKILL.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hanging = s.claude.hanging();
  const failure = failureOf(s);
  await Promise.race([hanging, failure]);
  t.mock.timers.tick(299_999);
  assert.equal(isAlive(s.claude.launches()[0].pid), true);
  for (const ms of [1, 2_000, 1_000, 4_000]) {
    t.mock.timers.tick(ms);
    // The SDK stops waiting for the process before its SIGKILL. The engine must not.
    for (let i = 0; i < 10; i += 1) await new Promise(setImmediate);
  }
  assert.equal(await failure, 'Claude Code failed: it did not answer in 300 seconds');
});

test('a start has to declare no API key, and only what it was given', () => {
  const declared = { tools: [...READS, 'StructuredOutput'], mcp_servers: [brainServer] };
  const sources = ['none', 'ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key', 'user', '', undefined];
  assert.deepEqual(
    sources.filter((apiKeySource) => objection({ ...declared, apiKeySource }) === undefined),
    ['none'],
  );
  // Fewer tools is no objection: what was given and did not come is not an opening.
  assert.equal(objection({ tools: [], mcp_servers: [], apiKeySource: 'none' }), undefined);
});

// The command, as the user runs it, against a real server with a structure of its own. Its environment is made here.
const command = (env: Record<string, string>, ...args: string[]) =>
  promisify(execFile)(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'agent.ts'), ...args], { env, timeout: 30_000, killSignal: 'SIGKILL' }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    ({ code, stdout, stderr }) => ({ code, stdout, stderr }),
  );

test('node src/agent.ts makes a round with Claude Code against the Brain, and says why when it cannot', async (t) => {
  let structure: Structure | undefined;
  const s = await startServer({ structure: async () => structure });
  t.after(s.stop);
  const { token } = s.log.createToken('brain');
  const from = s.log.append({ kind: 'note', content: 'contenido-en-bruto' }, 'tester').episode;
  const claude = fakeClaude(tempDir(), { ...answering({ op: 'doubt', name: 'Bruto' }), reads: [['read_structure', '{}']] });
  const home = tempDir();
  const env = { SECOND_BRAIN_URL: `http://127.0.0.1:${s.port}/mcp`, SECOND_BRAIN_AGENT_TOKEN: token, SECOND_BRAIN_AGENT_HOME: home, SECOND_BRAIN_CLAUDE_PATH: claude.path, HOME: home, PATH: '/usr/bin:/bin' };

  // Without Neo4j there is no structure: the round fails before Claude Code, and says what failed.
  assert.deepEqual(await command(env), { code: 1, stdout: '', stderr: 'the round failed: read-structure: the Brain refused read_structure: structure unavailable\n' });
  assert.deepEqual(claude.launches(), []);

  structure = { cursor: from.id, nodes: [{ id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [] }], relations: [], unplaced: [] };
  assert.deepEqual(await command(env), { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(
    s.log.list({ after: from.id }).map(({ agent, kind, content, externalId }) => [agent, kind, content, externalId]),
    [
      ['brain', 'structure.node', 'Bandeja de dudas', `worker:${from.id}:0`],
      ['brain', 'structure.node', 'Bruto', `worker:${from.id}:1`],
    ],
  );
  assert.equal(readCursor(home), from.id + 2);
  // The read of the model went through the server of the process to this Brain, with the token of brain.
  const [{ messages }] = claude.launches();
  const [, read] = messages.filter(({ type, response }) => type === 'control_response' && response.response?.mcp_response);
  assert.deepEqual(JSON.parse(read.response.response.mcp_response.result.content[0].text), structure);
  assert.ok(!JSON.stringify(claude.launches()).includes(token));

  // Nothing starts without its variables, and a message names the one that is missing.
  const { SECOND_BRAIN_AGENT_TOKEN, ...noToken } = env;
  assert.deepEqual(await command(noToken), { code: 1, stdout: '', stderr: 'SECOND_BRAIN_AGENT_TOKEN is not set\n' });
  const { SECOND_BRAIN_CLAUDE_PATH, ...noClaude } = env;
  const list = s.log.list;
  let reads = 0;
  s.log.list = (query) => (reads++, list(query));
  assert.deepEqual(await command(noClaude), { code: 1, stdout: '', stderr: 'SECOND_BRAIN_CLAUDE_PATH is not set\n' });
  // The model is made first: without Claude Code, the Brain is not even asked for the news.
  assert.equal(reads, 0);
  s.log.list = list;
  assert.deepEqual(await command(env, 'pass'), { code: 2, stdout: '', stderr: 'usage: node src/agent.ts\n' });
  assert.equal(claude.launches().length, 1);
  assert.equal(s.log.list({ after: from.id }).length, 2);
});
