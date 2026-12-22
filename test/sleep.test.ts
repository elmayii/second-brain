import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Recipe } from '../src/claude.ts';
import { caffeinate, heavySleep } from '../src/heavy-sleep.ts';
import type { Episode } from '../src/log.ts';
import { readCursor } from '../src/pass.ts';
import type { Structure } from '../src/projector.ts';
import { fakeClaude } from './fake-claude.ts';
import { callsOf, command, exported, facts, fakeBrain, fakeProgram, leaveSession, raw, sessionLine, startServer, tempDir, zipOf } from './helpers.ts';

// The heavy sleep: its sources one after another, and then the method. The rest of the log is for the worker, which does
// not process while the sleep holds its lock. The Brain and the engine are made here, and so are the ZIP, the sessions and connectors.json. No test
// launches the real claude, opens a browser, reads the real ~/.claude or launches the sleep for real.

// What Claude Code is launched for. The two sources of chats are read without it, and ChatGPT is never asked here.
const ASKED = ['extract-connectors'];
const SOURCES = ['claude', 'claude-code-sessions', 'claude-code'];
/** What a sleep writes with every source there, as [source, content, externalId]. */
const whole = (start: string) => [
  ['claude', '## tú, 2026-03-04 10:01\n\ncontenido-inventado', 'chat:chat-1:chat-1-1'],
  ['claude-code-sessions', '## tú, 2026-03-04 10:01\n\ncontenido-de-sesion', 'chat:sesion:sesion-1'],
  ['claude-code', 'mapa-de-extract-connectors', `sleep:${start}`],
];
const one = { wrote: 1, already: 0, waiting: 0, large: 0 };
/** The sources in the line slept, when all of them had that outcome: ChatGPT is always off. */
const all = (outcome: string) => ({ chatgpt: 'off', ...Object.fromEntries(SOURCES.map((source) => [source, outcome])) });
/** What the method did, in the line slept, when there was nothing for it to do. */
const idle = { projects: 0, failed: 0, events: 0, nodes: 0, doubts: 0, calls: 0 };

/** A ZIP of the export, made up, with one chat. */
const exportZip = () => zipOf({ 'conversations.json': JSON.stringify([exported('chat-1', 'Uno', 'contenido-inventado')]) });

/** A HOME with a made-up session of Claude Code. */
function userWithSessions(): string {
  const user = tempDir();
  leaveSession(user, 'sesion', [sessionLine('sesion', 1, 'contenido-de-sesion')]);
  return user;
}

const listed = (home: string, text = '["mcp__claude_ai_Notion__notion-search"]') => fs.writeFileSync(path.join(home, 'connectors.json'), text);

// Maps known whatever their episode: a new one would be proposed again.
const KNOWN_MAPS = { 'map:chatgpt': Number.MAX_SAFE_INTEGER, 'map:claude-code': Number.MAX_SAFE_INTEGER };

function setup(t: TestContext, { zips = true, sessions = true, connectors = true } = {}) {
  const brain = fakeBrain(t);
  const home = tempDir();
  const user = sessions ? userWithSessions() : tempDir();
  if (connectors) listed(home);
  // Every chat and every map of these tests is known and of no project: the method has nothing to ask, but where a test
  // says so.
  const known = ['map:chatgpt', 'map:claude-code', 'chat-1', 'chat-2', 'sesion'];
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ approved: true, projects: [], none: known, titles: {}, maps: KNOWN_MAPS }));
  // What happened, in its order: caffeinate, each source asked, each run of the model.
  const timeline: string[] = [];
  // What each source answers, by the name of its recipe: an Error makes the engine fail.
  const answers: Record<string, unknown> = {};
  let running = 0;
  let most = 0;
  // The sources that sleep.json had when each one was asked: what a sleep cut short there would go on from.
  const noted: Record<string, string[]> = {};
  const run = async (recipe: Recipe) => {
    timeline.push(recipe.name);
    noted[recipe.name] = Object.keys(JSON.parse(fs.readFileSync(path.join(home, 'sleep.json'), 'utf8')).sources);
    running += 1;
    most = Math.max(most, running);
    await delay(5);
    running -= 1;
    const answer = answers[recipe.name] ?? { answer: `mapa-de-${recipe.name}` };
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const said: string[] = [];
  const zip = zips ? [exportZip()] : [];
  return {
    brain,
    home,
    user,
    timeline,
    answers,
    noted,
    said,
    most: () => most,
    // With something new in the raw, which is for the worker: the sleep leaves it.
    sleep: (more: Partial<Parameters<typeof heavySleep>[0]> = {}) => (
      raw(brain),
      heavySleep({
        run,
        write: async (event) => brain.log.append(event, 'extractor'),
        brain,
        home,
        user,
        zips: zip,
        awake: async () => void timeline.push('awake'),
        say: (line) => said.push(line),
        ...more,
      })
    ),
    /** What extractor wrote, in its order. */
    extracted: () => brain.log.list({ after: 0, limit: 500 }).filter(({ agent }) => agent === 'extractor'),
    state: () => JSON.parse(fs.readFileSync(path.join(home, 'sleep.json'), 'utf8')),
    slept: () => facts(home).filter(({ fact }) => fact === 'slept').map(({ at, ...fact }) => fact),
  };
}

