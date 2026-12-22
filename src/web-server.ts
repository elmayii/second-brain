import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { brainClient } from './brain-client.ts';
import { claudeEngine, claudeStart } from './claude.ts';
import { CHATS, chromeSession, claudeTask, CONNECTORS, HOUR, reads } from './extraction.ts';
import { agentNameSchema } from './log.ts';
import { orderSchema, priority } from './heavy-sleep.ts';
import { idOf, projectSchema, readProjects, saveProjects } from './method.ts';
import { record } from './pass.ts';
import { reviewOf, sessionFiles, suspects } from './transcripts.ts';
import { readWorkerConfig, spentToday, workerConfigSchema } from './worker.ts';

// The local web of the user: the onboarding in five steps, the heavy sleep launched from the page, and the Atlas. It
// serves the files of web/ and a small API, on 127.0.0.1 only. The page can launch Claude Code on the plan of the user,
// so no other web in the browser may use it: the Host and the Origin are checked as the Brain checks them, everything
// asks for a cookie that only the link of the command leaves, and a POST is never a simple request. No token, no path of
// the user and nothing of what the sources say goes to the page or to a log; requests and bodies are never written down.

/** The steps of the onboarding, in their order (the decision of the user, 2026-12-11). */
export const STEPS = ['engine', 'browser', 'sources', 'priority', 'extraction'] as const;

// The two tokens of the sleep, by agent, and the variable that, when it is set, comes before the file.
const AGENTS = { extractor: 'SECOND_BRAIN_EXTRACTOR_TOKEN', brain: 'SECOND_BRAIN_AGENT_TOKEN' } as const;
type Agent = keyof typeof AGENTS;

const MAX_JSON = 1024 * 1024; // the list of the projects names every chat of the user
const MAX_ZIP = 4 * 1024 ** 3;
const TIDY = 2_000; // how often the ZIPs are looked at while a sleep runs
const COOKIE = 'sb_web';
const PAGE = path.join(import.meta.dirname, '..', 'web');

// What is served, and only that: nothing of the disk is reached by its path.
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/atlas': ['atlas.html', 'text/html; charset=utf-8'],
  '/atlas.js': ['atlas.js', 'text/javascript; charset=utf-8'],
  '/atlas-tree.js': ['atlas-tree.js', 'text/javascript; charset=utf-8'],
  '/atlas-markdown.js': ['atlas-markdown.js', 'text/javascript; charset=utf-8'],
  '/atlas.css': ['atlas.css', 'text/css; charset=utf-8'],
};

const HEADERS = {
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

/** What the web needs. `sleep` launches the heavy sleep with its ZIPs and its environment; `say` gets the lines of the server. */
export type Web = {
  /** Of the engine, of the tokens and of the Brain: SECOND_BRAIN_CLAUDE_PATH, the two token variables, SECOND_BRAIN_URL. */
  env: NodeJS.ProcessEnv;
  /** SECOND_BRAIN_AGENT_HOME. */
  home: string;
  /** The HOME whose sessions of Claude Code are looked at. */
  user: string;
  /** The key of this start, in the link of the command. */
  key: string;
  /** The docker that creates the tokens. */
  docker: string;
  /** The folder of this repo, where compose.yaml is. */
  repo: string;
  sleep(zips: string[], env: NodeJS.ProcessEnv): ChildProcess;
  /** Launches the worker of the Mac, `node src/worker.ts`, with that environment. */
  worker(env: NodeJS.ProcessEnv): ChildProcess;
  /** Asks ChatGPT for what is new since its last map, `node src/extract.ts chats --new`, with that environment. */
  chatgpt(env: NodeJS.ProcessEnv): ChildProcess;
  /** Asks ChatGPT to make or change its scheduled task, `node src/extract.ts chatgpt-task <at>`: what it did, on stdout. */
  chatgptTask(env: NodeJS.ProcessEnv, at: string): ChildProcess;
  say(line: string): void;
};

class Refusal extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

// Constant time, whatever the lengths.
const digest = (text: string) => crypto.createHash('sha256').update(text).digest();
const same = (given: string | null | undefined, key: string) => typeof given === 'string' && crypto.timingSafeEqual(digest(given), digest(key));

// Read to the end, and kept only up to the cap: an answer sent while the client still sends would cut it off.
async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_JSON) chunks.push(chunk);
  }
  if (size > MAX_JSON) throw new Refusal(413, 'payload too large');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new Refusal(400, 'invalid JSON');
  }
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Refusal(400, 'invalid request');
  return parsed.data;
}

