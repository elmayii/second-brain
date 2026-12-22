import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Missing } from '../src/extraction.ts';
import { openLog } from '../src/log.ts';
import { claudeChats, reviewOf, sessionChats, suspects, writeChats } from '../src/transcripts.ts';
import type { Chat, Review } from '../src/transcripts.ts';
import { command, exported, facts, leaveSession, sessionLine, startServer, tempDir, zipOf } from './helpers.ts';

// The chats of the user, from their files to the log. Every ZIP and every HOME is made up here: no test reads a real
// export or the real ~/.claude.

const exportOf = (...chats: object[]) => zipOf({ 'conversations.json': JSON.stringify(chats), 'users.json': '[]' });
const KEY = 'sk-ant-api03-Inventada0123456789abcdefghij';
const LINKED = 'there is a link, or something else that is not a file or a folder, in ~/.claude/projects';

/** A log, and what it takes when the chats are written in it. */
function logOf(t: TestContext) {
  const log = openLog(tempDir());
  t.after(() => log.close());
  const noted: Record<string, unknown>[] = [];
  return {
    noted,
    list: () => log.list({ after: 0, limit: 500 }),
    write: (chats: Chat[], reviewed: Review = {}) =>
      writeChats('claude', chats, reviewed, async (event) => log.append(event, 'extractor'), (fact) => noted.push(fact)),
  };
}

test('a chat of the export is an episode: what was said, with who and when, and nothing of what the program does', () => {
  const chat = exported('chat-1', 'El plan', 'Primera pregunta', 'Primera respuesta', 'Con adjunto', 'Segunda respuesta');
  const [first, second, third] = chat.chat_messages;
  first.content.push({ type: 'text', text: '  y sigue  ' }, { type: 'image', file_name: 'no-entra.png' }, { type: 'injected_prompt_block', text: 'no-entra' });
  second.content.unshift({ type: 'thinking', thinking: 'no-entra', text: 'no-entra' }, { type: 'tool_use', name: 'no-entra', input: {} });
  second.content.push({ type: 'tool_result', content: [{ type: 'text', text: 'no-entra' }] }, { type: 'text', text: null });
  third.attachments.push({ file_name: 'notas.md', file_size: 9, extracted_content: 'Lo del adjunto' }, { file_name: 'no-entra.pdf', extracted_content: '' });
  const [{ event, ...rest }] = claudeChats([exportOf(chat)]);
  assert.deepEqual(event, {
    source: 'claude',
    kind: 'chat',
    content: `## tú, 2026-03-04 10:01

Primera pregunta

y sigue

## la IA, 2026-03-04 10:02

Primera respuesta

## tú, 2026-03-04 10:03

Con adjunto

[adjunto: notas.md]

Lo del adjunto

## la IA, 2026-03-04 10:04

Segunda respuesta`,
    occurredAt: '2026-03-04T10:04:30.123Z',
    metadata: { title: 'El plan', chat: 'chat-1', messages: 4, url: 'https://claude.ai/chat/chat-1' },
    externalId: 'chat:chat-1:chat-1-4',
  });
  assert.deepEqual(rest, { source: 'claude', id: 'chat-1', last: 'chat-1-4', title: 'El plan', at: '2026-03-04T10:04:30.123Z', keys: 0, mentions: 0 });
});

