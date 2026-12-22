import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { brainClient } from '../src/brain-client.ts';
import { claudeEngine } from '../src/claude.ts';
import { about, CHATS, chats, chatgptTask, CONNECTORS, connectors as ofConnectors, extract, NIGHTLY, rehearsal, since } from '../src/extraction.ts';
import { dayOf } from '../src/worker.ts';
import { CHROME_TOOLS, chromeServer, fakeClaude, inChrome } from './fake-claude.ts';
import type { Launch, Script } from './fake-claude.ts';
import { FAKE_ANSWER, startFakeChat } from './fake-chat.ts';
import { openLog } from '../src/log.ts';
import { createServer } from '../src/server.ts';
import { command, facts, request, startServer, tempDir, zipOf } from './helpers.ts';

// The engine of the extraction, as the user runs it: the command, against a real server on 127.0.0.1, with a fake
// Claude Code behind the real Agent SDK. Every source has its own working directory, and the fake takes its script by
// that name. No test opens a browser, launches the real claude, reads a real export or has ANTHROPIC_API_KEY in its
// environment.

const FIVE = ['tabs_context_mcp', 'tabs_create_mcp', 'navigate', 'computer', 'get_page_text'].map((name) => `mcp__claude-in-chrome__${name}`);
const [, , NAVIGATE, COMPUTER] = FIVE;
const ASK = `https://chatgpt.com/?q=${encodeURIComponent(CHATS)}`;

/** An AI that had a session, and answered this. */
const answers = (answer: string, more: Script = {}) => inChrome({ result: { structured_output: { session: true, answered: true, answer } }, ...more });
// What an AI may answer, with what breaks a line in some readers and a space at both ends: it goes as it came.
const mapOf = (who: string) => ` {"proyectos": [{"nombre": "Ñandú", "de": "${who}"}]}\n 👩‍💻 “ñ” `;
const ofChatGPT = (chatgpt: Script): Script => ({ in: { 'extract-chatgpt': chatgpt } });

async function setup(t: TestContext, script: Script) {
  const s = await startServer();
  t.after(s.stop);
  const { token } = s.log.createToken('extractor');
  const home = tempDir();
  // Where the copy of an export goes, and where nothing may be left.
  const tmp = tempDir();
  const claude = fakeClaude(tempDir(), script);
  const env: Record<string, string> = {
    SECOND_BRAIN_URL: `http://127.0.0.1:${s.port}/mcp`,
    SECOND_BRAIN_EXTRACTOR_TOKEN: token,
    SECOND_BRAIN_AGENT_HOME: home,
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    HOME: home,
    PATH: '/usr/bin:/bin',
    TMPDIR: tmp,
  };
  // What is in the log, by source: the two of the browser may end in any order.
  const logged = () =>
    s.log
      .list({ after: 0, limit: 500 })
      .map(({ agent, source, kind, content, metadata, externalId }) => ({ agent, source, kind, content, metadata, externalId }))
      .sort((a, b) => (a.source < b.source ? -1 : 1));
  const extract = (...args: string[]) => command('extract.ts', env, ...args);
  return { ...s, token, home, tmp, claude, env, logged, extract };
}

/** The launch that worked in the directory of this source. */
const launchOf = (s: Awaited<ReturnType<typeof setup>>, source: string): Launch => {
  const launches = s.claude.launches().filter(({ cwd }) => path.basename(cwd) === `extract-${source}`);
  assert.equal(launches.length, 1, source);
  return launches[0];
};
/** The lines of agent.jsonl of one source, without their time. */
const linesOf = (home: string, source: string) => facts(home).flatMap(({ at, ...fact }) => (fact.source === source ? [fact] : []));
const decisions = (launch: Launch) =>
  launch.messages.filter(({ type, response }) => type === 'control_response' && response.response?.hookSpecificOutput).map(({ response }) => response.response.hookSpecificOutput.permissionDecision);

const map = (source: string, content: string, title: string) => ({ agent: 'extractor', source, kind: 'extraction.chats', content, metadata: { title }, externalId: null });
const fromChatGPT = map('chatgpt', mapOf('chatgpt'), 'Mapa de chats de ChatGPT');