test('the sleep asks its sources one after another and in order, with the externalId of the sleep, and ends with the method, without passes', async (t) => {
  const s = setup(t);
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  // caffeinate first, then its three sources, never two at a time, and nothing after them: the method had nothing to do.
  assert.deepEqual(s.timeline, ['awake', ...ASKED]);
  assert.equal(s.most(), 1);
  const { start, sources, finished } = s.state();
  assert.ok(!Number.isNaN(Date.parse(start)));
  const extracted = s.extracted();
  assert.deepEqual(
    extracted.map(({ source, content, externalId }) => [source, content, externalId]),
    whole(start),
  );
  assert.deepEqual(sources, Object.fromEntries(SOURCES.map((source, i) => [source, extracted[i].id])));
  assert.equal(finished, true);
  // Each source is noted as soon as it is written, and the start before the first one.
  assert.deepEqual(
    ASKED.map((name) => s.noted[name]),
    [SOURCES.slice(0, 2)],
  );
  assert.deepEqual(s.slept(), [
    { fact: 'slept', start, fresh: true, sources: all('wrote'), chats: { claude: one, 'claude-code-sessions': one }, method: idle, ending: 'consumed' },
  ]);
  // What is in the raw is for the worker: the cursor is where it was, and brain wrote nothing.
  assert.equal(readCursor(s.home), 0);
  assert.deepEqual(
    s.brain.log.list({ after: 0, limit: 500 }).filter(({ agent }) => agent === 'brain'),
    [],
  );
  assert.deepEqual(s.said, []);
  // Nothing of what the sources answered, or of the chats, is in agent.jsonl.
  for (const part of ['mapa-de-', 'contenido', 'Uno']) assert.ok(!fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8').includes(part), part);
});

test('the sleep never asks ChatGPT, whatever priority.json says: the user asks for its map, from the web', async (t) => {
  for (const order of [['chatgpt'], ['chatgpt', 'claude', 'claude-code-sessions', 'claude-code']]) {
    const s = setup(t);
    fs.writeFileSync(path.join(s.home, 'priority.json'), JSON.stringify(order));
    assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
    assert.ok(!s.timeline.includes('extract-chatgpt'), order.join());
    assert.equal(s.slept()[0].sources.chatgpt, 'off');
  }
});

test('with nothing new, the sleep ends in consumed without a call to the model', async (t) => {
  const s = setup(t, { connectors: false });
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  // Another sleep: its chats are there already, and the method has nothing to read.
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake', 'awake']);
  assert.deepEqual([s.slept()[1].sources.claude, s.slept()[1].sources['claude-code-sessions'], s.slept()[1].method.calls], ['already', 'already', 0]);
});

// The method is under test in test/method.test.ts: here, what the sleep does with each of its ends.
const proposal = { projects: [{ id: 'tienda', name: 'Tienda-inventada', project: false, chats: [2] }] };
const APPROVED = { approved: true, projects: [{ id: 'tienda', name: 'Tienda-inventada', project: false, chats: ['chat-1'] }], none: ['map:chatgpt', 'map:claude-code', 'sesion'], titles: {}, maps: KNOWN_MAPS };
function shop(s: ReturnType<typeof setup>) {
  Object.assign(s.answers, {
    'method-projects': proposal,
    'method-read': { data: [{ what: 'Algo', who: 'tú', day: '2026-03-04', episode: 2, quote: 'contenido-inventado' }], traits: [] },
    'method-tree': {
      nodes: [{ id: 'tienda/hoja', type: 'leaf', parent: 'tienda', name: 'Hoja-inventada', text: 'Una hoja', saidBy: 'user', data: [1] }],
      ...{ changes: [], moves: [], invalidations: [], relations: [], doubts: [] },
    },
    'method-reports': { texts: [{ id: 'tienda/hoja', body: '**Conclusión.** Informe-inventado.' }] },
    'method-suns': { texts: [{ id: 'tienda', idea: 'Idea-inventada', body: '**Idea central.** Una: [[tienda/hoja]].' }] },
  });
}

test('the first sleep stops with the projects for the user to review, halfway; approved, the next launch asks no source, and orders them', async (t) => {
  const s = setup(t);
  shop(s);
  fs.rmSync(path.join(s.home, 'projects.json'));
  assert.deepEqual(await s.sleep(), { ending: 'waiting-projects', finished: false });
  assert.deepEqual(s.timeline, ['awake', ...ASKED, 'method-projects']);
  assert.deepEqual(s.said, ['projects: waiting for your review, in the web or in projects.json. Launch the sleep again when they are approved']);
  assert.deepEqual([s.slept()[0].ending, s.state().finished], ['waiting-projects', false]);
  assert.equal(readCursor(s.home), 0);
  assert.ok(fs.existsSync(path.join(s.home, 'work')));

  s.timeline.length = 0;
  fs.writeFileSync(path.join(s.home, 'projects.json'), JSON.stringify(APPROVED));
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake', 'method-read', 'method-tree', 'method-reports', 'method-suns']);
  assert.deepEqual(s.slept()[1].method, { projects: 1, failed: 0, events: 3, nodes: 2, doubts: 0, calls: 4 });
  assert.deepEqual(s.slept()[1].sources, all('done'));
  // The answers of the model are contents: they go when the sleep ends.
  assert.equal(fs.existsSync(path.join(s.home, 'work')), false);
  const lines = fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8');
  for (const part of ['nventad', 'tienda', 'Uno']) assert.ok(!lines.includes(part), part);
});

test('a project that fails leaves the sleep halfway, with its answers kept; when no project goes, it fails', async (t) => {
  const s = setup(t);
  shop(s);
  fs.writeFileSync(path.join(s.home, 'projects.json'), JSON.stringify(APPROVED));
  s.answers['method-suns'] = new Error('se acabó el plan');
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: false });
  assert.deepEqual(s.said, ['project 1: the method failed: model: se acabó el plan']);
  shop(s);
  s.timeline.length = 0;
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake', 'method-suns']);

  // A list that is not one, and one that cannot be proposed.
  s.timeline.length = 0;
  fs.writeFileSync(path.join(s.home, 'projects.json'), '{}');
  assert.deepEqual(await s.sleep(), { ending: 'method-failed', finished: false });
  assert.equal(s.said.at(-1), 'projects.json is not the list of the projects: delete it, and the next sleep proposes them again');
  fs.rmSync(path.join(s.home, 'projects.json'));
  s.answers['method-projects'] = new Error('se acabó el plan');
  assert.deepEqual(await s.sleep(), { ending: 'method-failed', finished: false });
  // A new sleep starts without what another one kept.
  fs.writeFileSync(path.join(s.home, 'work', 'de-otro-sueño.json'), '{}');
  fs.rmSync(path.join(s.home, 'sleep.json'));
  await s.sleep();
  assert.equal(fs.existsSync(path.join(s.home, 'work', 'de-otro-sueño.json')), false);
});