test('a message of the user sent twice goes once, a chat where nobody said anything does not go, and one without a name says so', () => {
  const again = exported('chat-1', '', 'Hola', 'Hola', 'Hola', 'Otra respuesta', 'Adiós', 'x', 'Hola');
  const empty = exported('chat-2', 'Vacío', '   ', '');
  const [chat, ...others] = claudeChats([exportOf(again, empty, exported('chat-3', 'Sin mensajes'))]);
  assert.deepEqual(others, []);
  // What the AI says may be the same, and so may what the user says later.
  assert.deepEqual(chat.event.content.match(/^(?!##).+$/gm), ['Hola', 'Hola', 'Otra respuesta', 'Adiós', 'x', 'Hola']);
  assert.deepEqual([chat.title, chat.event.metadata!.messages], ['Sin título', 6]);
});

test('from several ZIPs, each chat once, as it was updated last, and the oldest first', () => {
  const old = exported('chat-1', 'Uno', 'a');
  const grown = exported('chat-1', 'Uno, con otro nombre', 'a', 'b', 'c');
  const parts = [zipOf({ 'conversations.json': JSON.stringify([grown]) }), zipOf({ 'parte/conversations-001.json': JSON.stringify([old, exported('chat-2', 'Dos', 'a', 'b')]) })];
  for (const zips of [parts, parts.toReversed()]) {
    assert.deepEqual(
      claudeChats(zips).map(({ id, title, last }) => [id, title, last]),
      [
        ['chat-2', 'Dos', 'chat-2-2'],
        ['chat-1', 'Uno, con otro nombre', 'chat-1-3'],
      ],
    );
  }
});

test('an export that is not there, is not a ZIP or has another shape is an error that says nothing of it, and no copy is left', async (t) => {
  const good = exportOf(exported('chat-1', 'Uno', 'a'));
  const text = path.join(tempDir(), 'no-es.zip');
  fs.writeFileSync(text, 'contenido-que-no-es-un-zip');
  const shape = 'a conversations.json of the export does not have the shape that is known';
  const outward = zipOf({ 'conversations.json': '[]' }, { enlace: '/etc' });
  const cases: [zips: string[], message: string][] = [
    [[], 'no ZIP of the export was given'],
    [[good, path.join(tempDir(), 'missing.zip')], 'ZIP 2 does not exist'],
    [[good, text], 'ZIP 2 cannot be unzipped'],
    // One link that stays in the copy is not followed.
    [[zipOf({ 'otro.json': '[]' }, { 'conversations.json': 'otro.json' })], 'there is no conversations.json in the export'],
    [[zipOf({ 'conversations.json': '[{"contenido-secreto"' })], shape],
    [[zipOf({ 'conversations.json': '[{"uuid": "contenido-secreto"}]' })], shape],
  ];
  const before = process.env.TMPDIR;
  const tmp = tempDir();
  t.after(() => (before === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = before)));
  process.env.TMPDIR = tmp;
  for (const [zips, message] of cases) {
    assert.throws(() => claudeChats(zips), (error: Error) => error.message === message && error instanceof Missing === (zips.length === 0), message);
    assert.deepEqual(fs.readdirSync(tmp), [], message);
  }
  // The unzip of macOS does not make a link that goes out of the copy. The one of Linux makes it, and it is not followed.
  if (process.platform === 'darwin') assert.throws(() => claudeChats([outward]), { message: 'ZIP 1 cannot be unzipped' });
  else assert.deepEqual(claudeChats([outward]), []);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.equal(claudeChats([good]).length, 1);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('a session of Claude Code is an episode: what was said, without the tools, the subagents and what the program writes', () => {
  const home = tempDir();
  const line = (n: number, text: unknown, more?: object) => sessionLine('sesion', n, text, more);
  const file = leaveSession(home, 'sesion', [
    { type: 'summary', summary: 'no-entra' },
    { type: 'ai-title', aiTitle: 'El título de la IA', sessionId: 'sesion' },
    line(1, 'Primera pregunta<system-reminder>\nno-entra\n</system-reminder>'),
    line(2, 'Primera respuesta'),
    ...['<task-notification>\nno-entra</task-notification>', '<command-name>/no-entra</command-name>', '<local-command-stdout>no-entra', '<bash-input>no-entra</bash-input>', '<system-reminder>no-entra</system-reminder>'].map((text) => line(3, text)),
    ...['isMeta', 'isSidechain', 'isCompactSummary'].map((mark) => line(3, 'no-entra', { [mark]: true })),
    line(3, [{ type: 'tool_result', content: 'no-entra' }]),
    line(5, [{ type: 'text', text: 'Segunda pregunta, con <b>' }, { type: 'image', source: {} }]),
    line(6, '', { message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'no-entra' }, { type: 'tool_use', name: 'no-entra' }] } }),
    line(8, 'no-entra', { uuid: undefined }),
    line(8, 'no-entra', { timestamp: 'ayer' }),
    'null',
    '{"type":"user","message":{"content":"no-entra, a medio escr',
  ]);
  leaveSession(home, 'agent-1', [line(1, 'no-entra')], '-Users-ana-proyecto/sesion/subagents');
  leaveSession(home, 'sin-texto', [{ type: 'summary' }]);
  const before = fs.readFileSync(file, 'utf8');
  const [{ event, ...rest }, ...others] = sessionChats(home);
  assert.deepEqual(others, []);
  assert.deepEqual(event, {
    source: 'claude-code-sessions',
    kind: 'chat',
    content: '## tú, 2026-03-04 10:01\n\nPrimera pregunta\n\n## la IA, 2026-03-04 10:02\n\nPrimera respuesta\n\n## tú, 2026-03-04 10:05\n\nSegunda pregunta, con <b>',
    occurredAt: '2026-03-04T10:05:30.123Z',
    metadata: { title: 'El título de la IA', chat: 'sesion', messages: 3, project: '-Users-ana-proyecto' },
    externalId: 'chat:sesion:sesion-5',
  });
  assert.equal(rest.last, 'sesion-5');
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  // The title of the user goes before the one of the AI, the last of each.
  leaveSession(home, 'sesion', [line(1, 'a'), { type: 'custom-title', customTitle: 'Uno' }, { type: 'custom-title', customTitle: 'El mío' }, { type: 'ai-title', aiTitle: 'De la IA' }]);
  assert.equal(sessionChats(home)[0].title, 'El mío');
});

test('without sessions there is nothing to read, and with a link inside projects/ nothing is read', () => {
  const home = tempDir();
  const missing = (message: string) => (error: Error) => error instanceof Missing && error.message === message;
  assert.throws(() => sessionChats(home), missing('there is no folder ~/.claude/projects'));
  fs.mkdirSync(path.join(home, '.claude', 'projects', '-Users-ana-proyecto'), { recursive: true });
  assert.throws(() => sessionChats(home), missing('there is no session in ~/.claude/projects'));
  leaveSession(home, 'sesion', [sessionLine('sesion', 1, 'a')]);
  assert.equal(sessionChats(home).length, 1);
  // One to a folder, and one that goes round, deep in a project.
  for (const [link, target] of [['enlace', tempDir()], ['-Users-ana-proyecto/enlace', '..']]) {
    const at = path.join(home, '.claude', 'projects', link);
    fs.symlinkSync(target, at);
    assert.throws(() => sessionChats(home), (error: Error) => !(error instanceof Missing) && error.message === LINKED);
    fs.unlinkSync(at);
  }
});

test('a key inside a message, an attachment or the title goes as [removed], and what comes after it stays', () => {
  const chat = exported('chat-1', `La clave ${KEY}`, `Usa ${KEY} aquí`, '-----BEGIN PRIVATE KEY-----\nInventada, sin su final', 'Sigue');
  chat.chat_messages[2].attachments.push({ file_name: '.env', extracted_content: 'API_KEY=inventada-1' });
  const [{ title, event, keys }] = claudeChats([exportOf(chat)]);
  assert.equal(title, 'La clave [removed]');
  assert.deepEqual(event.content.match(/^(?!##).+$/gm), ['Usa [removed] aquí', '[removed]', 'Sigue', '[adjunto: .env]', 'API_KEY=[removed]']);
  assert.equal(keys, 4);
  assert.ok(!JSON.stringify(event).includes('nventada'));
});

test('the same chat is one episode, however many times it is written, and one that grew is another, whole', async (t) => {
  const log = logOf(t);
  const read = (...said: string[]) => claudeChats([exportOf(exported('chat-1', 'Uno', ...said), exported('chat-2', 'Dos', 'a', 'b', 'c', 'd'))]);
  assert.deepEqual(await log.write(read('a', 'b')), { counts: { wrote: 2, already: 0, waiting: 0, large: 0 }, episode: 2 });
  assert.deepEqual(await log.write(read('a', 'b')), { counts: { wrote: 0, already: 2, waiting: 0, large: 0 }, episode: 2 });
  assert.deepEqual((await log.write(read('a', 'b', 'c'))).counts, { wrote: 1, already: 1, waiting: 0, large: 0 });
  assert.deepEqual(
    log.list().map(({ externalId, metadata }) => [externalId, metadata!.messages]),
    [
      ['chat:chat-1:chat-1-2', 2],
      ['chat:chat-2:chat-2-4', 4],
      ['chat:chat-1:chat-1-3', 3],
    ],
  );
  assert.deepEqual(log.noted[0], { fact: 'chats', wrote: 2, already: 0, waiting: 0, large: 0, keys: 0, source: 'claude' });
});

test('a suspect does not go until it is reviewed, one marked out never goes, and one that grew waits again', async (t) => {
  const log = logOf(t);
  const home = tempDir();
  const user = tempDir();
  const keyed = (...more: string[]) => exported('con-clave', 'Con clave', `Usa ${KEY}`, ...more);
  const named = (times: number) => exported('con-palabras', 'Con palabras', 'contraseña Password CREDENCIAL Bitwarden 2FA'.split(' ').slice(0, times).join(' y '));
  const read = (...chats: object[]) => claudeChats([exportOf(exported('normal', 'Normal', 'La API'), ...chats)]);
  const counts = async (reviewed: Review, ...chats: object[]) => Object.values((await log.write(read(...chats), reviewed)).counts).slice(0, 3);

  // [written now, there already, waiting]
  assert.deepEqual(await counts({}, keyed(), named(5)), [1, 0, 2]);
  assert.deepEqual(await counts({ 'con-clave': 'out', 'con-palabras': 'out' }, keyed(), named(5)), [0, 1, 0]);
  // Named four times, it is no suspect. But out is out.
  assert.deepEqual(await counts({ 'con-palabras': 'out' }, named(4)), [0, 1, 0]);
  assert.deepEqual(await counts({ 'con-clave': 'con-clave-1' }, keyed()), [1, 1, 0]);
  // It grew after the review: what came later was not reviewed.
  assert.deepEqual(await counts({ 'con-clave': 'con-clave-1' }, keyed('b')), [0, 1, 1]);
  assert.deepEqual(await counts({ 'con-clave': 'out' }, keyed('b')), [0, 1, 0]);
  assert.deepEqual(await counts({ 'con-clave': 'con-clave-2' }, keyed('b')), [1, 1, 0]);
  assert.deepEqual(log.list().map(({ externalId }) => externalId), ['chat:normal:normal-1', 'chat:con-clave:con-clave-1', 'chat:con-clave:con-clave-2']);

  // The list for the user: only the suspects, with why, in numbers, and never what they say.
  fs.writeFileSync(path.join(home, 'chats.json'), '{"con-palabras":"out"}');
  leaveSession(user, 'sesion', [sessionLine('sesion', 1, `Mira ${KEY}`)]);
  const listed = suspects(home, user, [exportOf(exported('normal', 'Normal', 'La API'), keyed(), named(5))]);
  const at = '2026-03-04T10:01:30.123Z';
  assert.deepEqual(listed, {
    chats: [
      { source: 'claude', id: 'con-clave', last: 'con-clave-1', title: 'Con clave', at, keys: 1, mentions: 0, verdict: 'waiting' },
      { source: 'claude', id: 'con-palabras', last: 'con-palabras-1', title: 'Con palabras', at, keys: 0, mentions: 5, verdict: 'out' },
      { source: 'claude-code-sessions', id: 'sesion', last: 'sesion-1', title: 'Sin título', at, keys: 1, mentions: 0, verdict: 'waiting' },
    ],
    reasons: [],
  });
  assert.deepEqual(suspects(home, user, []).reasons, [{ source: 'claude', reason: 'no ZIP of the export was given' }]);

  // A review that cannot be read is not a yes.
  for (const text of ['no es json', '[]', '{"con-clave": true}']) {
    fs.writeFileSync(path.join(home, 'chats.json'), text);
    assert.throws(() => reviewOf(home), { message: 'chats.json is not the review of the chats: delete it, and review them again' }, text);
  }
});

test('a chat over the limit of the log does not go and does not stop the others, and a write that fails leaves the ones before it', async (t) => {
  const log = logOf(t);
  const chats = claudeChats([exportOf(exported('grande', 'Grande', 'ñ'.repeat(524_288)), exported('chat-2', 'Dos', 'a', 'b'), exported('chat-3', 'Tres', 'a', 'b', 'c'))]);
  let writes = 0;
  const noted: object[] = [];
  const failing = writeChats('claude', chats, {}, async () => {
    if (++writes === 2) throw new Error('the Brain does not answer');
    return { episode: { id: 1 } as never, created: true };
  }, (fact) => noted.push(fact));
  await assert.rejects(failing, { message: 'the Brain does not answer' });
  assert.deepEqual(noted, [{ fact: 'failed', code: 'write', wrote: 1, already: 0, waiting: 0, large: 1, source: 'claude' }]);
  assert.deepEqual((await log.write(chats)).counts, { wrote: 2, already: 0, waiting: 0, large: 1 });
});

test('claude-export and sessions write the chats with the token of extractor and launch no Claude Code, and review lists the suspects', async (t) => {
  const s = await startServer();
  t.after(s.stop);
  const home = tempDir();
  const tmp = tempDir();
  const env = {
    SECOND_BRAIN_URL: `http://127.0.0.1:${s.port}/mcp`,
    SECOND_BRAIN_EXTRACTOR_TOKEN: s.log.createToken('extractor').token,
    SECOND_BRAIN_AGENT_HOME: path.join(home, 'agente'),
    HOME: home,
    PATH: '/usr/bin:/bin',
    TMPDIR: tmp,
  };
  const zip = exportOf(exported('chat-1', 'Título-inventado', 'contenido-inventado'), exported('chat-2', 'Título-sospechoso', `contenido-sospechoso ${KEY}`));
  const run = (...args: string[]) => command('extract.ts', env, ...args);
  const said = (source: string, wrote: number, already: number, waiting: number) => ({
    code: 0,
    stdout: `${source}: ${wrote} chats written, ${already} already there, ${waiting} waiting for your review, 0 over the limit of the log\n`,
    stderr: '',
  });
  assert.deepEqual(await run('sessions'), { code: 1, stdout: '', stderr: 'claude-code-sessions: there is no folder ~/.claude/projects\n' });
  assert.deepEqual(await run('claude-export'), { code: 1, stdout: '', stderr: 'claude: no ZIP of the export was given\n' });
  leaveSession(home, 'sesion', [sessionLine('sesion', 1, 'contenido-de-sesion')]);
  assert.deepEqual(await run('claude-export', zip), said('claude', 1, 0, 1));
  assert.deepEqual(await run('claude-export', zip), said('claude', 0, 1, 1));
  assert.deepEqual(await run('sessions'), said('claude-code-sessions', 1, 0, 0));

  const review = await run('review', zip);
  assert.deepEqual([review.code, review.stderr], [0, '']);
  const suspect = JSON.parse(review.stdout);
  assert.deepEqual([suspect.id, suspect.title, suspect.verdict], ['chat-2', 'Título-sospechoso', 'waiting']);
  fs.writeFileSync(path.join(env.SECOND_BRAIN_AGENT_HOME, 'chats.json'), JSON.stringify({ [suspect.id]: suspect.last }));
  assert.deepEqual(await run('claude-export', zip), said('claude', 1, 1, 0));

  assert.deepEqual(
    s.log.list({ after: 0 }).map(({ agent, source, kind, externalId }) => [agent, source, kind, externalId]),
    [
      ['extractor', 'claude', 'chat', 'chat:chat-1:chat-1-1'],
      ['extractor', 'claude-code-sessions', 'chat', 'chat:sesion:sesion-1'],
      ['extractor', 'claude', 'chat', 'chat:chat-2:chat-2-1'],
    ],
  );
  // Counts, and nothing of the chats, not even their titles.
  const lines = fs.readFileSync(path.join(env.SECOND_BRAIN_AGENT_HOME, 'agent.jsonl'), 'utf8');
  for (const part of ['nventado', 'sospechoso', 'contenido', home]) assert.ok(!lines.includes(part), part);
  assert.equal(facts(env.SECOND_BRAIN_AGENT_HOME).length, 4);
  assert.deepEqual(fs.readdirSync(tmp), []);
});
