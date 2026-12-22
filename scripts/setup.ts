import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentHome } from '../src/pass.ts';
import { createTokenFile, newToken } from '../src/web-server.ts';

// npm run setup: the Brain installed from nothing, on macOS or Linux, with the steps README.md gives by hand. It checks
// what it needs, and stops if something is missing. With an install already there it writes nothing and says so: it
// never touches a compose project, data or tokens that exist. It asks before each step that writes. --yes answers them
// all but the last, the agents that keep the web and the worker always on: those are written only on a yes typed here,
// and never loaded. Loading them is for the person, with the commands it gives.

const USAGE = 'usage: npm run setup [-- --yes]';
const REPO = path.join(import.meta.dirname, '..');
const NODE = 26;
const SERVER = 'second-brain'; // the name of the Brain in Claude Code, as README.md gives it
const WAIT = 60_000; // for /api/health, once compose says the containers are healthy

const executable = (file: string) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The absolute path of a program, as the shell finds it in PATH. */
export function which(name: string, env: NodeJS.ProcessEnv): string | undefined {
  return (env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.resolve(dir, name))
    .find(executable);
}

// The worker takes its token from its file when it starts, so that the token is never written in the agent.
// read fails on a last line without its newline, which it still reads.
const WORKER = 'read -r SECOND_BRAIN_AGENT_TOKEN < "$SECOND_BRAIN_AGENT_HOME/brain.token" || [ -n "$SECOND_BRAIN_AGENT_TOKEN" ] || exit 1; export SECOND_BRAIN_AGENT_TOKEN; exec "$0" "$1"';
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const xml = (text: string) => text.replace(/[&<>"]/g, (sign) => ENTITIES[sign]);
// systemd reads specifiers with % everywhere, and variables with $ in ExecStart: they are doubled, and each word quoted.
const word = (text: string, signs = /%/g) => `"${text.replace(/[\\"]/g, '\\$&').replace(signs, (sign) => sign + sign)}"`;

/**
 * The agents that keep the web and the worker always on, with the environment they run with: launchd on macOS, in
 * ~/Library/LaunchAgents, and systemd --user on Linux, in ~/.config/systemd/user. With the commands that load them.
 */
export function agents({ platform, user, xdg, repo, node, home, env }: { platform: NodeJS.Platform; user: string; xdg?: string; repo: string; node: string; home: string; env: Record<string, string> }) {
  const programs = {
    web: [node, path.join(repo, 'src', 'web.ts')],
    worker: ['/bin/sh', '-c', WORKER, node, path.join(repo, 'src', 'worker.ts')],
  };
  if (platform === 'darwin') {
    const string = (text: string) => `<string>${xml(text)}</string>`;
    const plist = (name: string, program: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(`local.second-brain.${name}`)}
  <key>ProgramArguments</key><array>${program.map(string).join('')}</array>
  <key>WorkingDirectory</key>${string(repo)}
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) => `<key>${xml(key)}</key>${string(value)}`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key>${string(path.join(home, `${name}.log`))}
  <key>StandardErrorPath</key>${string(path.join(home, `${name}.log`))}
</dict>
</plist>
`;
    const dir = path.join(user, 'Library', 'LaunchAgents');
    const files = Object.entries(programs).map(([name, program]) => ({ file: path.join(dir, `local.second-brain.${name}.plist`), content: plist(name, program) }));
    return { files, load: files.map(({ file }) => `launchctl bootstrap gui/$(id -u) ${quote(file)}`) };
  }
  const unit = (name: string, program: string[]) => `[Unit]
Description=Second Brain: the ${name}

[Service]
WorkingDirectory=${repo.replaceAll('%', '%%')}
Environment=${Object.entries(env).map(([key, value]) => word(`${key}=${value}`)).join(' ')}
ExecStart=${program.map((part) => word(part, /[%$]/g)).join(' ')}
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`;
  const dir = path.join(xdg || path.join(user, '.config'), 'systemd', 'user');
  const files = Object.entries(programs).map(([name, program]) => ({ file: path.join(dir, `second-brain-${name}.service`), content: unit(name, program) }));
  return { files, load: ['systemctl --user daemon-reload', `systemctl --user enable --now ${files.map(({ file }) => path.basename(file)).join(' ')}`] };
}

async function main(args: string[]): Promise<number> {
  if (args.some((arg) => arg !== '--yes')) {
    console.error(USAGE);
    return 2;
  }
  const yes = args.includes('--yes');
  const env = process.env;
  const linux = process.platform === 'linux';
  const run = (command: string, rest: string[], timeout = 30_000) => spawnSync(command, rest, { cwd: REPO, env, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });

  // 1. What it needs, all of it said at once.
  const missing: string[] = [];
  if (process.platform !== 'darwin' && !linux) missing.push(`macOS or Linux: this is ${process.platform}`);
  if (Number(process.versions.node.split('.')[0]) < NODE) missing.push(`Node ${NODE} or later: this is ${process.versions.node}. https://nodejs.org`);
  const docker = which('docker', env);
  if (!docker) missing.push(`Docker: ${linux ? 'Docker Engine, https://docs.docker.com/engine/install/' : 'Docker Desktop, https://docs.docker.com/desktop/'}`);
  else if (run(docker, ['info']).status !== 0) missing.push(`Docker running: ${linux ? 'sudo systemctl start docker' : 'open Docker Desktop'}, and wait until it runs`);
  else if (run(docker, ['compose', 'version']).status !== 0) missing.push('Docker Compose: https://docs.docker.com/compose/install/');
  const claude = [env.SECOND_BRAIN_CLAUDE_PATH, which('claude', env)].find((file) => file && path.isAbsolute(file) && executable(file));
  if (!claude) missing.push('Claude Code: https://code.claude.com/docs/en/setup, signed in with your plan');
  const port = env.SECOND_BRAIN_PORT || '7420';
  // 0 does not work with compose: the container only takes in Host the port written in the variable (README.md).
  if (!/^\d+$/.test(port) || Number(port) === 0 || Number(port) > 65535) missing.push('SECOND_BRAIN_PORT: a port from 1 to 65535, or nothing for 7420');
  if (missing.length > 0 || !docker || !claude) {
    console.error(['setup needs:', ...missing.map((what) => `- ${what}`)].join('\n'));
    return 1;
  }

  // An install already there, of any part: nothing is written over it.
  const home = agentHome(env);
  const found: string[] = [];
  if (fs.existsSync(path.join(REPO, '.env'))) found.push(path.join(REPO, '.env'));
  for (const agent of ['brain', 'extractor']) if (fs.existsSync(path.join(home, `${agent}.token`))) found.push(path.join(home, `${agent}.token`));
  const listed = (rest: string[]) => {
    const { status, stdout } = run(docker, rest);
    if (status !== 0) throw new Error(`docker ${rest.slice(0, 2).join(' ')} failed: setup cannot tell whether there is an install`);
    return stdout.trim();
  };
  // The project compose resolves: COMPOSE_PROJECT_NAME before the name in compose.yaml.
  const project = JSON.parse(listed(['compose', 'config', '--format', 'json'])).name as string;
  const label = `label=com.docker.compose.project=${project}`;
  if (listed(['ps', '-a', '-q', '--filter', label])) found.push(`the containers of the compose project ${project}`);
  if (listed(['volume', 'ls', '-q', '--filter', label])) found.push(`the volumes of the compose project ${project}`);
  if (found.length > 0) {
    console.log(['There is an install already, so setup writes nothing:', ...found.map((what) => `- ${what}`), 'README.md has each step by hand.'].join('\n'));
    return 0;
  }

  const lines = readline.createInterface({ input: process.stdin });
  const answers = lines[Symbol.asyncIterator]();
  const done: string[] = [];
  /** Yes or no to a step. --yes answers it, unless `always` is false; with nothing typed, it is no. */
  async function ask(question: string, always = yes): Promise<boolean> {
    process.stdout.write(`\n${question} [y/N] `);
    if (always) {
      console.log('y');
      return true;
    }
    const { value, done: ended } = await answers.next();
    if (!process.stdin.isTTY) console.log(ended ? '' : value);
    return !ended && /^y(es)?$/i.test(value.trim());
  }
  const stopped = () => {
    console.log(['', 'Stopped.', ...(done.length > 0 ? ['What setup did stays, and npm run setup will not go on over it:', ...done.map((what) => `- ${what}`), 'README.md has the rest by hand.'] : ['Nothing was written.'])].join('\n'));
    return 0;
  };

  try {
    // 2. The folder of the agents and the password of the Browser of Neo4j, where compose.browser.yaml takes it.
    if (!(await ask(`Create ${home} (700), for the tokens of the agents, and a password for the Browser of Neo4j in .env (600)?`))) return stopped();
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    done.push(home);
    fs.writeFileSync(path.join(REPO, '.env'), `SECOND_BRAIN_NEO4J_PASSWORD=${crypto.randomBytes(16).toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
    done.push(path.join(REPO, '.env'));

    // 3. The Brain, up and answering.
    if (!(await ask(`Start the Brain, the compose project ${project}: it builds its image and starts it with Neo4j, which it downloads the first time (some 340 MB)?`))) return stopped();
    done.push(`the compose project ${project}`);
    const up = spawnSync(docker, ['compose', 'up', '-d', '--build', '--wait', '--wait-timeout', '180'], { cwd: REPO, env, stdio: ['ignore', 'inherit', 'inherit'] });
    if (up.status !== 0) throw new Error('docker compose up failed: docker compose logs says why');
    const url = `http://127.0.0.1:${port}`;
    for (const until = Date.now() + WAIT; !(await fetch(`${url}/api/health`).then((res) => res.ok, () => false)); await sleep(1000)) {
      if (Date.now() > until) throw new Error(`the Brain does not answer on ${url}/api/health`);
    }
    console.log(`The Brain answers on ${url}.`);

    // 4. The tokens of the agent of the Brain and of the extraction, in their files, as the web makes them.
    const compose = { docker, repo: REPO, env };
    if (!(await ask(`Create the tokens of the agents brain and extractor, each in its file in ${home} (600)?`))) return stopped();
    for (const agent of ['brain', 'extractor']) {
      const { made, code } = await createTokenFile(compose, home, agent);
      if (made !== 'created') throw new Error(`the token of ${agent} was not made: docker ended with ${code}`);
      done.push(path.join(home, `${agent}.token`));
    }

    // 5. Claude Code, for all the projects of the user. Its token goes only to Claude Code.
    if (run(claude, ['mcp', 'get', SERVER]).status === 0) console.log(`\nClaude Code has a server ${SERVER} already: it is left as it is.`);
    else if (await ask(`Connect Claude Code to the Brain: a token for claude-code, and claude mcp add --scope user ${SERVER}?`)) {
      const { token, code } = await newToken(compose, 'claude-code');
      if (token === undefined) throw new Error(`the token of claude-code was not made: docker ended with ${code}`);
      done.push('a token of claude-code');
      const added = run(claude, ['mcp', 'add', '--scope', 'user', '--transport', 'http', SERVER, `${url}/mcp`, '--header', `Authorization: Bearer ${token}`]);
      // What it said may carry the token: only its code.
      if (added.status !== 0) throw new Error(`claude mcp add ended with ${added.status}: revoke that token (token list, then token revoke <id>, in README.md) and connect Claude Code by hand`);
      done.push(`the server ${SERVER} of Claude Code`);
    }

    // 6. The agents, only on a yes typed here, and never loaded.
    // The node of the PATH, a link that outlives an upgrade, where there is one.
    const node = which('node', env) ?? process.execPath;
    const { files, load } = agents({
      platform: process.platform,
      user: os.homedir(),
      xdg: env.XDG_CONFIG_HOME,
      repo: REPO,
      node,
      home,
      env: {
        PATH: [...new Set([path.dirname(node), path.dirname(docker), path.dirname(claude), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':'),
        SECOND_BRAIN_CLAUDE_PATH: claude,
        SECOND_BRAIN_AGENT_HOME: home,
        SECOND_BRAIN_URL: `${url}/mcp`,
        ...(env.COMPOSE_PROJECT_NAME ? { COMPOSE_PROJECT_NAME: env.COMPOSE_PROJECT_NAME } : {}),
      },
    });
    const kind = linux ? 'systemd --user' : 'launchd';
    const agentsAsked = await ask(`Keep the web and the worker always on, with ${kind}? setup writes the two files and gives you the commands that load them.`, false);
    if (agentsAsked) {
      for (const { file, content } of files) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        try {
          fs.writeFileSync(file, content, { flag: 'wx' });
          done.push(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          console.log(`${file} is there already: it is left as it is.`);
        }
      }
    }

    console.log(['', `Done. The Brain answers on ${url}.`].join('\n'));
    if (agentsAsked) {
      console.log(['Load the agents, when you want them on:', ...load.map((command) => `  ${command}`)].join('\n'));
      console.log(linux ? 'The link of the web, with its key: journalctl --user -u second-brain-web' : `The link of the web, with its key, is in ${path.join(home, 'web.log')}.`);
    } else console.log('Next: node src/web.ts opens the local web, with its five steps.');
    console.log('claude.ai and ChatGPT reach the Brain through a tunnel: README.md has the steps.');
    return 0;
  } catch (error) {
    console.error((error as Error).message);
    if (done.length > 0) console.error(['What setup did stays, and npm run setup will not go on over it:', ...done.map((what) => `- ${what}`)].join('\n'));
    return 1;
  } finally {
    lines.close();
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