test('a source that is not there is skipped with its reason, and does not leave the sleep halfway', async (t) => {
  const s = setup(t, { zips: false, sessions: false, connectors: false });
  // A .claude without projects/.
  fs.mkdirSync(path.join(s.user, '.claude'));
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake']);
  assert.deepEqual(s.said, [
    'claude: skipped: no ZIP of the export was given',
    'claude-code-sessions: skipped: there is no folder ~/.claude/projects',
    `claude-code: skipped: ${path.join(s.home, 'connectors.json')} does not exist: write there the list of the tools of the connectors that prompt 2 may use`,
  ]);
  assert.deepEqual(s.slept()[0].sources, all('skipped'));
  assert.deepEqual(s.state().sources, {});
  // Without a .jsonl in projects/ there are no sessions either.
  fs.mkdirSync(path.join(s.user, '.claude', 'projects', '-Users-ana-proyecto'), { recursive: true });
  s.said.length = 0;
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.ok(s.said.includes('claude-code-sessions: skipped: there is no session in ~/.claude/projects'));
});

test('a source that fails does not stop the others nor the method, and leaves the sleep halfway', async (t) => {
  const s = setup(t);
  s.answers['extract-connectors'] = new Error('los conectores fallaron');
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: false });
  assert.deepEqual(s.timeline, ['awake', ...ASKED]);
  assert.deepEqual(s.said, ['claude-code: los conectores fallaron']);
  assert.deepEqual(
    s.extracted().map(({ source }) => source),
    SOURCES.slice(0, 2),
  );
  assert.deepEqual(s.slept()[0].sources, { chatgpt: 'off', claude: 'wrote', 'claude-code-sessions': 'wrote', 'claude-code': 'failed' });
  assert.equal(s.state().finished, false);
});

