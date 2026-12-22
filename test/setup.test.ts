import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { agents } from '../scripts/setup.ts';
import { callsOf, fakeProgram, tempDir } from './helpers.ts';

// npm run setup as a person runs it, on a copy of this repo in a directory of its own, because it writes .env next to
// compose.yaml, and with a HOME made here. docker, Claude Code, launchctl and systemctl are fakes, the only programs of
// its PATH, and the Brain is a server on a free port of 127.0.0.1 that answers its health. No test runs the real ones,
// reaches the real Brain or the configuration of Claude Code, or loads an agent.

const ROOT = path.join(import.meta.dirname, '..');
const token = (agent: string) => `sb_inventado_${agent}_0123456789`;
const exec = (agent: string) => ['compose', 'exec', '-T', 'brain', 'node', 'src/cli.ts', 'token', 'create', agent];
const CHECKS = (project = 'second-brain') => [
  ['info'],
  ['compose', 'version'],
  ['compose', 'config', '--format', 'json'],
  ['ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${project}`],
  ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`],
];
const UP = ['compose', 'up', '-d', '--build', '--wait', '--wait-timeout', '180'];

// The docker of the test: `stopped` next to it, and its daemon does not answer; `containers` and `volumes`, what the
// project has. A token is made up.
const DOCKER = `const answer = (name) => (fs.existsSync(path.join(here, name)) ? fs.readFileSync(path.join(here, name), 'utf8') : '');
if (args[0] === 'info' && fs.existsSync(path.join(here, 'stopped'))) process.exit(1);
if (args[1] === 'config') process.stdout.write(JSON.stringify({ name: process.env.COMPOSE_PROJECT_NAME || 'second-brain' }));
if (args[0] === 'ps') process.stdout.write(answer('containers'));
if (args[0] === 'volume') process.stdout.write(answer('volumes'));
if (args[1] === 'exec') process.stdout.write('sb_inventado_' + args.at(-1) + '_0123456789\\n');`;
// Its Claude Code: with \`has-server\` next to it, the server second-brain is there already.
const CLAUDE = `if (args[1] === 'get') process.exitCode = fs.existsSync(path.join(here, 'has-server')) ? 0 : 1;`;

async function setup(t: TestContext) {
  const repo = tempDir();
  for (const item of ['scripts/setup.ts', 'src']) fs.cpSync(path.join(ROOT, item), path.join(repo, item), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(repo, 'node_modules'));
  const home = tempDir();
  const bin = tempDir();
  fakeProgram(bin, 'docker', DOCKER);
  fakeProgram(bin, 'claude', CLAUDE);
  fakeProgram(bin, 'launchctl');
  fakeProgram(bin, 'systemctl');
  const brain = http.createServer((req, res) => {
    res.writeHead(req.url === '/api/health' ? 200 : 404, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  brain.listen(0, '127.0.0.1');
  await once(brain, 'listening');
  t.after(() => brain.close());
  const port = (brain.address() as AddressInfo).port;
  const env: Record<string, string> = { HOME: home, PATH: bin, SECOND_BRAIN_PORT: String(port) };
  const agentHome = path.join(home, '.second-brain-agent');
  return {
    repo,
    home,
    bin,
    port,
    env,
    agentHome,
    calls: (name: string) => callsOf(bin).filter((call) => call.name === name),
    /** Runs it with these arguments, and these answers typed in, until it ends. */
    async run(args: string[] = [], answers = '') {
      const child = spawn(process.execPath, [path.join(repo, 'scripts', 'setup.ts'), ...args], { env, stdio: 'pipe' });
      let [stdout, stderr] = ['', ''];
      child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
      child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
      child.stdin.end(answers);
      const [code] = await once(child, 'close');
      return { code, stdout, stderr };
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Nothing written: neither .env nor anything in HOME, and docker and Claude Code asked nothing that writes. */
function nothingWritten(s: Setup) {
  assert.equal(fs.existsSync(path.join(s.repo, '.env')), false);
  assert.deepEqual(fs.readdirSync(s.home), []);
  assert.deepEqual(
    s.calls('docker').filter(({ args }) => args[1] === 'up' || args[1] === 'exec'),
    [],
  );
  assert.deepEqual(s.calls('claude'), []);
}

const agentFiles = (s: Setup) =>
  process.platform === 'darwin'
    ? ['web', 'worker'].map((name) => path.join(s.home, 'Library', 'LaunchAgents', `local.second-brain.${name}.plist`))
    : ['web', 'worker'].map((name) => path.join(s.home, '.config', 'systemd', 'user', `second-brain-${name}.service`));

test('with a yes to every step: the folder, the password, the Brain up and healthy, the three tokens, Claude Code and the agents, which it never loads', async (t) => {
  const s = await setup(t);
  const { code, stdout, stderr } = await s.run([], 'y\ny\ny\ny\ny\n');
  assert.equal(code, 0, stderr);
  assert.equal(stderr, '');

  assert.deepEqual(
    s.calls('docker').map(({ args }) => args),
    [...CHECKS(), UP, exec('brain'), exec('extractor'), exec('claude-code')],
  );
  for (const { args, cwd } of s.calls('docker').slice(1)) assert.equal(cwd, fs.realpathSync(s.repo), args.join(' '));
  assert.deepEqual(
    s.calls('claude').map(({ args }) => args),
    [
      ['mcp', 'get', 'second-brain'],
      ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'second-brain', `http://127.0.0.1:${s.port}/mcp`, '--header', `Authorization: Bearer ${token('claude-code')}`],
    ],
  );
  assert.deepEqual(s.calls('launchctl'), []);
  assert.deepEqual(s.calls('systemctl'), []);

  assert.equal(fs.statSync(s.agentHome).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(s.agentHome).sort(), ['brain.token', 'extractor.token']);
  for (const agent of ['brain', 'extractor']) {
    const file = path.join(s.agentHome, `${agent}.token`);
    assert.equal(fs.readFileSync(file, 'utf8'), `${token(agent)}\n`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const env = path.join(s.repo, '.env');
  assert.match(fs.readFileSync(env, 'utf8'), /^SECOND_BRAIN_NEO4J_PASSWORD=[0-9a-f]{32}\n$/);
  assert.equal(fs.statSync(env).mode & 0o777, 0o600);

  for (const file of agentFiles(s)) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(content.includes(path.join(s.repo, 'src')), file);
    assert.ok(!content.includes('sb_inventado'), file);
  }
  assert.match(stdout, process.platform === 'darwin' ? /launchctl bootstrap gui\/\$\(id -u\) / : /systemctl --user enable --now second-brain-web\.service second-brain-worker\.service/);
  assert.ok(stdout.includes(`http://127.0.0.1:${s.port}`));
  assert.ok(!stdout.includes('sb_inventado'));
  assert.ok(!stdout.includes(fs.readFileSync(env, 'utf8').trim().split('=')[1]), 'the password is not said');
});