// Written aside and renamed, as every state of the agent.
function save(file: string, value: unknown): void {
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

function readJsonFile(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Where docker compose reaches the Brain of the user: the docker, the folder of compose.yaml, and the environment. */
export type Compose = { docker: string; repo: string; env: NodeJS.ProcessEnv };

/** A new token of `agent`, made in the Brain by docker, or the code docker ended with. docker says nothing to anyone. */
export async function newToken({ docker, repo, env }: Compose, agent: string): Promise<{ token?: string; code: number | null }> {
  let code: number | null = null;
  try {
    const child = spawn(docker, ['compose', 'exec', '-T', 'brain', 'node', 'src/cli.ts', 'token', 'create', agent], { cwd: repo, env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (text) => (out += text));
    [code] = await once(child, 'close');
    const token = out.trim();
    return code === 0 && /^\S+$/.test(token) ? { token, code } : { code };
  } catch {
    return { code }; // no docker
  }
}

/**
 * The token of `agent`, made in the Brain of the user by docker, to its file in `home`, with 600. The file is made first,
 * and only if it is not there: a second token is never made. If docker fails, only its code is said.
 */
export async function createTokenFile(compose: Compose, home: string, agent: string): Promise<{ made: 'created' | 'exists' | 'failed'; code?: number | null }> {
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, `${agent}.token`);
  let fd: number;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { made: 'exists' };
    throw error;
  }
  let code: number | null = null;
  try {
    let token: string | undefined;
    ({ token, code } = await newToken(compose, agent));
    if (token === undefined) throw new Error('no token');
    fs.writeSync(fd, `${token}\n`);
    fs.closeSync(fd);
    return { made: 'created' };
  } catch {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    return { made: 'failed', code };
  }
}

/** The server of the web, not yet listening. */
export function createWeb({ env, home, user, key, docker, repo, sleep, worker, chatgpt, chatgptTask, say }: Web): http.Server {
  const at = (name: string) => path.join(home, name);
  const uploads = at('uploads');

  /** The token of an agent: its variable, if it is set, or its file. */
  function tokenOf(agent: Agent): string | undefined {
    try {
      return env[AGENTS[agent]] || fs.readFileSync(at(`${agent}.token`), 'utf8').trim() || undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  // The environment of the sleep, and of every client of the Brain: with the two tokens, and with this home.
  const withTokens = (): NodeJS.ProcessEnv => ({
    ...env,
    SECOND_BRAIN_AGENT_HOME: home,
    ...Object.fromEntries(Object.entries(AGENTS).map(([agent, variable]) => [variable, tokenOf(agent as Agent) ?? ''])),
  });

  /** Asks the Brain with the token of `agent`. Its messages never carry the token (src/brain-client.ts). */
  async function withBrain<T>(agent: Agent, work: (brain: ReturnType<typeof brainClient>) => Promise<T>): Promise<T> {
    const brain = brainClient(withTokens(), AGENTS[agent]);
    try {
      return await work(brain);
    } finally {
      await brain.close();
    }
  }
  const outcome = async (work: () => Promise<object>) => {
    try {
      return { ok: true, ...(await work()) };
    } catch (error) {
      return { ok: false, reason: (error as Error).message };
    }
  };

  const createToken = (agent: Agent) => createTokenFile({ docker, repo, env }, home, agent);

  /** The command of the Brain in its container, as the tokens are made. What it says has no secret: ids, names and dates. */
  async function brainCommand(...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
    const child = spawn(docker, ['compose', 'exec', '-T', 'brain', 'node', 'src/cli.ts', ...args], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let [out, err] = ['', ''];
    child.stdout.setEncoding('utf8').on('data', (text) => (out += text));
    child.stderr.setEncoding('utf8').on('data', (text) => (err += text));
    try {
      const [code] = await once(child, 'close');
      return { code, out, err };
    } catch {
      return { code: null, out, err }; // no docker
    }
  }

  // The sleep that this server launched: one at a time. Its last line, and its code when it ends.
  let sleeping: { child: ChildProcess; last: string | null; code: number | null; timer: NodeJS.Timeout } | undefined;
  const running = () => sleeping !== undefined && sleeping.child.exitCode === null && sleeping.child.signalCode === null;
  let before: { start: string; finished: boolean } | undefined; // the sleep.json there was before it

  // The ZIPs go once the sleep has written the source claude. Not with the sleep.json of a finished sleep from before:
  // the new one has not started yet, and it needs them.
  function tidy(): void {
    const state = readJsonFile(at('sleep.json'));
    if (!sleeping || !state?.sources?.claude) return;
    if (before?.finished && state.start === before.start) return;
    fs.rmSync(uploads, { recursive: true, force: true });
  }

  const zipsOf = () => (fs.existsSync(uploads) ? fs.readdirSync(uploads).sort((a, b) => parseInt(a) - parseInt(b)).map((name) => path.join(uploads, name)) : []);

  function launch(): void {
    const zips = zipsOf();
    before = readJsonFile(at('sleep.json'));
    const child = sleep(zips, withTokens());
    const current = { child, last: null as string | null, code: null as number | null, timer: setInterval(tidy, TIDY) };
    current.timer.unref();
    sleeping = current;
    let rest = '';
    child.stdout?.setEncoding('utf8').on('data', (text: string) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop()!;
      const last = lines.filter((line) => line.trim() !== '').at(-1);
      if (last !== undefined) current.last = last;
    });
    child.once('error', (error) => say(`sleep: ${error.message}`));
    child.once('exit', (code) => {
      current.code = code;
      clearInterval(current.timer);
      tidy();
    });
  }

  // The worker that this server launched, if any. It ends with the server, as the sleep: launchd is the user's gate.
  let working: ChildProcess | undefined;
  const alive = (child?: ChildProcess) => child !== undefined && child.exitCode === null && child.signalCode === null;

  // ChatGPT asked from the page: one at a time, and its code when it ends. It ends with the server, as the sleep.
  let asking: { child: ChildProcess; code: number | null } | undefined;
  // And its scheduled task, with what ChatGPT said it did. Both go to the same Chrome and the same site: one at a time.
  let tasking: { child: ChildProcess; code: number | null; said: string } | undefined;
  const busy = () => alive(asking?.child) || alive(tasking?.child);

  /** What the page sees of the worker: whether it runs, its last fact, what it spent today and its settings. */
  function workerState() {
    const lines = fs.existsSync(at('agent.jsonl')) ? fs.readFileSync(at('agent.jsonl'), 'utf8').trim().split('\n') : [];
    const facts = lines.filter((line) => line.includes('"worker"')).map((line) => JSON.parse(line)).filter((fact) => fact.of === 'worker');
    // One started from a terminal says so in its record; one of this server, by its process.
    const life = facts.findLast(({ fact }) => fact === 'worker-started' || fact === 'worker-stopped');
    const { config, ignored } = readWorkerConfig(home);
    return {
      running: working ? alive(working) : life?.fact === 'worker-started',
      here: alive(working),
      last: facts.at(-1) ?? null,
      spentToday: spentToday(home),
      config,
      ignored,
    };
  }

  // What the page sees of the sleep: its sleep.json, and its lines of agent.jsonl since it started, with ids, codes and
  // counts and never a content. Its result is the line slept, and the last line of the command.
  function progress() {
    tidy();
    const state = readJsonFile(at('sleep.json')) ?? null;
    const lines = state && fs.existsSync(at('agent.jsonl')) ? fs.readFileSync(at('agent.jsonl'), 'utf8').trim().split('\n') : [];
    const facts = lines.map((line) => JSON.parse(line)).filter((fact) => fact.at >= state.start);
    return {
      running: running(),
      sleep: state,
      facts,
      slept: facts.findLast(({ fact }) => fact === 'slept') ?? null,
      last: sleeping?.last ?? null,
      code: sleeping?.code ?? null,
    };
  }

  /** A ZIP of the export, to uploads/, private, named by its place. Never its path back. */
  async function upload(req: http.IncomingMessage): Promise<number> {
    fs.mkdirSync(uploads, { recursive: true, mode: 0o700 });
    fs.chmodSync(uploads, 0o700);
    const n = fs.readdirSync(uploads).length + 1;
    const file = path.join(uploads, `${n}.zip`);
    const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_ZIP) throw new Refusal(413, 'a ZIP of more than 4 GiB');
        if (!out.write(chunk)) await once(out, 'drain');
      }
      out.end();
      await once(out, 'finish');
      return n;
    } catch (error) {
      out.destroy();
      fs.rmSync(file, { force: true });
      req.resume();
      throw error;
    }
  }

  const onboarding = () => ({ steps: STEPS, accepted: (readJsonFile(at('onboarding.json'))?.accepted ?? []) as string[] });

  async function route(req: http.IncomingMessage, res: http.ServerResponse, where: string): Promise<void> {
    const { method } = req;
    if (method === 'GET' && where in FILES) {
      const [file, type] = FILES[where];
      res.writeHead(200, { 'content-type': type });
      return void res.end(fs.readFileSync(path.join(PAGE, file)));
    }
    if (method === 'GET' && where === '/api/onboarding') return send(res, 200, onboarding());
    if (method === 'POST' && where === '/api/onboarding') {
      const { step } = parse(z.object({ step: z.enum(STEPS) }), await readJson(req));
      const state = onboarding();
      // Each step is accepted before it runs, and only after the ones before it.
      if (!state.accepted.includes(step)) {
        if (STEPS.indexOf(step) !== state.accepted.length) throw new Refusal(409, 'accept the steps before it first');
        state.accepted.push(step);
        fs.mkdirSync(home, { recursive: true });
        save(at('onboarding.json'), { accepted: state.accepted });
      }
      return send(res, 200, state);
    }
    if (method === 'POST' && where === '/api/engine') {
      await readJson(req);
      return send(
        res,
        200,
        await outcome(async () => {
          const { account } = await claudeStart(env)();
          // With the session of the plan it says that there is no key. Its email is never shown.
          if ((account.apiKeySource ?? 'none') !== 'none') throw new Error(`Claude Code would use an API key (${account.apiKeySource}), and not the session of the plan`);
          return { engine: 'Claude Code', plan: account.subscriptionType ?? 'unknown' };
        }),
      );
    }
    if (method === 'POST' && where === '/api/tokens') {
      await readJson(req);
      return send(res, 200, { extractor: await createToken('extractor'), brain: await createToken('brain') });
    }
    if (method === 'GET' && where === '/api/brain') {
      const check = (agent: Agent) => outcome(() => withBrain(agent, async (brain) => (await brain.readEpisodes({ limit: 1 }), {})));
      return send(res, 200, { extractor: await check('extractor'), brain: await check('brain') });
    }
    if (method === 'POST' && where === '/api/browser') {
      await readJson(req);
      return send(
        res,
        200,
        await outcome(async () => {
          const recipe = chromeSession();
          const run = claudeEngine(env);
          fs.mkdirSync(home, { recursive: true });
          return { session: recipe.read(await run(recipe, record(home))) };
        }),
      );
    }
    if (method === 'GET' && where === '/api/sessions') {
      try {
        return send(res, 200, { count: sessionFiles(user).length });
      } catch (error) {
        // Its messages name ~/.claude/projects, never the path.
        return send(res, 200, { count: 0, reason: (error as Error).message });
      }
    }
    // The chats that may hold credentials: their title, their date and why, in numbers. Never what they say.
    if (method === 'GET' && where === '/api/chats') return send(res, 200, await outcome(async () => suspects(home, user, zipsOf(), priority(home).order)));
    if (method === 'POST' && where === '/api/chats') {
      // For each one, `out` or the last message that the page showed: one that came later was not reviewed.
      const { chats } = parse(z.object({ chats: z.record(z.string().min(1), z.string().min(1)) }), await readJson(req));
      return send(
        res,
        200,
        await outcome(async () => {
          const all = { ...reviewOf(home), ...chats };
          fs.mkdirSync(home, { recursive: true });
          save(at('chats.json'), all);
          return { saved: Object.keys(chats).length };
        }),
      );
    }
    // The projects that the method proposed, with the titles of their chats, for the user to change and approve.
    if (method === 'GET' && where === '/api/projects') return send(res, 200, await outcome(async () => ({ list: readProjects(home) ?? null })));
    if (method === 'POST' && where === '/api/projects') {
      const chats = projectSchema.shape.chats;
      const given = parse(
        z.object({ projects: z.array(projectSchema.extend({ id: projectSchema.shape.id.optional(), name: z.string().trim().min(1).max(200) })), none: chats }),
        await readJson(req),
      );
      // The sleep has the list in its hands.
      if (running()) throw new Refusal(409, 'a sleep is running');
      return send(
        res,
        200,
        await outcome(async () => {
          const before = readProjects(home);
          if (!before) throw new Error('there is no list of projects yet');
          const all = ({ projects, none }: { projects: { chats: string[] }[]; none: string[] }) => new Set([...projects.flatMap(({ chats }) => chats), ...none]);
          const ids = given.projects.flatMap(({ id }) => id ?? []);
          const there = new Set(before.projects.map(({ id }) => id));
          // Saved as it came, a page left open since another sleep would lose what that one proposed.
          if (all(given).symmetricDifference(all(before)).size > 0 || new Set(ids).size < ids.length || ids.some((id) => !there.has(id))) {
            throw new Error('the list is not the one that the page showed: look at it again');
          }
          const projects = given.projects.map(({ id, name, project, chats }) => {
            const own = id ?? idOf(name, (id) => there.has(id) || !projectSchema.shape.id.safeParse(id).success);
            there.add(own);
            return { id: own, name, project, chats: [...new Set(chats)] };
          });
          const list = { approved: true, projects, none: [...new Set(given.none)], titles: before.titles, maps: before.maps };
          saveProjects(home, list);
          return { list };
        }),
      );
    }
    if (method === 'POST' && where === '/api/connectors/probe') {
      await readJson(req);
      return send(
        res,
        200,
        await outcome(async () => {
          const { servers } = await claudeStart(env)(true);
          // As Claude Code names their tools: mcp__claude_ai_<server>__<tool>.
          const connectors = servers
            .filter(({ name }) => name.startsWith('claude.ai '))
            .map(({ name, tools = [] }) => ({
              name: name.slice('claude.ai '.length),
              tools: tools.map((tool) => `mcp__${name.replace(/[^\w-]/g, '_')}__${tool.name}`).map((full) => ({ name: full, reads: reads(full) })),
            }));
          return { connectors };
        }),
      );
    }
    if (method === 'POST' && where === '/api/connectors') {
      const { tools } = parse(z.object({ tools: z.array(z.string()) }), await readJson(req));
      const writer = tools.find((tool) => !reads(tool));
      if (writer !== undefined) throw new Refusal(400, `only tools that read: ${writer}`);
      fs.mkdirSync(home, { recursive: true });
      // Nothing marked: no connectors.json, and the sleep skips the source.
      if (tools.length === 0) fs.rmSync(at('connectors.json'), { force: true });
      else save(at('connectors.json'), tools);
      return send(res, 200, { tools });
    }
    if (method === 'POST' && where === '/api/priority') {
      const { order } = parse(z.object({ order: orderSchema }), await readJson(req));
      fs.mkdirSync(home, { recursive: true });
      save(at('priority.json'), order);
      return send(res, 200, { order });
    }
    if (method === 'GET' && where === '/api/extraction') {
      return send(res, 200, {
        prompts: { chats: CHATS, connectors: CONNECTORS },
        order: priority(home).order,
        zips: zipsOf().length,
        connectors: fs.existsSync(at('connectors.json')),
      });
    }
    if (method === 'POST' && where === '/api/uploads') return send(res, 201, { zip: await upload(req) });
    if (method === 'POST' && where === '/api/sleep') {
      await readJson(req);
      if (running()) throw new Refusal(409, 'a sleep is running');
      fs.mkdirSync(home, { recursive: true });
      launch();
      return send(res, 202, { running: true });
    }
    if (method === 'GET' && where === '/api/sleep') return send(res, 200, progress());
    if (method === 'GET' && where === '/api/chatgpt') {
      // The day of the last map, newest first, read with the token of extractor: what is new is asked from there.
      const last = await outcome(() =>
        withBrain('extractor', async (brain) => ({ last: (await brain.readEpisodes({ source: 'chatgpt', kind: 'extraction.chats', limit: 1 }))[0]?.recordedAt ?? null })),
      );
      return send(res, 200, { running: alive(asking?.child), code: asking?.code ?? null, ...last });
    }
    if (method === 'POST' && where === '/api/chatgpt') {
      await readJson(req);
      if (busy()) throw new Refusal(409, 'chatgpt is being asked');
      fs.mkdirSync(home, { recursive: true });
      const current = { child: chatgpt(withTokens()), code: null as number | null };
      asking = current;
      current.child.once('error', (error) => say(`chatgpt: ${error.message}`));
      current.child.once('exit', (code) => (current.code = code));
      return send(res, 202, { running: true });
    }
    if (method === 'GET' && where === '/api/worker') return send(res, 200, workerState());
    // The connections of ChatGPT that wait for the user (src/oauth.ts), approved or rejected with the command of the Brain.
    if (method === 'GET' && where === '/api/connections') {
      const { code, out } = await brainCommand('oauth', 'list');
      if (code !== 0) throw new Refusal(503, `docker: ${code}`);
      const lines = out.trim() ? out.trim().split('\n') : [];
      const list = lines.map((line) => {
        const [request, client, domain, at] = line.split('\t');
        return { request, client, domain, at };
      });
      return send(res, 200, { list });
    }
    if (method === 'POST' && where === '/api/connections') {
      const body = z.strictObject({ request: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), action: z.enum(['approve', 'reject']), agent: agentNameSchema.optional() });
      const { request, action, agent } = parse(body, await readJson(req));
      const { code, out, err } = await brainCommand('oauth', action, request, ...(action === 'approve' && agent ? [agent] : []));
      if (code === 1) throw new Refusal(409, err.trim());
      if (code !== 0) throw new Refusal(503, `docker: ${code}`);
      return send(res, 200, { done: out.trim() });
    }
    if (method === 'GET' && where === '/api/tasks/claude') {
      const at = new URL(req.url ?? '', 'http://web').searchParams.get('at') ?? '23:00';
      return send(res, 200, { text: claudeTask(parse(z.string().regex(HOUR), at)) });
    }
    if (method === 'GET' && where === '/api/tasks/chatgpt') {
      return send(res, 200, { running: alive(tasking?.child), code: tasking?.code ?? null, said: tasking && !alive(tasking.child) ? tasking.said.trim() || null : null });
    }
    if (method === 'POST' && where === '/api/tasks/chatgpt') {
      const { at } = parse(z.strictObject({ at: z.string().regex(HOUR) }), await readJson(req));
      if (busy()) throw new Refusal(409, 'chatgpt is being asked');
      fs.mkdirSync(home, { recursive: true });
      const current = { child: chatgptTask(withTokens(), at), code: null as number | null, said: '' };
      tasking = current;
      // What ChatGPT says it did, for the page: a few lines, and never more than this.
      current.child.stdout?.setEncoding('utf8').on('data', (text: string) => (current.said = (current.said + text).slice(0, 4000)));
      current.child.once('error', (error) => say(`chatgpt-task: ${error.message}`));
      current.child.once('close', (code) => (current.code = code));
      return send(res, 202, { running: true });
    }
    if (method === 'POST' && where === '/api/worker') {
      const { action } = parse(z.strictObject({ action: z.enum(['start', 'stop']) }), await readJson(req));
      if (action === 'start') {
        if (workerState().running) throw new Refusal(409, 'the worker is running');
        fs.mkdirSync(home, { recursive: true });
        working = worker(withTokens());
        working.once('error', (error) => say(`worker: ${error.message}`));
        return send(res, 202, { running: true });
      }
      // Only the one it launched: another one is stopped where it was started.
      if (!alive(working)) throw new Refusal(409, 'the worker was not started here');
      working!.kill('SIGTERM');
      return send(res, 200, { running: false });
    }
    if (method === 'POST' && where === '/api/worker/config') {
      // The same limits as the worker, and here a value out of them is refused: the worker would ignore it.
      const config = parse(workerConfigSchema, await readJson(req));
      fs.mkdirSync(home, { recursive: true });
      save(at('worker.json'), config);
      return send(res, 200, { config });
    }
    if (method === 'GET' && where === '/api/doubts') {
      return send(
        res,
        200,
        await outcome(() =>
          withBrain('brain', async (brain) => {
            const { nodes } = await brain.readStructure();
            return { doubts: nodes.filter(({ parent }) => parent === 'doubts').map(({ id, name, episodes }) => ({ id, name, episodes })) };
          }),
        ),
      );
    }
    if (method === 'GET' && where === '/api/structure') {
      try {
        // From the root down, for what every node says: the Atlas shows it.
        return send(res, 200, await withBrain('brain', (brain) => brain.readStructure('me')));
      } catch (error) {
        throw new Refusal(503, (error as Error).message);
      }
    }
    throw new Refusal(404, 'not found');
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);
    // As the guard of the Brain (src/server.ts): the port comes from the socket.
    const port = req.socket.localPort;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const { host = '', origin } = req.headers;
    const site = req.headers['sec-fetch-site'];
    if (!hosts.includes(host)) throw new Refusal(403, 'forbidden');
    // No CORS: a preflight gets nothing to go on with.
    if (req.method === 'OPTIONS') throw new Refusal(405, 'method not allowed');
    const foreign = origin !== undefined && !hosts.some((allowed) => origin === `http://${allowed}`);
    if (foreign || (site !== undefined && site !== 'same-origin' && site !== 'none') || (req.method === 'POST' && origin === undefined)) {
      throw new Refusal(403, 'forbidden');
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    // The link of the command: its key leaves the cookie, and the address goes on without it.
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('key')) {
      if (!same(url.searchParams.get('key'), key)) throw new Refusal(401, 'open the link that the command printed');
      res.writeHead(302, { location: '/', 'set-cookie': `${COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/` });
      return void res.end();
    }
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(req.headers.cookie ?? '')?.[1];
    if (!same(cookie, key)) throw new Refusal(401, 'open the link that the command printed');
    if (req.method === 'POST') {
      // Never a simple request: a form of another web cannot send these.
      const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (type !== (url.pathname === '/api/uploads' ? 'application/zip' : 'application/json')) throw new Refusal(415, 'unsupported media type');
    }
    await route(req, res, url.pathname);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      // Read to the end, so that the client gets the answer and not a reset. Nothing of it is kept.
      req.resume();
      if (res.headersSent) return void res.destroy();
      if (error instanceof Refusal) {
        if (error.status === 401) {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
          return void res.end(`${error.message}\n`);
        }
        return send(res, error.status, { error: error.message });
      }
      // Never the request or its headers: only what failed, which names no token and no content.
      say(`web: ${(error as Error).message}`);
      send(res, 500, { error: 'internal error' });
    });
  });
  // A sleep of the server ends with it, halfway: the next one goes on from there.
  server.on('close', () => {
    if (alive(working)) working!.kill('SIGTERM');
    if (alive(asking?.child)) asking!.child.kill();
    if (running()) sleeping!.child.kill();
    if (sleeping) clearInterval(sleeping.timer);
  });
  return server;
}

/** The web, listening on 127.0.0.1 only, on `port`; 0 lets the system pick one. */
export async function startWeb(web: Web, port: number): Promise<{ port: number; address: string; stop(): Promise<void> }> {
  const server = createWeb(web).listen(port, '127.0.0.1');
  await once(server, 'listening');
  const { port: listening, address } = server.address() as AddressInfo;
  return {
    port: listening,
    address,
    async stop() {
      if (!server.listening) return;
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
}