test('a suspect that nobody reviewed does not go: the sleep says how many, finishes all the same, and the next one looks at it again', async (t) => {
  const s = setup(t, { sessions: false, connectors: false, zips: false });
  const named = exported('chat-2', 'Título-sospechoso', 'contraseña '.repeat(5));
  const zips = [zipOf({ 'conversations.json': JSON.stringify([exported('chat-1', 'Uno', 'a', 'ñ'.repeat(600_000)), named]) })];
  const chats = () => s.extracted().filter(({ source }) => source === 'claude');
  const left = (waiting: number) => `claude: 0 chats written, 0 already there, ${waiting} waiting for your review, 1 over the limit of the log`;
  assert.deepEqual(await s.sleep({ zips }), { ending: 'consumed', finished: true });
  assert.equal(s.said[0], left(1));
  assert.deepEqual([s.slept()[0].sources.claude, s.slept()[0].chats], ['skipped', { claude: { wrote: 0, already: 0, waiting: 1, large: 1 } }]);
  assert.equal('claude' in s.state().sources, false);
  assert.deepEqual(chats(), []);
  // A review that is not one stops its source, and only it.
  fs.writeFileSync(path.join(s.home, 'chats.json'), '{"chat-2": true}');
  assert.deepEqual(await s.sleep({ zips }), { ending: 'consumed', finished: false });
  assert.deepEqual(s.slept()[1].sources, { chatgpt: 'off', claude: 'failed', 'claude-code-sessions': 'skipped', 'claude-code': 'skipped' });
  assert.deepEqual(chats(), []);
  // Reviewed, it goes.
  fs.writeFileSync(path.join(s.home, 'chats.json'), '{"chat-2": "chat-2-1"}');
  assert.deepEqual(await s.sleep({ zips }), { ending: 'consumed', finished: true });
  assert.deepEqual(chats().map(({ metadata }) => metadata!.title), ['Título-sospechoso']);
  assert.ok(!fs.readFileSync(path.join(s.home, 'agent.jsonl'), 'utf8').includes('sospechoso'));
});

test('a ZIP that cannot be unzipped, a connectors.json that is not valid and a link in projects/ make their source fail, and launch nothing for it', async (t) => {
  const s = setup(t, { zips: false });
  const text = path.join(tempDir(), 'no-es-un-zip.zip');
  fs.writeFileSync(text, 'contenido-que-no-es-un-zip');
  listed(s.home, '["Bash"]');
  fs.symlinkSync(tempDir(), path.join(s.user, '.claude', 'projects', 'enlace'));
  assert.deepEqual(await s.sleep({ zips: [text] }), { ending: 'consumed', finished: false });
  assert.deepEqual(s.timeline, ['awake']);
  assert.deepEqual(s.said, [
    'claude: ZIP 1 cannot be unzipped',
    'claude-code-sessions: there is a link, or something else that is not a file or a folder, in ~/.claude/projects',
    `claude-code: ${path.join(s.home, 'connectors.json')} is not a list of tools of the connectors of claude.ai, by their whole name`,
  ]);
  assert.deepEqual(s.slept()[0].sources, all('failed'));
});

