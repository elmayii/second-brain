import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { openLog } from '../src/log.ts';
import type { Log, NewEpisode } from '../src/log.ts';
import type { BrainPort } from '../src/pass.ts';
import type { SearchHit, Structure } from '../src/projector.ts';
import { createServer } from '../src/server.ts';

// Every test works inside its own directory: no test may reach the user's real data.
export function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sb-'));
}

// The occurredAt rule of the contract: a date, a time with seconds and a zone written Z or ±hh:mm.
// Each accepted value comes with the instant the episode gives back, in UTC.
export const occurredAtAccepted = [
  ['2026-12-06T09:30:00Z', '2026-12-06T09:30:00.000Z'],
  ['2026-12-06T09:30:00+01:00', '2026-12-06T08:30:00.000Z'],
  ['2026-12-06T09:30:00-05:30', '2026-12-06T15:00:00.000Z'],
  ['2026-12-06T09:30:00.123Z', '2026-12-06T09:30:00.123Z'],
] as const;
export const occurredAtRejected = [
  '2026-12-06T09:30Z', // no seconds
  '2026-12-06T09:30+01:00',
  '2026-12-06T09:30:00', // no zone
  '2026-12-06T09:30:00+0100', // a zone without the colon
  '2026-12-06T09:30:00+01', // a zone without the minutes
];

// A real server on a free port of 127.0.0.1, with a token for the agent 'tester'. Without a structure reader, as
// without neo4j.
export async function startServer(
  opts?: Parameters<typeof createServer>[1],
): Promise<{ port: number; log: Log; dir: string; token: string; stop(): Promise<void> }> {
  const dir = tempDir();
  const log = openLog(dir);
  const { token } = log.createToken('tester');
  const server = createServer(log, opts).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    port,
    log,
    dir,
    token,
    async stop() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
      log.close();
    },
  };
}

// node:http and not fetch: the test has to control the Host header.
export function request(
  port: number,
  opts: { method?: string; path: string; token?: string; headers?: Record<string, string>; body?: string | Buffer },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: {
          ...(opts.token === undefined ? {} : { authorization: `Bearer ${opts.token}` }),
          // Framed by hand: node:http sends no length for a DELETE with a body, and the server would read garbage.
          ...(opts.body === undefined ? {} : { 'content-length': Buffer.byteLength(opts.body) }),
          ...opts.headers,
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

// The Brain of these tests is our port, with no Neo4j behind it: a real log in a temporary directory, and a structure
// made of the nodes that brain declared in it, the root first. `behind` keeps its cursor that many episodes back.
export function fakeBrain(t: TestContext) {
  const log = openLog(tempDir());
  t.after(() => log.close());
  const brain = {
    log,
    behind: 0,
    structureFails: false,
    writesBeforeFailing: Infinity,
    async readEpisodes(query: Parameters<BrainPort['readEpisodes']>[0]) {
      return log.list(query);
    },
    /** What the projector would make of the log, without its reasons but one: a node declared again, or never. */
    async readStructure(node?: string): Promise<Structure> {
      if (brain.structureFails) throw new Error('structure unavailable');
      const all = log.list({ after: 0, limit: 500 });
      const cursor = (all.at(-1)?.id ?? 0) - brain.behind;
      const nodes = new Map<string, Record<string, any>>([['me', { id: 'me', type: 'user', name: 'Tú', parent: null, episodes: [] }]]);
      const relations: Record<string, unknown>[] = [];
      const unplaced: Record<string, unknown>[] = [];
      for (const { id, agent, kind, content, metadata } of all) {
        if (id > cursor || agent !== 'brain' || !kind.startsWith('structure.')) continue;
        const { node, episodes = [], ...more } = metadata as Record<string, any>;
        const there = nodes.get(node);
        if (kind === 'structure.relation') relations.push({ ...more, status: 'proposed' });
        else if (kind === 'structure.node' ? there || !nodes.has(more.parent) : !there) unplaced.push({ episode: id, kind, code: there ? 'already-declared' : 'unknown-node' });
        else if (kind === 'structure.node') nodes.set(node, { id: node, name: content, episodes, ...more });
        else if (kind === 'structure.revise') nodes.set(node, { ...there, ...more, name: content, episodes: [...new Set([...there!.episodes, ...episodes])] });
        else if (kind === 'structure.move') there!.parent = more.parent;
        else if (kind === 'structure.invalidate') there!.invalidated = { at: 'un-dia', ...more };
      }
      return { cursor, nodes: [...nodes.values()].map(({ body, ...rest }) => (node === undefined || body === undefined ? rest : { ...rest, body })) as Structure['nodes'], relations, unplaced };
    },
    /** The nodes that hold whose name, text or body has every word of q, in the order of the structure. */
    async search(q: string, limit = 10) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const { nodes } = await brain.readStructure('me');
      const found = nodes.filter((node) => !node.invalidated && words.every((word) => [node.name, node.text, node.body].join(' ').toLowerCase().includes(word)));
      return { nodes: found.slice(0, limit).map(({ id, type, name }) => ({ id, type, name, path: [], score: 1 })) as SearchHit[] };
    },
    async writeEvent(event: NewEpisode) {
      if (brain.writesBeforeFailing-- <= 0) throw new Error('the Brain does not answer');
      return log.append(event, 'brain');
    },
  };
  return brain;
}

// An episode in the raw, from another agent.
export const raw = (brain: ReturnType<typeof fakeBrain>, content = 'contenido-en-bruto') => brain.log.append({ kind: 'note', content }, 'tester').episode;
export const leaf = (node: string, parent: string, episodes: number[], content = `Nodo ${node}`) => ({ content, metadata: { node, type: 'leaf', parent, episodes } });

// What brain wrote in the log, and the fields of each that the pass decides.
export const written = (brain: ReturnType<typeof fakeBrain>, after = 0) =>
  brain.log
    .list({ after, limit: 500 })
    .filter((episode) => episode.agent === 'brain')
    .map(({ agent, source, kind, content, metadata, externalId }) => ({ agent, source, kind, content, metadata, externalId }));
export const facts = (home: string) =>
  fs
    .readFileSync(path.join(home, 'agent.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

/** A ZIP with these files, and these links, made with the zip of the system. */
export function zipOf(files: Record<string, string>, links: Record<string, string> = {}): string {
  const from = tempDir();
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(from, name)), { recursive: true });
    fs.writeFileSync(path.join(from, name), text);
  }
  for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(from, name));
  const zip = path.join(tempDir(), 'export.zip');
  // -y keeps a link as a link.
  assert.equal(spawnSync('/usr/bin/zip', ['-q', '-r', '-y', zip, '.'], { cwd: from }).status, 0);
  return zip;
}