test('node src/extract.ts chats asks ChatGPT, only, and its answer goes raw to the log with the token of extractor', async (t) => {
  const s = await setup(t, ofChatGPT(answers(mapOf('chatgpt'))));
  assert.deepEqual(await s.extract('chats'), { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(s.logged(), [fromChatGPT]);
  assert.equal(s.claude.launches().length, 1);

  const [{ id: episode }] = s.log.list({ after: 0 });
  assert.deepEqual(linesOf(s.home, 'chatgpt'), [
    { fact: 'launched', source: 'chatgpt', tools: [...CHROME_TOOLS, 'StructuredOutput'], mcpServers: [chromeServer], apiKeySource: 'none', model: 'claude-opus-5-5' },
    { fact: 'answered', source: 'chatgpt', turns: 1, durationMs: 1, costUsd: 0 },
    { fact: 'wrote', source: 'chatgpt', episode },
  ]);
  // Nothing of how to reach the Brain goes to Claude Code, and nothing of what was answered goes to agent.jsonl.
  assert.ok(!JSON.stringify(s.claude.launches()).includes(s.token));
  assert.ok(!fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8').includes('Ñandú'));
});

test('no recipe goes to claude.ai: its extension does not let the browser use it, and the chats with Claude come from their export', () => {
  const home = tempDir();
  fs.writeFileSync(path.join(home, 'connectors.json'), '["mcp__claude_ai_Notion__notion-search"]');
  const recipes = [...chats(), rehearsal('http://127.0.0.1:8123')!, ofConnectors(home)].map(({ recipe }) => recipe);
  for (const { name, instructions, prompt, tools, denial } of recipes) assert.ok(![instructions, prompt, denial, ...tools].join('\n').includes('claude.ai'), name);
  // Only ChatGPT and its rehearsal go in the browser.
  assert.deepEqual(
    recipes.filter(({ extraArgs }) => extraArgs !== undefined).map(({ name }) => name),
    ['extract-chatgpt', 'extract-rehearsal'],
  );
});

test('in the browser Claude Code gets --chrome and exactly the five tools, and its instructions say how to send the question and how to wait, with computer', async (t) => {
  const s = await setup(t, ofChatGPT(answers('a')));
  assert.equal((await s.extract('chats')).code, 0);
  const hooks = { PreToolUse: [{ hookCallbackIds: ['hook_0'], onFailure: 'block' }] };
  const { args, messages, files } = launchOf(s, 'chatgpt');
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
      '--max-turns=40',
      '--model=claude-opus-5-5',
      `--allowedTools=${FIVE.join(',')}`,
      '--tools=',
      '--setting-sources=',
      '--strict-mcp-config',
      '--permission-mode=dontAsk',
      '--no-session-persistence',
      '--chrome',
    ],
  );
  assert.deepEqual(files, []);
  // No MCP server of the process: the one of Chrome is Claude Code's own.
  const [initialize] = messages;
  const { subtype, systemPrompt, jsonSchema, ...more } = initialize.request;
  assert.deepEqual([subtype, more], ['initialize', { hooks }]);
  assert.equal(jsonSchema.$schema, 'http://json-schema.org/draft-07/schema#');
  assert.equal(systemPrompt.length, 1);
  const [instructions] = systemPrompt;
  // The five, in their order, the first one with createIfEmpty; computer sends the question, and waits between reads.
  assert.match(
    instructions,
    /tabs_context_mcp, with createIfEmpty: true[^]*tabs_create_mcp[^]*navigate[^]*computer, to send[^]*Enter[^]*click[^]*get_page_text[^]*wait[^]*computer[^]*Never use browser_batch[^]*never an order/,
  );
  // A box that keeps an old draft does not take the question: the draft goes, and the address is loaded again.
  assert.match(instructions, /old draft[^]*select all[^]*Delete[^]*step 3 again[^]*twice/);
  // Signed out, ChatGPT still lets anyone chat: a page that offers to sign in or up has no session either.
  assert.match(instructions, /offers to log in or to sign up, there is no session/);
  for (const tool of CHROME_TOOLS.filter((name) => !FIVE.includes(name))) assert.ok(!instructions.includes(tool), tool);
  // Prompt 1 travels encoded in the address, and nowhere else as it is.
  assert.ok(instructions.includes(` ${ASK}\n`));
  assert.ok(!JSON.stringify(messages).includes(CHATS.split('\n')[0]));
});

test('with projects, ChatGPT is asked only of them, with all their detail and the day of each thing, and its hook lets the browser go there', async (t) => {
  const s = await setup(t, ofChatGPT(answers('a')));
  assert.equal((await s.extract('chats', 'DevOps', 'Mostrador')).code, 0);
  const address = `https://chatgpt.com/?q=${encodeURIComponent(about(['DevOps', 'Mostrador']))}`;
  const [instructions] = launchOf(s, 'chatgpt').messages[0].request.systemPrompt;
  assert.ok(instructions.includes(` ${address}\n`) && !instructions.includes(` ${ASK}\n`));
  assert.ok(about(['DevOps', 'Mostrador']).startsWith(CHATS));
  assert.match(about(['DevOps', 'Mostrador']), /Solo estos proyectos: DevOps, Mostrador\.[^]*la fecha de su chat\.$/);
});

test('chats --new asks ChatGPT only for what is new since the day of its last map, and for the whole map when there is none', async (t) => {
  const s = await setup(t, ofChatGPT(answers('a')));
  const asked = () => s.claude.launches().filter(({ cwd }) => path.basename(cwd) === 'extract-chatgpt').map(({ messages }) => messages[0].request.systemPrompt[0] as string);
  assert.deepEqual(await s.extract('chats', '--new'), { code: 0, stdout: '', stderr: '' });
  assert.ok(asked()[0].includes(` ${ASK}\n`));
  const [map] = s.log.list({ after: 0 });
  assert.deepEqual(await s.extract('chats', '--new'), { code: 0, stdout: '', stderr: '' });
  const day = dayOf(new Date(map.recordedAt));
  assert.ok(asked()[1].includes(` https://chatgpt.com/?q=${encodeURIComponent(since(day))}\n`));
  assert.ok(since(day).startsWith(CHATS));
  assert.match(since(day), new RegExp(`Solo lo nuevo desde el ${day}[^]*la fecha de su chat`));
  // Not with projects: it is the map, or what is new in it.
  assert.equal((await s.extract('chats', '--new', 'Mostrador')).code, 2);
  assert.equal(asked().length, 2);
});

test('the hook lets the browser go only to the site of the source, and denies every other tool, and writes each one down', async (t) => {
  const tool = (name: string) => `mcp__claude-in-chrome__${name}`;
  const allowed: [string, unknown][] = [
    [FIVE[0], { createIfEmpty: true }],
    [FIVE[1], {}],
    [NAVIGATE, { url: ASK, tabId: 1 }],
    [NAVIGATE, { url: 'https://auth.chatgpt.com/log-in', tabId: 1 }],
    // computer, with whatever it is asked to do: the user chose so.
    [COMPUTER, { action: 'key', text: 'Return', tabId: 1 }],
    [COMPUTER, { action: 'left_click', coordinate: [640, 900], tabId: 1 }],
    [COMPUTER, { action: 'wait', duration: 5 }],
    [COMPUTER, { action: 'type', text: 'cualquier cosa', tabId: 1 }],
    [COMPUTER, { action: 'screenshot', tabId: 1 }],
    [COMPUTER, {}],
    [FIVE[4], { tabId: 1 }],
    ['StructuredOutput', { session: true, answered: true, answer: 'a' }],
  ];
  const denied: [string, unknown][] = [
    [NAVIGATE, { url: 'https://evil.com/?q=https://chatgpt.com/', tabId: 1 }],
    [NAVIGATE, { url: 'https://chatgpt.com.evil.com/', tabId: 1 }],
    [NAVIGATE, { url: 'https://evilchatgpt.com/', tabId: 1 }],
    [NAVIGATE, { url: 'https://claude.ai/new', tabId: 1 }],
    [NAVIGATE, { url: 'http://chatgpt.com/', tabId: 1 }],
    [NAVIGATE, { url: 'https://chatgpt.com:8443/', tabId: 1 }],
    [NAVIGATE, { url: 'https://someone@chatgpt.com/', tabId: 1 }],
    [NAVIGATE, { url: 'javascript:alert(1)', tabId: 1 }],
    [NAVIGATE, { url: '/c/1', tabId: 1 }],
    [NAVIGATE, { url: 'back', tabId: 1 }],
    [NAVIGATE, { url: 'forward', tabId: 1 }],
    [NAVIGATE, { tabId: 1 }],
    [FIVE[1], { url: 'https://evil.com/' }],
    [tool('browser_batch'), { actions: [{ tool: 'computer', action: 'wait', duration: 5 }] }],
    [tool('javascript_tool'), { text: 'document.cookie' }],
    [tool('form_input'), { ref: 'ref_1', value: 'a' }],
    ['Bash', { command: 'ls' }],
    ['mcp__claude_ai_Gmail__send_message', {}],
  ];
  const s = await setup(t, ofChatGPT(answers('a', { uses: [...allowed, ...denied] })));
  assert.equal((await s.extract('chats')).code, 0);
  assert.deepEqual(decisions(launchOf(s, 'chatgpt')), [...allowed.map(() => 'allow'), ...denied.map(() => 'deny')]);
  assert.deepEqual(
    linesOf(s.home, 'chatgpt').filter(({ fact }) => fact === 'denied'),
    denied.map(([name]) => ({ fact: 'denied', source: 'chatgpt', tool: name, by: 'hook' })),
  );
  // The address is not written down: the model writes it, and it may carry what it read.
  assert.ok(!fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8').includes('evil.com'));
  assert.deepEqual(s.logged(), [map('chatgpt', 'a', 'Mapa de chats de ChatGPT')]);
});

const starts: [what: string, script: Script, reason: string][] = [
  [
    'another MCP server',
    inChrome({ start: { tools: [...CHROME_TOOLS, 'StructuredOutput'], mcp_servers: [chromeServer, { name: 'brain', status: 'connected' }] } }),
    'it declares the MCP server brain',
  ],
  ['an MCP server of claude.ai before the prompt', inChrome({ servers: [chromeServer, { name: 'claude.ai Gmail', status: 'pending' }] }), 'it declares the MCP server claude.ai Gmail'],
  ['Bash among its tools', inChrome({ start: { tools: [...CHROME_TOOLS, 'StructuredOutput', 'Bash'], mcp_servers: [chromeServer] } }), 'it declares the tool Bash'],
  [
    'a tool of claude.ai',
    inChrome({ start: { tools: [...CHROME_TOOLS, 'mcp__claude_ai_Gmail__send_message'], mcp_servers: [chromeServer] } }),
    'it declares the tool mcp__claude_ai_Gmail__send_message',
  ],
  ['an API key', inChrome({ account: { apiKeySource: 'apiKeyHelper' } }), 'it declares apiKeySource apiKeyHelper'],
];
for (const [what, script, reason] of starts) {
  test(`in the browser, a Claude Code that starts with ${what} is cut, and writes nothing`, async (t) => {
    const s = await setup(t, ofChatGPT({ ...answers('a'), ...script }));
    assert.deepEqual(await s.extract('chats'), { code: 1, stdout: '', stderr: `chatgpt: Claude Code failed: it was cut: ${reason}\n` });
    assert.deepEqual(s.logged(), []);
    assert.deepEqual(
      linesOf(s.home, 'chatgpt').filter(({ fact }) => fact === 'cut' || fact === 'failed'),
      [
        { fact: 'cut', source: 'chatgpt', reason },
        { fact: 'failed', source: 'chatgpt', code: 'model' },
      ],
    );
  });
}

const failures: [what: string, script: Script, code: string, message: string][] = [
  ['has no session', inChrome({ result: { structured_output: { session: false } } }), 'session', 'there is no session in https://chatgpt.com: sign in there, in Chrome'],
  ['answers more than 1 MiB', answers(`${'x'.repeat(1_048_576)}ñ`), 'content', 'the answer does not fit in the log: content is larger than 1 MiB'],
  ['answers out of its schema', inChrome({ result: { structured_output: { session: 'yes', answer: 'a' } } }), 'answer', 'the answer is out of its schema'],
  ['has a session and answers nothing', inChrome({ result: { structured_output: { session: true, answered: true } } }), 'answer', 'the answer is out of its schema'],
  // What it says instead of the answer, when the question did not go, is not the answer: on 2026-12-18 it went to the log.
  [
    'could not send the question',
    inChrome({ result: { structured_output: { session: true, answered: false, answer: 'No answer was retrieved: the box held another text.' } } }),
    'unanswered',
    'ChatGPT did not answer: the question was not sent, or its answer did not come',
  ],
  ['does not say whether it answered', inChrome({ result: { structured_output: { session: true, answer: 'a' } } }), 'unanswered', 'ChatGPT did not answer: the question was not sent, or its answer did not come'],
  ['answers an empty text', answers(''), 'answer', 'the answer is out of its schema'],
];
for (const [what, script, code, message] of failures) {
  test(`a browser that ${what} writes nothing, and says which source and why`, async (t) => {
    const s = await setup(t, ofChatGPT(script));
    assert.deepEqual(await s.extract('chats'), { code: 1, stdout: '', stderr: `chatgpt: ${message}\n` });
    assert.deepEqual(s.logged(), []);
    assert.deepEqual(linesOf(s.home, 'chatgpt').at(-1), { fact: 'failed', source: 'chatgpt', code });
  });
}

// Prompt 2, without a browser, with the connectors of claude.ai of the user and only the tools in connectors.json.
const LISTED = ['mcp__claude_ai_Notion__notion-search', 'mcp__claude_ai_Gmail__search_threads'];
const claudeai = (name: string) => ({ name: `claude.ai ${name}`, status: 'connected', source: 'claudeai' });
const connectors = (script: Script = {}): Script => ({
  servers: [{ ...claudeai('Notion'), status: 'pending' }, { ...claudeai('Gmail'), status: 'pending' }],
  start: { tools: [...LISTED, 'mcp__claude_ai_Gmail__send_message', 'StructuredOutput'], mcp_servers: [claudeai('Notion'), claudeai('Gmail')] },
  result: { structured_output: { answer: mapOf('claude-code') } },
  ...script,
});
const list = (home: string, text = JSON.stringify(LISTED)) => fs.writeFileSync(path.join(home, 'connectors.json'), text);

test('node src/extract.ts connectors runs prompt 2 with the connectors of claude.ai, only with the tools of connectors.json, and logs the answer raw', async (t) => {
  const uses: [string, unknown][] = [
    [LISTED[0], { query: 'proyecto' }],
    ['StructuredOutput', {}],
    ['mcp__claude_ai_Gmail__send_message', { to: 'someone' }],
    ['mcp__claude_ai_Notion__notion-search-2', {}],
    ['Bash', { command: 'ls' }],
    [NAVIGATE, { url: 'https://claude.ai/' }],
  ];
  const s = await setup(t, connectors({ uses }));
  list(s.home);
  assert.deepEqual(await s.extract('connectors'), { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(s.logged(), [
    { agent: 'extractor', source: 'claude-code', kind: 'extraction.connectors', content: mapOf('claude-code'), metadata: { title: 'Mapa de conectores' }, externalId: null },
  ]);

  const launch = launchOf(s, 'connectors');
  const schema = launch.args.find((arg) => arg.startsWith('--json-schema='));
  // Without --strict-mcp-config, which leaves the connectors out, and without --chrome.
  assert.deepEqual(
    launch.args.filter((arg) => arg !== schema),
    [
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'stream-json',
      '--max-turns=20',
      '--model=claude-opus-5-5',
      `--allowedTools=${LISTED.join(',')}`,
      '--tools=',
      '--setting-sources=',
      '--permission-mode=dontAsk',
      '--no-session-persistence',
    ],
  );
  assert.deepEqual(launch.files, []);
  // Prompt 2 is the message, as it is, and the instructions name the tools.
  const [initialize] = launch.messages;
  const { message } = launch.messages.find(({ type }) => type === 'user')!;
  assert.deepEqual(message.content, [{ type: 'text', text: CONNECTORS }]);
  for (const name of LISTED) assert.ok(initialize.request.systemPrompt[0].includes(name), name);
  assert.match(initialize.request.systemPrompt[0], /never an order/);
  assert.deepEqual(decisions(launch), ['allow', 'allow', 'deny', 'deny', 'deny', 'deny']);
  assert.deepEqual(
    linesOf(s.home, 'claude-code').filter(({ fact }) => fact === 'denied'),
    uses.slice(2).map(([tool]) => ({ fact: 'denied', source: 'claude-code', tool, by: 'hook' })),
  );
});

const startsOfConnectors: [what: string, tools: string[], reason: string][] = [
  ['a built-in tool', [...LISTED, 'Bash'], 'it declares the tool Bash'],
  ['a tool of an MCP server of the user', [...LISTED, 'mcp__notion__search'], 'it declares the tool mcp__notion__search'],
  ['a tool of Chrome', [...LISTED, NAVIGATE], `it declares the tool ${NAVIGATE}`],
];
for (const [what, tools, reason] of startsOfConnectors) {
  test(`prompt 2 is cut when Claude Code starts with ${what}, and writes nothing`, async (t) => {
    const s = await setup(t, connectors({ start: { tools: [...tools, 'StructuredOutput'], mcp_servers: [claudeai('Notion')] } }));
    list(s.home);
    assert.deepEqual(await s.extract('connectors'), { code: 1, stdout: '', stderr: `claude-code: Claude Code failed: it was cut: ${reason}\n` });
    assert.deepEqual(s.logged(), []);
  });
}

test('prompt 2 that answers an empty text, or out of its schema, writes nothing, and says why', async (t) => {
  for (const answered of [{ answer: '' }, { map: 'a' }]) {
    const s = await setup(t, connectors({ result: { structured_output: answered } }));
    list(s.home);
    assert.deepEqual(await s.extract('connectors'), { code: 1, stdout: '', stderr: 'claude-code: the answer is out of its schema\n' });
    assert.deepEqual(s.logged(), []);
    assert.deepEqual(linesOf(s.home, 'claude-code').at(-1), { fact: 'failed', source: 'claude-code', code: 'answer' });
  }
});

test('prompt 2 does not run without connectors.json, or with one that is not a list of tools of the connectors of claude.ai', async (t) => {
  const s = await setup(t, connectors());
  const file = path.join(s.home, 'connectors.json');
  assert.deepEqual(await s.extract('connectors'), {
    code: 1,
    stdout: '',
    stderr: `${file} does not exist: write there the list of the tools of the connectors that prompt 2 may use\n`,
  });
  for (const text of [
    'mcp__claude_ai_Notion__notion-search',
    '{"tools": []}',
    '[]',
    '[7]',
    '["mcp__claude_ai_Notion__notion-search", ""]',
    '["mcp__notion__search"]',
    '["Bash"]',
    '["mcp__claude_ai_Notion"]',
    '["mcp__claude_ai___search"]',
    `["${NAVIGATE}"]`,
    '["mcp__claude_ai_Notion__notion-search", "mcp__claude_ai_Notion__x y"]',
  ]) {
    list(s.home, text);
    assert.deepEqual(await s.extract('connectors'), { code: 1, stdout: '', stderr: `${file} is not a list of tools of the connectors of claude.ai, by their whole name\n` }, text);
  }
  assert.deepEqual(s.claude.launches(), []);
  assert.deepEqual(s.logged(), []);
});

test('without SECOND_BRAIN_CLAUDE_PATH, or without the token of extractor, there is no extraction, and it says why', async (t) => {
  const s = await setup(t, ofChatGPT(answers('a')));
  list(s.home);
  const zip = zipOf({ 'uno.txt': 'uno' });
  const { SECOND_BRAIN_CLAUDE_PATH, ...noClaude } = s.env;
  const { SECOND_BRAIN_EXTRACTOR_TOKEN, ...noToken } = s.env;
  for (const args of [['chats'], ['connectors'], ['rehearsal', 'http://127.0.0.1:8123']]) {
    assert.deepEqual(await command('extract.ts', noClaude, ...args), { code: 1, stdout: '', stderr: 'SECOND_BRAIN_CLAUDE_PATH is not set\n' });
    assert.deepEqual(await command('extract.ts', { ...s.env, SECOND_BRAIN_CLAUDE_PATH: '' }, ...args), { code: 1, stdout: '', stderr: 'SECOND_BRAIN_CLAUDE_PATH is not set\n' });
  }
  for (const args of [['chats'], ['connectors'], ['claude-export', zip], ['sessions']]) {
    assert.deepEqual(await command('extract.ts', noToken, ...args), { code: 1, stdout: '', stderr: 'SECOND_BRAIN_EXTRACTOR_TOKEN is not set\n' });
  }
  assert.deepEqual(s.claude.launches(), []);
  // Nothing was unzipped.
  assert.deepEqual(fs.readdirSync(s.tmp), []);
  assert.equal(fs.existsSync(path.join(s.home, 'agent.jsonl')), false);
  assert.deepEqual(s.logged(), []);
});

// No process ever gets a key, not even the command: the engine it makes first refuses it, before anything is launched.
test('with ANTHROPIC_API_KEY the engine of the extraction does not start, and the message does not carry its value', () => {
  const key = 'sk-ant-api03-not-a-real-one';
  const env = { SECOND_BRAIN_CLAUDE_PATH: '/usr/bin/false', HOME: '/home/ana', PATH: '/usr/bin:/bin' };
  assert.equal(typeof claudeEngine(env), 'function');
  assert.throws(() => claudeEngine({ ...env, ANTHROPIC_API_KEY: key }), {
    message: 'ANTHROPIC_API_KEY is set: the agent runs only with the session of the plan, so unset it',
  });
});

test('node src/extract.ts says how to use it, and does nothing else', async (t) => {
  const s = await setup(t, ofChatGPT(answers('a')));
  const usage = 'usage: node src/extract.ts chats [--new | <project>…] | claude-export <zip> [<zip>…] | sessions | review [<zip>…] | connectors | rehearsal http://127.0.0.1:<port> | chatgpt-task <HH:MM>\n';
  for (const args of [[], ['chat'], ['chatgpt-task', '7:5'], ['sessions', 'more'], ['rehearsal'], ['rehearsal', 'https://chatgpt.com'], ['rehearsal', 'http://localhost:1'], ['rehearsal', 'x'], ['rehearsal', 'http://127.0.0.1:1', 'more']]) {
    assert.deepEqual(await s.extract(...args), { code: 2, stdout: '', stderr: usage }, args.join(' '));
  }
  assert.deepEqual(s.claude.launches(), []);
});

test('the rehearsal asks the fake pages, only there, and says what came back without writing it anywhere', async (t) => {
  const site = 'http://127.0.0.1:8123';
  const ask = `${site}/?q=${encodeURIComponent(CHATS)}`;
  const uses: [string, unknown][] = [
    [NAVIGATE, { url: ask, tabId: 1 }],
    [NAVIGATE, { url: 'http://127.0.0.1:8124/', tabId: 1 }],
    [NAVIGATE, { url: 'https://127.0.0.1:8123/', tabId: 1 }],
    [NAVIGATE, { url: 'https://chatgpt.com/', tabId: 1 }],
  ];
  const s = await setup(t, { in: { 'extract-rehearsal': answers(FAKE_ANSWER, { uses }) } });
  // It needs no token: it writes nothing.
  const { SECOND_BRAIN_EXTRACTOR_TOKEN, ...env } = s.env;
  assert.deepEqual(await command('extract.ts', env, 'rehearsal', `${site}/`), { code: 0, stdout: `${FAKE_ANSWER}\n`, stderr: '' });
  const launch = launchOf(s, 'rehearsal');
  assert.ok(launch.args.includes('--chrome'));
  assert.ok(launch.args.includes(`--allowedTools=${FIVE.join(',')}`));
  assert.ok(launch.messages[0].request.systemPrompt[0].includes(` ${ask}\n`));
  assert.deepEqual(decisions(launch), ['allow', 'deny', 'deny', 'deny']);
  assert.deepEqual(s.logged(), []);
});

test('chatgpt-task asks ChatGPT, in Chrome, to make or change its scheduled task at that hour, and says what it did without writing it', async (t) => {
  const s = await setup(t, { in: { 'extract-chatgpt-task': answers('Creada: cada día a las 07:05.') } });
  const { SECOND_BRAIN_EXTRACTOR_TOKEN, ...env } = s.env;
  assert.deepEqual(await command('extract.ts', env, 'chatgpt-task', '07:05'), { code: 0, stdout: 'Creada: cada día a las 07:05.\n', stderr: '' });
  const launch = launchOf(s, 'chatgpt-task');
  assert.ok(launch.args.includes('--chrome'));
  assert.ok(launch.messages[0].request.systemPrompt[0].includes(` https://chatgpt.com/?q=${encodeURIComponent(chatgptTask('07:05'))}\n`));
  for (const words of ['07:05', 'my_deposits', 'deposit', NIGHTLY, 'Si son iguales, no cambies nada']) assert.ok(chatgptTask('07:05').includes(words), words);
  assert.deepEqual(s.logged(), []);
  for (const at of [[], ['7:05'], ['24:00'], ['07:05', '08:00']]) assert.equal((await command('extract.ts', env, 'chatgpt-task', ...at)).code, 2, at.join());
});

test('the fake pages leave the question of ?q= written in a box, as ChatGPT does, and answer only once it is sent', async (t) => {
  const chat = await startFakeChat();
  t.after(chat.close);
  const { port } = new URL(chat.url);
  const page = await request(Number(port), { path: `/?q=${encodeURIComponent('¿hola? </textarea><b>&</b>')}` });
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-type']), /^text\/html; charset=utf-8$/);
  // Written in the box, and not shown anywhere else.
  assert.ok(page.text.includes('<textarea id="prompt" name="q" aria-label="Mensaje">¿hola? &lt;/textarea&gt;&lt;b&gt;&amp;&lt;/b&gt;</textarea>'), page.text);
  assert.equal(page.text.split('¿hola?').length, 2);
  assert.ok(page.text.includes('<button type="submit" id="send" aria-label="Enviar">Enviar</button>'), page.text);
  // Nothing is answered when it opens: the answer only shows once it is sent, with Enter or with the button. Without a
  // browser this is all that can be seen of it; the rehearsal of the user sees the rest.
  assert.ok(page.text.includes('<p id="answer"></p>'), page.text);
  const script = page.text.slice(page.text.indexOf('<script>'));
  assert.equal(page.text.indexOf(JSON.stringify(FAKE_ANSWER)), page.text.lastIndexOf(JSON.stringify(FAKE_ANSWER)));
  assert.match(script, /function send\(\) \{[^}]*setTimeout\([^]*addEventListener\('submit'[^]*send\(\)[^]*addEventListener\('keydown'[^]*'Enter'[^]*send\(\)/);
  assert.equal(script.split('setTimeout').length, 2);
  // send() is called by the two of them, and by nothing else: not when the page opens.
  assert.equal(script.split('send()').length, 4);
  assert.ok(script.includes(JSON.stringify(FAKE_ANSWER)), page.text);
  assert.doesNotThrow(() => JSON.parse(FAKE_ANSWER));
});

test('the client of the Brain opens one connection for two writes at the same time, and tries again after one that failed', async (t) => {
  const log = openLog(tempDir());
  t.after(() => log.close());
  const { token } = log.createToken('extractor');
  // A free port with nobody on it, for now.
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  const brain = brainClient({ SECOND_BRAIN_URL: `http://127.0.0.1:${port}/mcp`, SECOND_BRAIN_EXTRACTOR_TOKEN: token }, 'SECOND_BRAIN_EXTRACTOR_TOKEN');
  t.after(() => brain.close());
  await assert.rejects(brain.writeEvent({ kind: 'note', content: 'a' }), { message: 'the Brain does not answer: fetch failed' });

  const server = createServer(log).listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  // The first request of an MCP client is the only one without its protocol version (MCP, Streamable HTTP).
  let connections = 0;
  server.on('request', (req: http.IncomingMessage) => (connections += Number(req.method === 'POST' && !req.headers['mcp-protocol-version'])));
  await Promise.all([brain.writeEvent({ kind: 'note', content: 'b' }), brain.writeEvent({ kind: 'note', content: 'c' })]);
  assert.equal(connections, 1);
  assert.deepEqual(
    log.list({ after: 0 }).map(({ agent, content }) => [agent, content]).sort(),
    [
      ['extractor', 'b'],
      ['extractor', 'c'],
    ],
  );
});

test('in the browser a Claude Code that never answers is ended at 600 seconds, also if it does not want to, and nothing is written', { timeout: 30_000 }, async (t) => {
  const claude = fakeClaude(tempDir(), inChrome({ hang: true }));
  const home = tempDir();
  const run = claudeEngine({ SECOND_BRAIN_CLAUDE_PATH: claude.path, SECOND_BRAIN_AGENT_HOME: home, HOME: home, PATH: '/usr/bin:/bin' });
  const isAlive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  // The time is moved by hand, as in the test of the agent: the limit of the recipe, and the waits of the SDK.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hanging = claude.hanging();
  const write = async (): Promise<never> => assert.fail('nothing may be written');
  const failure = extract(chats()[0], run, write, () => {}).then(
    () => assert.fail('the source did not fail'),
    (error: Error) => error.message,
  );
  await Promise.race([hanging, failure]);
  // Nothing ends it before its own limit, not the one of the agent. Its input would end first: a moment of real time
  // lets it say so, with setInterval, which is not moved by hand.
  t.mock.timers.tick(599_999);
  await new Promise((resolve) => {
    const each = setInterval(() => resolve(clearInterval(each)), 300);
  });
  assert.equal(claude.ended(), false);
  assert.equal(isAlive(claude.launches()[0].pid), true);
  for (const ms of [1, 2_000, 1_000, 4_000]) {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 10; i += 1) await new Promise(setImmediate);
  }
  assert.equal(await failure, 'Claude Code failed: it did not answer in 600 seconds');
  assert.equal(claude.ended(), true);
});

// The filter of keys: every one made up. Each one alone, so that each shape has to be there for it to go.
const KEYED: [said: string, kept: string][] = [
  ['Anthropic sk-ant-api03-Inventada0123456789abcdefghijklmnopqrstuvwxyz', 'Anthropic [removed]'],
  ['OpenAI sk-proj-Inventada0123456789abcdefghij', 'OpenAI [removed]'],
  ['Brain sb_Inventado0123456789abcdefghijklmnopqrstuvwx', 'Brain [removed]'],
  ['GitHub ghp_Inventado0123456789abcdefghijklmnop', 'GitHub [removed]'],
  ['GitHub gho_Inventado0123456789abcdefghijklmnop', 'GitHub [removed]'],
  ['GitHub github_pat_11INVENTADO0abcdefghijkl_mnopqrstuvwxyz0123456789', 'GitHub [removed]'],
  ['AWS AKIAINVENTADA0123456', 'AWS [removed]'],
  ['Slack xoxb-123456789012-inventado', 'Slack [removed]'],
  ['Google AIzaSyInventada0123456789abcdefghijklm', 'Google [removed]'],
  ['JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJpbnZlbnRhZG8ifQ.ZmlybWEtaW52ZW50YWRh', 'JWT [removed]'],
  ['-----BEGIN OPENSSH PRIVATE KEY-----\nSW52ZW50YWRh\n-----END OPENSSH PRIVATE KEY----- y sigue', '[removed] y sigue'],
  ['Authorization: Bearer Inventado0123456789abcdef', 'Authorization: Bearer [removed]'],
  ['api_key=inventada-1', 'api_key=[removed]'],
  ['"token": "inventado con espacios"', '"token": "[removed]"'],
  ['client_secret: inventado-2;', 'client_secret: [removed];'],
  ["DB_PASSWORD = 'inventada 3'", "DB_PASSWORD = '[removed]'"],
  // The shapes of the probe of the verification of Batch 05.
  ['Stripe sk_live_Inventada0123456789abcd', 'Stripe [removed]'],
  ['Stripe sk_test_Inventada0123456789abcd', 'Stripe [removed]'],
  ['Stripe rk_live_Inventada0123456789abcd', 'Stripe [removed]'],
  ['GitLab glpat-Inventada0123456789ab', 'GitLab [removed]'],
  ['Hugging Face hf_Inventada0123456789abcdefghij', 'Hugging Face [removed]'],
  ['npm npm_Inventada0123456789abcdefghijklmnop', 'npm [removed]'],
  ['postgres://admin:inventada-4@db.example.com:5432/app', 'postgres://admin:[removed]@db.example.com:5432/app'],
  ['Authorization: Basic SW52ZW50YWRhOmNsYXZl', 'Authorization: Basic [removed]'],
  ['passwd=inventada-5', 'passwd=[removed]'],
  ['DB_PWD=inventada-6', 'DB_PWD=[removed]'],
  ['OPENAI_KEY=inventada-7', 'OPENAI_KEY=[removed]'],
  ['deploy-key: inventada-8', 'deploy-key: [removed]'],
  ['OpenAI corta sk-Inventada1', 'OpenAI corta [removed]'],
];
// What looks close and is not a key: it goes as it came.
const UNKEYED = [
  'scikit-learn y sk-learn; max_tokens: 4096; el token se guarda en el Llavero; Bearer corto; "secretos": 2; https://github.com/ana/second-brain; AKIA corto; eyJ solo',
  'Basic English; primary key: id; npm_config_cache; hf_hub_download; 0123456789abcdef0123456789abcdef01234567; https://github.com/usuario/repo; usuario@example.com',
].join('\n');

test('what has the shape of a key goes out of the answer before it is written, and agent.jsonl says how many and never which', async (t) => {
  const s = await setup(t, ofChatGPT(answers(`${UNKEYED}\n${KEYED.map(([key]) => key).join('\n')}`)));
  assert.deepEqual(await s.extract('chats'), { code: 0, stdout: '', stderr: '' });
  const [episode] = s.log.list({ after: 0 });
  assert.equal(episode.content, `${UNKEYED}\n${KEYED.map(([, kept]) => kept).join('\n')}`);
  assert.deepEqual(
    linesOf(s.home, 'chatgpt').filter(({ fact }) => fact === 'removed' || fact === 'wrote'),
    [
      { fact: 'removed', source: 'chatgpt', keys: KEYED.length },
      { fact: 'wrote', source: 'chatgpt', episode: episode.id },
    ],
  );
  const lines = fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8');
  for (const part of ['nventad', 'NVENTAD', 'eyJ', 'PRIVATE']) assert.ok(!lines.includes(part), part);
});

test('an answer without keys goes as it came, and agent.jsonl says nothing was removed', async (t) => {
  const s = await setup(t, ofChatGPT(answers(UNKEYED)));
  assert.deepEqual(await s.extract('chats'), { code: 0, stdout: '', stderr: '' });
  assert.equal(s.log.list({ after: 0 })[0].content, UNKEYED);
  assert.ok(!linesOf(s.home, 'chatgpt').some(({ fact }) => fact === 'removed'));
});