test('a sleep halfway, launched again, asks only the sources that are not in sleep.json, with the same externalId, and writes nothing twice', async (t) => {
  const s = setup(t);
  s.answers['extract-connectors'] = new Error('los conectores fallaron');
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: false });
  const { start } = s.state();
  assert.deepEqual(s.said, ['claude-code: los conectores fallaron']);

  // The connectors answer now: only they are asked.
  delete s.answers['extract-connectors'];
  s.timeline.length = 0;
  s.said.length = 0;
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake', 'extract-connectors']);
  assert.deepEqual(s.said, []);
  const extracted = s.extracted();
  assert.deepEqual(
    extracted.map(({ source, content, externalId }) => [source, content, externalId]),
    whole(start),
  );
  assert.deepEqual(s.state(), { start, sources: Object.fromEntries(extracted.map(({ source, id }) => [source, id])), finished: true });
  assert.deepEqual(s.slept()[1], {
    fact: 'slept',
    start,
    fresh: false,
    sources: { chatgpt: 'off', claude: 'done', 'claude-code-sessions': 'done', 'claude-code': 'wrote' },
    chats: {},
    method: idle,
    ending: 'consumed',
  });
});

test('a sleep that finished, launched again, starts a new one that goes through every source again: the answers with another externalId, and no chat twice; and so does one without sleep.json', async (t) => {
  const s = setup(t);
  await s.sleep();
  const first = s.state().start;
  s.timeline.length = 0;
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake', ...ASKED]);
  const second = s.state().start;
  assert.ok(second > first, `${second} > ${first}`);
  const written = () => s.extracted().map(({ source, content, externalId }) => [source, content, externalId]);
  assert.deepEqual(written(), [...whole(first), whole(second)[2]]);
  assert.equal(s.slept()[1].fresh, true);
  assert.deepEqual(s.slept()[1].sources, { chatgpt: 'off', claude: 'already', 'claude-code-sessions': 'already', 'claude-code': 'wrote' });
  assert.deepEqual(s.slept()[1].chats.claude, { wrote: 0, already: 1, waiting: 0, large: 0 });
  // The episode of a chat that was there is the one it had.
  assert.equal(s.state().sources.claude, s.extracted()[0].id);

  // Halfway, and then without sleep.json: a new one, that goes through its sources again.
  s.answers['extract-connectors'] = new Error('los conectores fallaron');
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: false });
  const third = s.state().start;
  fs.rmSync(path.join(s.home, 'sleep.json'));
  delete s.answers['extract-connectors'];
  s.timeline.length = 0;
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake', ...ASKED]);
  const fourth = s.state().start;
  assert.ok(fourth > third);
  assert.deepEqual(written().slice(-1), [whole(fourth)[2]]);
  assert.equal(s.slept()[3].fresh, true);
});

test('the start of a new sleep is always after the one before, even if the clock went back', async (t) => {
  const s = setup(t, { zips: false, sessions: false });
  fs.writeFileSync(path.join(s.home, 'sleep.json'), JSON.stringify({ start: '2099-01-01T00:00:00.000Z', sources: {}, finished: true }));
  await s.sleep();
  assert.equal(s.state().start, '2099-01-01T00:00:00.001Z');
  assert.equal(s.extracted()[0].externalId, 'sleep:2099-01-01T00:00:00.001Z');
});

test('a source that the log already had, from a sleep cut short before it was noted, is already', async (t) => {
  const s = setup(t, { zips: false, sessions: false });
  const start = '2026-12-15T23:00:00.000Z';
  fs.writeFileSync(path.join(s.home, 'sleep.json'), JSON.stringify({ start, sources: {}, finished: false }));
  const before = s.brain.log.append({ source: 'claude-code', kind: 'extraction.connectors', content: 'mapa-anterior', externalId: `sleep:${start}` }, 'extractor').episode;
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.extracted(), [before]);
  assert.deepEqual(s.state().sources, { 'claude-code': before.id });
  assert.equal(s.slept()[0].sources['claude-code'], 'already');
  assert.equal(s.slept()[0].fresh, false);
});