// The chats of the user with Claude and with Claude Code are made up here, with the shape that the real ones had on
// 2026-12-16. The messages go one by one, the user first, with a minute between them.
const minute = (n: number) => `2026-03-04T10:${String(n).padStart(2, '0')}`;
/** A chat of the export of Claude. The id of each message is the one of the chat and its place, from 1. */
export const exported = (uuid: string, name: string, ...said: string[]) => ({
  uuid,
  name,
  summary: '',
  created_at: `${minute(0)}:00.123456Z`,
  updated_at: `${minute(said.length)}:30.123456Z`,
  account: { uuid: 'cuenta-inventada' },
  chat_messages: said.map((text, i) => ({
    uuid: `${uuid}-${i + 1}`,
    text: 'el-campo-text-no-vale',
    content: [{ type: 'text', text, citations: [] }] as Record<string, unknown>[],
    sender: i % 2 ? 'assistant' : 'human',
    created_at: `${minute(i + 1)}:30.123456Z`,
    attachments: [] as Record<string, unknown>[],
    files: [],
    parent_message_uuid: i ? `${uuid}-${i}` : 'ninguno',
  })),
});
/** The line of a message of a session of Claude Code. */
export const sessionLine = (session: string, n: number, text: unknown, more: object = {}) => ({
  type: n % 2 ? 'user' : 'assistant',
  uuid: `${session}-${n}`,
  timestamp: `${minute(n)}:30.123Z`,
  sessionId: session,
  message: { role: n % 2 ? 'user' : 'assistant', content: n % 2 ? text : [{ type: 'text', text }] },
  ...more,
});
/** Leaves a session in `home`/.claude/projects, one line for each object, and gives back its file. */
export function leaveSession(home: string, session: string, lines: (object | string)[], project = '-Users-ana-proyecto'): string {
  const file = path.join(home, '.claude', 'projects', project, `${session}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((line) => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`).join(''));
  return file;
}

/** A chat of the user in the log, as src/transcripts.ts leaves it: the user first, and a minute between its messages. */
export function chatIn(brain: ReturnType<typeof fakeBrain>, chat: string, title: string, ...said: string[]): number {
  const content = said.map((text, i) => `## ${i % 2 ? 'la IA' : 'tú'}, ${minute(i + 1).replace('T', ' ')}\n\n${text}`).join('\n\n');
  const event = { source: 'claude', kind: 'chat', content, occurredAt: `${minute(said.length)}:30Z`, metadata: { title, chat, messages: said.length }, externalId: `chat:${chat}:${said.length}` };
  return brain.log.append(event, 'extractor').episode.id;
}

// A command of src/, as the user runs it, with an environment made here.
export const command = (file: string, env: Record<string, string>, ...args: string[]) =>
  promisify(execFile)(process.execPath, [path.join(import.meta.dirname, '..', 'src', file), ...args], { env, timeout: 30_000, killSignal: 'SIGKILL' }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    ({ code, stdout, stderr }) => ({ code, stdout, stderr }),
  );

/** A pid that is not running any more: of a process that ended. */
export const gone = () => spawnSync('/usr/bin/true').pid!;

/**
 * A program of the PATH that stands in for the real one: it writes down its name, its arguments and its folder in
 * calls.jsonl, next to it, and then runs `then`, JavaScript that has `args` and `here`, its own folder.
 */
export function fakeProgram(dir: string, name: string, then = ''): string {
  const file = path.join(dir, name);
  const program = `const fs = require('node:fs'), path = require('node:path'), here = __dirname, args = process.argv.slice(2);
fs.appendFileSync(path.join(here, 'calls.jsonl'), JSON.stringify({ name: ${JSON.stringify(name)}, args, cwd: process.cwd() }) + '\\n');
${then}`;
  fs.writeFileSync(file, `#!${process.execPath}\n${program}\n`, { mode: 0o755 });
  return file;
}

/** What the fake programs of `dir` were asked, in order. */
export const callsOf = (dir: string): { name: string; args: string[]; cwd: string }[] => {
  const file = path.join(dir, 'calls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};