test('--yes answers every step but the agents: they are written only on a yes typed there', async (t) => {
  for (const [answers, written] of [['', false], ['y\n', true]] as const) {
    const s = await setup(t);
    const { code, stderr } = await s.run(['--yes'], answers);
    assert.equal(code, 0, stderr);
    assert.deepEqual(
      s.calls('docker').map(({ args }) => args),
      [...CHECKS(), UP, exec('brain'), exec('extractor'), exec('claude-code')],
    );
    assert.equal(s.calls('claude').length, 2);
    for (const file of agentFiles(s)) assert.equal(fs.existsSync(file), written, file);
  }
});

test('without docker, with docker stopped, without Claude Code or with a port it cannot use, it stops before it writes, and says what is missing', async (t) => {
  const cases: [what: string, change: (s: Setup) => void, said: RegExp][] = [
    ['no docker', (s) => fs.rmSync(path.join(s.bin, 'docker')), /^- Docker: .*https:\/\/docs\.docker\.com\//m],
    ['docker stopped', (s) => fs.writeFileSync(path.join(s.bin, 'stopped'), ''), /^- Docker running: /m],
    ['no Claude Code', (s) => fs.rmSync(path.join(s.bin, 'claude')), /^- Claude Code: .*https:\/\/code\.claude\.com\//m],
    ['port 0', (s) => (s.env.SECOND_BRAIN_PORT = '0'), /^- SECOND_BRAIN_PORT: /m],
  ];
  for (const [what, change, said] of cases) {
    const s = await setup(t);
    change(s);
    const { code, stdout, stderr } = await s.run(['--yes'], 'y\n');
    assert.equal(code, 1, what);
    assert.match(stderr, /^setup needs:$/m, what);
    assert.match(stderr, said, what);
    assert.equal(stdout, '', what);
    nothingWritten(s);
  }
});

test('with an install already there it says what it found, and writes nothing', async (t) => {
  const cases: [what: string, change: (s: Setup) => void, found: RegExp][] = [
    ['a .env', (s) => fs.writeFileSync(path.join(s.repo, '.env'), 'SECOND_BRAIN_PORT=7421\n'), /\.env/],
    ['a token', (s) => (fs.mkdirSync(s.agentHome), fs.writeFileSync(path.join(s.agentHome, 'brain.token'), 'sb_de_antes\n')), /brain\.token/],
    ['its containers', (s) => fs.writeFileSync(path.join(s.bin, 'containers'), 'abc123\n'), /the containers of the compose project second-brain/],
    ['its volumes', (s) => fs.writeFileSync(path.join(s.bin, 'volumes'), 'second-brain_brain-data\n'), /the volumes of the compose project second-brain/],
  ];
  for (const [what, change, found] of cases) {
    const s = await setup(t);
    change(s);
    const before = fs.readdirSync(s.home, { recursive: true });
    const { code, stdout } = await s.run(['--yes'], 'y\n');
    assert.equal(code, 0, what);
    assert.match(stdout, /^There is an install already, so setup writes nothing:$/m, what);
    assert.match(stdout, found, what);
    assert.deepEqual(fs.readdirSync(s.home, { recursive: true }), before, what);
    assert.deepEqual(s.calls('claude'), [], what);
    assert.deepEqual(
      s.calls('docker').filter(({ args }) => args[1] === 'up' || args[1] === 'exec'),
      [],
      what,
    );
    if (what === 'a .env') assert.equal(fs.readFileSync(path.join(s.repo, '.env'), 'utf8'), 'SECOND_BRAIN_PORT=7421\n');
    else assert.equal(fs.existsSync(path.join(s.repo, '.env')), false, what);
  }
  // The project is the one compose resolves: COMPOSE_PROJECT_NAME comes before the name in compose.yaml.
  const s = await setup(t);
  s.env.COMPOSE_PROJECT_NAME = 'sbtest-otro';
  await s.run(['--yes']);
  assert.deepEqual(s.calls('docker').slice(0, 5).map(({ args }) => args), CHECKS('sbtest-otro'));
});

test('a no stops it there; a no to Claude Code skips only that step; and a server second-brain already there is left alone', async (t) => {
  const first = await setup(t);
  const stopped = await first.run([], 'n\n');
  assert.equal(stopped.code, 0);
  assert.match(stopped.stdout, /^Stopped\./m);
  nothingWritten(first);

  for (const [answers, hasServer] of [['y\ny\ny\nn\n', false], ['y\ny\ny\n', true]] as const) {
    const s = await setup(t);
    if (hasServer) fs.writeFileSync(path.join(s.bin, 'has-server'), '');
    const { code, stdout } = await s.run([], answers);
    assert.equal(code, 0, answers);
    assert.deepEqual(
      s.calls('docker').map(({ args }) => args),
      [...CHECKS(), UP, exec('brain'), exec('extractor')],
    );
    assert.deepEqual(
      s.calls('claude').map(({ args }) => args),
      [['mcp', 'get', 'second-brain']],
    );
    if (hasServer) assert.match(stdout, /Claude Code has a server second-brain already: it is left as it is\./);
    for (const file of agentFiles(s)) assert.equal(fs.existsSync(file), false, file);
    assert.ok(stdout.includes(`http://127.0.0.1:${s.port}`));
  }
});

test('the agents: launchd on macOS and systemd --user on Linux, the worker with its token read from its file, and the commands that load them', () => {
  const given = {
    user: '/casa/ana',
    repo: '/código/50% brain',
    node: '/opt/node/bin/node',
    home: '/casa/ana/.second-brain-agent',
    env: { PATH: '/opt/node/bin:/usr/bin:/bin', SECOND_BRAIN_CLAUDE_PATH: '/opt/claude/bin/claude', SECOND_BRAIN_AGENT_HOME: '/casa/ana/.second-brain-agent', SECOND_BRAIN_URL: 'http://127.0.0.1:7420/mcp' },
  };

  const mac = agents({ platform: 'darwin', ...given });
  assert.deepEqual(
    mac.files.map(({ file }) => file),
    ['/casa/ana/Library/LaunchAgents/local.second-brain.web.plist', '/casa/ana/Library/LaunchAgents/local.second-brain.worker.plist'],
  );
  assert.deepEqual(mac.load, [
    "launchctl bootstrap gui/$(id -u) '/casa/ana/Library/LaunchAgents/local.second-brain.web.plist'",
    "launchctl bootstrap gui/$(id -u) '/casa/ana/Library/LaunchAgents/local.second-brain.worker.plist'",
  ]);
  const [web, worker] = mac.files.map(({ content }) => content);
  assert.ok(web.includes('<key>Label</key><string>local.second-brain.web</string>'));
  assert.ok(web.includes('<key>ProgramArguments</key><array><string>/opt/node/bin/node</string><string>/código/50% brain/src/web.ts</string></array>'));
  assert.ok(web.includes('<key>WorkingDirectory</key><string>/código/50% brain</string>'));
  assert.ok(web.includes('<key>SECOND_BRAIN_CLAUDE_PATH</key><string>/opt/claude/bin/claude</string>'));
  assert.ok(web.includes('<key>KeepAlive</key><true/>'));
  assert.ok(web.includes('<key>StandardOutPath</key><string>/casa/ana/.second-brain-agent/web.log</string>'));
  assert.ok(
    worker.includes(
      '<array><string>/bin/sh</string><string>-c</string><string>read -r SECOND_BRAIN_AGENT_TOKEN &lt; &quot;$SECOND_BRAIN_AGENT_HOME/brain.token&quot; || [ -n &quot;$SECOND_BRAIN_AGENT_TOKEN&quot; ] || exit 1; export SECOND_BRAIN_AGENT_TOKEN; exec &quot;$0&quot; &quot;$1&quot;</string><string>/opt/node/bin/node</string><string>/código/50% brain/src/worker.ts</string></array>',
    ),
  );

  const linux = agents({ platform: 'linux', ...given });
  assert.deepEqual(
    linux.files.map(({ file }) => file),
    ['/casa/ana/.config/systemd/user/second-brain-web.service', '/casa/ana/.config/systemd/user/second-brain-worker.service'],
  );
  assert.deepEqual(linux.load, ['systemctl --user daemon-reload', 'systemctl --user enable --now second-brain-web.service second-brain-worker.service']);
  const [webUnit, workerUnit] = linux.files.map(({ content }) => content);
  assert.ok(webUnit.includes('\nExecStart="/opt/node/bin/node" "/código/50%% brain/src/web.ts"\n'));
  assert.ok(webUnit.includes('\nWorkingDirectory=/código/50%% brain\n'));
  assert.ok(webUnit.includes('\nEnvironment="PATH=/opt/node/bin:/usr/bin:/bin" "SECOND_BRAIN_CLAUDE_PATH=/opt/claude/bin/claude" '));
  assert.ok(webUnit.includes('\nRestart=always\n'));
  assert.ok(webUnit.includes('\nWantedBy=default.target\n'));
  // $ is a variable of systemd in ExecStart: doubled, the shell gets it.
  assert.ok(
    workerUnit.includes(
      '\nExecStart="/bin/sh" "-c" "read -r SECOND_BRAIN_AGENT_TOKEN < \\"$$SECOND_BRAIN_AGENT_HOME/brain.token\\" || [ -n \\"$$SECOND_BRAIN_AGENT_TOKEN\\" ] || exit 1; export SECOND_BRAIN_AGENT_TOKEN; exec \\"$$0\\" \\"$$1\\"" "/opt/node/bin/node" "/código/50%% brain/src/worker.ts"\n',
    ),
  );
  assert.equal(agents({ platform: 'linux', ...given, xdg: '/casa/ana/.otra' }).files[0].file, '/casa/ana/.otra/systemd/user/second-brain-web.service');
});