test('a sleep.json that is not the state of a sleep stops the sleep before any source, and says what to do', async (t) => {
  const s = setup(t);
  for (const text of ['no es json', '{"start": 1}', '{"start": "2026-12-15T23:00:00.000Z", "sources": {"claude": "x"}, "finished": false}']) {
    fs.writeFileSync(path.join(s.home, 'sleep.json'), text);
    await assert.rejects(s.sleep(), { message: `${path.join(s.home, 'sleep.json')} is not the state of a sleep: delete it, and the next sleep is a new one` });
  }
  assert.deepEqual(s.timeline, ['awake', 'awake', 'awake']);
  assert.deepEqual(s.extracted(), []);
});

test('while the sleep runs, sleep.lock holds its pid; it goes when the sleep ends, also when it fails', async (t) => {
  const s = setup(t, { zips: false, sessions: false, connectors: false });
  const lock = path.join(s.home, 'sleep.lock');
  let held: string | undefined;
  assert.deepEqual(await s.sleep({ awake: async () => void (held = fs.readFileSync(lock, 'utf8')) }), { ending: 'consumed', finished: true });
  assert.equal(held, `${process.pid}\n`);
  assert.equal(fs.existsSync(lock), false);
  fs.writeFileSync(path.join(s.home, 'sleep.json'), '{}');
  await assert.rejects(s.sleep(), /is not the state of a sleep/);
  assert.equal(fs.existsSync(lock), false);
});

test('caffeinate goes first, and if it does not start the sleep says so, in a line and in agent.jsonl, and goes on', async (t) => {
  const s = setup(t, { zips: false, sessions: false, connectors: false });
  const awake = async () => {
    s.timeline.push('awake');
    throw new Error('spawn /usr/bin/caffeinate ENOENT');
  };
  assert.deepEqual(await s.sleep({ awake }), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake']);
  assert.equal(s.said[0], 'caffeinate: spawn /usr/bin/caffeinate ENOENT: the Mac may go to sleep');
  assert.deepEqual(
    facts(s.home)
      .filter(({ fact }) => fact === 'caffeinate-failed')
      .map(({ at, ...fact }) => fact),
    [{ fact: 'caffeinate-failed' }],
  );
});

// caffeinate is of macOS: on Linux the sleep asks systemd-inhibit, tested below.
test('the real caffeinate goes with -di -w and the pid it is given, and ends when that process ends', { timeout: 20_000, skip: process.platform !== 'darwin' && 'caffeinate is of macOS' }, async (t) => {
  const short = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: 'ignore' });
  t.after(() => short.kill());
  const awake = await caffeinate(short.pid!);
  // If it did not end with the process, it would be left awake: the test takes it away.
  t.after(() => awake.kill());
  assert.deepEqual(awake.spawnargs, ['/usr/bin/caffeinate', '-di', '-w', String(short.pid)]);
  assert.equal(awake.exitCode, null);
  const ended = async (child: ReturnType<typeof spawn>) => {
    for (const until = Date.now() + 10_000; child.exitCode === null && child.signalCode === null; await delay(50)) {
      if (Date.now() > until) assert.fail(`${child.spawnargs[0]} did not end`);
    }
  };
  await ended(short);
  await ended(awake);
  assert.equal(awake.exitCode, 0);
});

test('on Linux the sleep asks systemd-inhibit to hold idle and sleep while a tail waits for the pid it is given', async (t) => {
  const bin = tempDir();
  fakeProgram(bin, 'systemd-inhibit');
  const before = process.env.PATH;
  t.after(() => (process.env.PATH = before));
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  const awake = await caffeinate(4242, 'linux');
  awake.ref();
  await once(awake, 'close');
  assert.deepEqual(
    callsOf(bin).map(({ name, args }) => [name, ...args]),
    [['systemd-inhibit', '--what=idle:sleep', '--who=Second Brain', '--why=the heavy sleep', 'tail', '--pid=4242', '-f', '/dev/null']],
  );
});

// The command, as the user runs it: against a real server on 127.0.0.1, with a fake Claude Code behind the real SDK.

test('node src/sleep.ts says how to use it, and launches nothing, with an argument that starts with -', async () => {
  const claude = fakeClaude(tempDir(), {});
  const home = tempDir();
  const env = { SECOND_BRAIN_CLAUDE_PATH: claude.path, SECOND_BRAIN_AGENT_HOME: home, HOME: home, PATH: '/usr/bin:/bin' };
  for (const args of [['-h'], ['--help'], [exportZip(), '-v']]) {
    assert.deepEqual(await command('sleep.ts', env, ...args), { code: 2, stdout: '', stderr: 'usage: node src/sleep.ts [<zip>…]\n' }, args.join(' '));
  }
  assert.deepEqual(claude.launches(), []);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('without Claude Code, or without one of the two tokens, node src/sleep.ts launches nothing and says why', async () => {
  const claude = fakeClaude(tempDir(), {});
  const home = tempDir();
  const env: Record<string, string> = {
    SECOND_BRAIN_URL: 'http://127.0.0.1:1/mcp',
    SECOND_BRAIN_EXTRACTOR_TOKEN: 'sb_extractor',
    SECOND_BRAIN_AGENT_TOKEN: 'sb_brain',
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    SECOND_BRAIN_AGENT_HOME: home,
    HOME: userWithSessions(),
    PATH: '/usr/bin:/bin',
  };
  listed(home);
  const without = (name: string) => Object.fromEntries(Object.entries(env).filter(([key]) => key !== name));
  for (const name of ['SECOND_BRAIN_CLAUDE_PATH', 'SECOND_BRAIN_EXTRACTOR_TOKEN', 'SECOND_BRAIN_AGENT_TOKEN']) {
    assert.deepEqual(await command('sleep.ts', without(name), exportZip()), { code: 1, stdout: '', stderr: `${name} is not set\n` }, name);
    assert.deepEqual(await command('sleep.ts', { ...env, [name]: '' }, exportZip()), { code: 1, stdout: '', stderr: `${name} is not set\n` }, name);
  }
  assert.deepEqual(claude.launches(), []);
  assert.deepEqual(fs.readdirSync(home), ['connectors.json']);
});

test('node src/sleep.ts runs its sources and its method against the Brain, says each source that failed or was skipped, and ends with how it ended', async (t) => {
  let log: { list(query: unknown): Episode[] } | undefined;
  const me = { id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [] };
  // Always up to date: the structure is not under test here.
  const s = await startServer({ structure: async (): Promise<Structure> => ({ cursor: log!.list({ after: 0, limit: 500 }).at(-1)?.id ?? 0, nodes: [me], relations: [], unplaced: [] }) });
  t.after(s.stop);
  log = s.log;
  const home = tempDir();
  listed(home);
  const claude = fakeClaude(tempDir(), {
    in: {
      'extract-connectors': {
        servers: [{ name: 'claude.ai Notion', status: 'pending', source: 'claudeai' }],
        start: { tools: ['mcp__claude_ai_Notion__notion-search', 'StructuredOutput'], mcp_servers: [{ name: 'claude.ai Notion', status: 'connected', source: 'claudeai' }] },
        result: { structured_output: { answer: 'mapa-de-conectores' } },
      },
      'method-projects': { servers: [], start: { tools: ['StructuredOutput'], mcp_servers: [] }, result: { structured_output: { projects: [{ id: 'uno', name: 'Uno', project: true, chats: [2] }] } } },
    },
  });
  s.log.append({ kind: 'note', content: 'una nota' }, 'tester');
  const env = {
    SECOND_BRAIN_URL: `http://127.0.0.1:${s.port}/mcp`,
    SECOND_BRAIN_EXTRACTOR_TOKEN: s.log.createToken('extractor').token,
    SECOND_BRAIN_AGENT_TOKEN: s.log.createToken('brain').token,
    SECOND_BRAIN_CLAUDE_PATH: claude.path,
    SECOND_BRAIN_AGENT_HOME: home,
    HOME: userWithSessions(),
    // On Linux the sleep asks the systemd-inhibit of the PATH: a fake one, so that no test holds the machine awake.
    PATH: `${path.dirname(fakeProgram(tempDir(), 'systemd-inhibit'))}:/usr/bin:/bin`,
    TMPDIR: tempDir(),
  };
  const left = 'claude: skipped: no ZIP of the export was given\n';
  // It waits for the user, and that is not a failure.
  assert.deepEqual(await command('sleep.ts', env), {
    code: 0,
    stdout: 'slept: waiting-projects\n',
    stderr: `${left}projects: waiting for your review, in the web or in projects.json. Launch the sleep again when they are approved\n`,
  });
  // The user wants none of them.
  const list = JSON.parse(fs.readFileSync(path.join(home, 'projects.json'), 'utf8'));
  assert.deepEqual([list.projects[0].chats, list.none.map((chat: string) => chat.replace(/:\d+$/, ''))], [['sesion'], ['map:claude-code']]);
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ ...list, approved: true, projects: [], none: ['sesion', ...list.none] }));
  assert.deepEqual(await command('sleep.ts', env), { code: 0, stdout: 'slept: consumed\n', stderr: left });
  const { start } = JSON.parse(fs.readFileSync(path.join(home, 'sleep.json'), 'utf8'));
  assert.deepEqual(
    s.log.list({ after: 1 }).map(({ agent, source, content, externalId }) => [agent, source, content, externalId]),
    [
      ['extractor', ...whole(start)[1]],
      ['extractor', 'claude-code', 'mapa-de-conectores', `sleep:${start}`],
    ],
  );
  // The connectors and the projects, and nothing for ChatGPT. No Claude Code for the sessions, nor for the note.
  assert.deepEqual(
    claude.launches().map(({ cwd }) => path.basename(cwd)),
    ['extract-connectors', 'method-projects'],
  );
  const [slept, then] = facts(home).filter(({ fact }) => fact === 'slept');
  assert.deepEqual(slept.sources, { chatgpt: 'off', claude: 'skipped', 'claude-code-sessions': 'wrote', 'claude-code': 'wrote' });
  assert.deepEqual([slept.ending, then.ending], ['waiting-projects', 'consumed']);
  assert.ok(!JSON.stringify(claude.launches()).includes(env.SECOND_BRAIN_AGENT_TOKEN));
  assert.ok(!JSON.stringify(claude.launches()).includes(env.SECOND_BRAIN_EXTRACTOR_TOKEN));
});

test('the sleep asks its sources in the order of priority.json, and with one that is not valid, in the order of today, and says so', async (t) => {
  const s = setup(t);
  const order = ['claude-code', 'claude', 'chatgpt', 'claude-code-sessions'];
  fs.writeFileSync(path.join(s.home, 'priority.json'), JSON.stringify(order));
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake', 'extract-connectors']);
  assert.deepEqual(
    s.extracted().map(({ source }) => source),
    order.filter((source) => source !== 'chatgpt'),
  );
  assert.deepEqual(s.said, []);

  for (const text of ['[]', '["claude","claude"]', '["chatgpt","claude","claude-code-sessions","grok"]', '{}', 'no es JSON']) {
    fs.writeFileSync(path.join(s.home, 'priority.json'), text);
    fs.rmSync(path.join(s.home, 'sleep.json'));
    s.timeline.length = 0;
    s.said.length = 0;
    await s.sleep();
    assert.deepEqual(s.timeline, ['awake', ...ASKED], text);
    assert.deepEqual(s.said, [`priority: ${path.join(s.home, 'priority.json')} is not a list of sources: the order of today`], text);
  }
});

test('a source that is not in priority.json is not asked, and slept says it is off', async (t) => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.home, 'priority.json'), '["claude"]');
  assert.deepEqual(await s.sleep(), { ending: 'consumed', finished: true });
  assert.deepEqual(s.timeline, ['awake']);
  assert.deepEqual(
    s.extracted().map(({ source }) => source),
    ['claude'],
  );
  assert.deepEqual(s.said, []);
  assert.deepEqual(s.slept()[0].sources, { claude: 'wrote', chatgpt: 'off', 'claude-code-sessions': 'off', 'claude-code': 'off' });
});
