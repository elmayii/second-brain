import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { outAs } from '../scripts/public.ts';
import { tempDir } from './helpers.ts';

// The public tree, always in a git repo that each test makes in a directory of its own: never in this one, and never
// pushed but to bare repos of its own, next to it. Its author, its private list and everything it plants are made up
// here. What has the shape of a mail, a host or a key is put together when the test runs, so that this file passes the
// scanner it tests.

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'public.ts');
const AUTHOR = ['autora-inventada', 'example.com'].join('@');
const PUBLIC = 'elmayii <80637061+elmayii@users.noreply.github.com>';

// The closed list, as each path goes out, and what stays.
const OUT = [
  '.dockerignore',
  '.github/workflows/ci.yml',
  '.gitignore',
  'Dockerfile',
  'LICENSE',
  'README.md',
  'compose.browser.yaml',
  'compose.yaml',
  'docs/header.svg',
  'docs/icons/uno.svg',
  'package-lock.json',
  'package.json',
  'scripts/otro.ts',
  'src/a.ts',
  'src/sub/b.ts',
  'test/a.test.ts',
  'tsconfig.json',
  'web/index.html',
];
const KEPT = ['AGENTS.md', 'CLAUDE.md', 'README.md', 'docs/VISION.md', 'docs/METODO.md', 'docs/develop/SPRINTS.md', 'docs/superpowers/plan.md', 'docs/dibujo.png', 'docs/sub/otro.png', 'public/notas.md', 'otro.txt'];

function git(dir: string, ...args: string[]): string {
  const run = spawnSync('git', ['-c', 'user.name=Autora Inventada', '-c', `user.email=${AUTHOR}`, '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function write(dir: string, file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
}

// A repo with one commit on main: every path of the list, every one that stays, and the private list of words.
function repo(): string {
  const dir = tempDir();
  git(dir, 'init', '-q', '-b', 'main');
  for (const file of [...OUT.filter((file) => !['README.md', 'LICENSE', '.github/workflows/ci.yml'].includes(file)), ...KEPT.filter((file) => !file.endsWith('.png'))]) {
    write(dir, file, `contenido de ${file}\n`);
  }
  write(dir, 'public/README.md', '# Público\n');
  write(dir, 'public/LICENSE', 'Licencia\n');
  write(dir, 'public/.github/workflows/ci.yml', 'name: CI\n');
  write(dir, 'docs/dibujo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  write(dir, 'docs/sub/otro.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 4]));
  write(dir, 'docs/develop/public-deny.txt', 'Zarzamora\n\nproyecto lumbre\n');
  commit(dir, 'el árbol');
  return dir;
}

function commit(dir: string, message: string) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
const tip = (dir: string) => spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/heads/public'], { cwd: dir, encoding: 'utf8' }).stdout.trim();

test('the first time, public is one commit with no parent and nothing in common with main, and its tree is the closed list', () => {
  const dir = repo();
  const done = run(dir);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(git(dir, 'rev-list', '--count', 'refs/heads/public'), '1');
  const base = spawnSync('git', ['merge-base', 'main', 'public'], { cwd: dir, encoding: 'utf8' });
  assert.equal(base.stdout, '');
  assert.notEqual(base.status, 0);
  assert.deepEqual(git(dir, 'ls-tree', '-r', '--name-only', 'public').split('\n'), OUT);
  assert.equal(git(dir, 'show', 'public:README.md'), '# Público');
  assert.equal(git(dir, 'show', 'public:LICENSE'), 'Licencia');
});

test('the author and the committer are the public one, and no other mail is in the commit', () => {
  const dir = repo();
  assert.equal(run(dir).status, 0);
  assert.equal(git(dir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', 'refs/heads/public'), `${PUBLIC}|${PUBLIC}`);
  const raw = git(dir, 'cat-file', 'commit', 'public');
  assert.deepEqual([...new Set(raw.match(/[\w.+-]+@[\w.-]+/g))], ['80637061+elmayii@users.noreply.github.com']);
  assert.ok(!raw.includes('Inventada'));
});

test('again after a change, a new commit whose parent is the last one; again with no change, nothing new', () => {
  const dir = repo();
  assert.equal(run(dir).status, 0);
  const first = tip(dir);
  write(dir, 'src/a.ts', 'cambiado\n');
  commit(dir, 'un cambio');
  assert.equal(run(dir).status, 0);
  assert.equal(git(dir, 'rev-parse', 'public^'), first);
  assert.equal(git(dir, 'show', 'public:src/a.ts'), 'cambiado');
  const second = tip(dir);
  const again = run(dir);
  assert.equal(again.status, 0);
  assert.equal(tip(dir), second);
  assert.match(again.stdout, /nothing changed/);
});

test('the working tree, the index and the branch stay as they were, and what goes out is the last commit', () => {
  const dir = repo();
  write(dir, 'src/a.ts', 'sin añadir\n');
  write(dir, 'src/sub/b.ts', 'añadido\n');
  git(dir, 'add', 'src/sub/b.ts');
  write(dir, 'src/nuevo.ts', 'sin seguimiento\n');
  const before = [git(dir, 'status', '--porcelain'), git(dir, 'diff'), git(dir, 'diff', '--cached'), git(dir, 'rev-parse', 'HEAD'), git(dir, 'symbolic-ref', 'HEAD')];
  assert.equal(run(dir).status, 0);
  assert.deepEqual([git(dir, 'status', '--porcelain'), git(dir, 'diff'), git(dir, 'diff', '--cached'), git(dir, 'rev-parse', 'HEAD'), git(dir, 'symbolic-ref', 'HEAD')], before);
  assert.equal(git(dir, 'show', 'public:src/a.ts'), 'contenido de src/a.ts');
  assert.ok(!git(dir, 'ls-tree', '-r', '--name-only', 'public').includes('src/nuevo.ts'));
});

// Each one, planted on line 3 of a file of the list, with what the scanner says of it.
const PLANTED: [what: string, line: string, said: string][] = [
  ['a mail', `escribe a ${['ana', 'correo-inventado.es'].join('@')}`, 'a mail'],
  ['a host of a tailnet', `https://${['portatil', 'tailinventado', 'ts', 'net'].join('.')}/mcp`, 'a host of a tailnet'],
  ['a home folder', `const home = '${['', 'Users', 'x', 'proyecto'].join('/')}';`, 'a home folder'],
  ['a home folder of Linux', `const home = '${['', 'home', 'x', 'proyecto'].join('/')}';`, 'a home folder'],
  ['a key with a real shape', `const t = '${'ghp_'}${'x1'.repeat(15)}';`, 'a key, a token or a password'],
  ['the mail of an author', `firmado: ${AUTHOR}`, 'the mail of an author of the history'],
  ['a word of the private list', 'el plan de zarzamora para enero', 'a word of docs/develop/public-deny.txt'],
];

for (const [what, line, said] of PLANTED) {
  test(`with ${what} it fails, says the file and the line, and moves nothing`, () => {
    const dir = repo();
    assert.equal(run(dir).status, 0);
    const before = tip(dir);
    write(dir, 'src/sub/b.ts', `una\ndos\n${line}\n`);
    commit(dir, 'plantado');
    for (const args of [[], ['--check']]) {
      const failed = run(dir, ...args);
      assert.equal(failed.status, 1, failed.stdout);
      assert.ok(failed.stderr.split('\n').includes(`src/sub/b.ts:3: ${said}`), failed.stderr);
      assert.ok(!failed.stderr.includes(line.slice(10, 30)), 'it does not repeat what it found');
    }
    assert.equal(tip(dir), before);
  });
}

test('a word of the private list in a binary file, or in the name of a file, also fails', () => {
  for (const [file, content] of [['web/logo.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]), Buffer.from('ZARZAMORA')])], ['src/zarzamora.ts', 'x\n']] as const) {
    const dir = repo();
    write(dir, file, content);
    commit(dir, 'plantado');
    const failed = run(dir);
    assert.equal(failed.status, 1, failed.stdout);
    assert.ok(failed.stderr.includes(file), failed.stderr);
    assert.equal(tip(dir), '');
  }
});

test('with nothing planted --check passes, writes nothing, and only warns about the names of what stays private', () => {
  const dir = repo();
  write(dir, 'src/a.ts', '// Adapted from ../victus/src/a.ts, as docs/develop/DECISIONS.md says.\n');
  commit(dir, 'un comentario');
  const checked = run(dir, '--check');
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /src\/a\.ts:1: /);
  assert.equal(tip(dir), '');
});

test('without the private list, or with an empty one, it fails before anything', () => {
  for (const list of [undefined, '\n  \n']) {
    const dir = repo();
    if (list === undefined) fs.rmSync(path.join(dir, 'docs/develop/public-deny.txt'));
    else write(dir, 'docs/develop/public-deny.txt', list);
    for (const args of [[], ['--check']]) {
      const failed = run(dir, ...args);
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /docs\/develop\/public-deny\.txt/);
    }
    assert.equal(tip(dir), '');
  }
});

test('without the readme or the license of public/ it fails', () => {
  const dir = repo();
  git(dir, 'rm', '-q', 'public/LICENSE');
  git(dir, 'commit', '-q', '-m', 'sin licencia');
  const failed = run(dir);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /public\/LICENSE/);
  assert.equal(tip(dir), '');
});

// The readme of this repo, never a made-up one. Here it is public/README.md; in the public tree, where these tests run
// too, it is README.md, and the tree itself is what went out.
test('each image and relative link of the readme goes out, each anchor is a heading, and each command it names exists', () => {
  const root = path.join(import.meta.dirname, '..');
  const source = fs.existsSync(path.join(root, 'public', 'README.md'));
  const readme = fs.readFileSync(path.join(root, source ? 'public/README.md' : 'README.md'), 'utf8');
  const prose = readme.replace(/^```[\s\S]*?^```/gm, '');

  const links = [...prose.matchAll(/\]\(([^)\s]+)\)|\b(?:src|href)="([^"]+)"/g)].map(([, md, html]) => md ?? html);
  const files = links.filter((link) => !/^(?:[a-z]+:|#)/i.test(link));
  assert.ok(files.includes('docs/header.svg') && files.includes('LICENSE'), files.join(' '));
  for (const file of files) {
    const out = source ? [file, `public/${file}`].some((from) => outAs(from) === file && fs.existsSync(path.join(root, from))) : fs.existsSync(path.join(root, file));
    assert.ok(out, `${file} is not in the public tree`);
  }
  // The anchors of GitHub: the heading in lower case, without its signs, and a dash for each space.
  const anchors = [...prose.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => heading.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'));
  for (const link of links.filter((link) => link.startsWith('#'))) assert.ok(anchors.includes(link.slice(1)), `${link} is not a heading`);

  const scripts = Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts);
  for (const [, name] of readme.matchAll(/npm run ([\w:-]+)/g)) assert.ok(scripts.includes(name), `npm run ${name} is not in package.json`);
  const cli = fs.readFileSync(path.join(root, 'src', 'cli.ts'), 'utf8');
  for (const [command] of readme.matchAll(/node src\/cli\.ts [a-z]+ [a-z]+/g)) assert.ok(cli.includes(command), `${command} is not in src/cli.ts`);
  for (const [, file] of readme.matchAll(/node ((?:src|scripts|test)\/[\w-]+\.ts)/g)) assert.ok(fs.existsSync(path.join(root, file)), `${file} does not exist`);
});

// The CI of the public repo. Here it is public/.github/workflows/ci.yml; in the public tree, where it runs, it is
// .github/workflows/ci.yml.
test('the public tree carries its CI: npm ci, the typecheck and the tests, on ubuntu and macos, with node 26, on each push and pull request', () => {
  const root = path.join(import.meta.dirname, '..');
  const source = fs.existsSync(path.join(root, 'public', 'README.md'));
  if (source) assert.equal(outAs('public/.github/workflows/ci.yml'), '.github/workflows/ci.yml');
  const ci = fs.readFileSync(path.join(root, source ? 'public/.github/workflows/ci.yml' : '.github/workflows/ci.yml'), 'utf8');
  for (const line of [/^ {2}push:/m, /^ {2}pull_request:/m, /^ {2}contents: read$/m, /\bubuntu-latest\b/, /\bmacos-latest\b/, /^ +node-version: 26$/m, /^ +- run: npm ci$/m, /^ +- run: npm run typecheck$/m, /^ +- run: npm test$/m]) {
    assert.match(ci, line);
  }
  for (const [, action] of ci.matchAll(/uses: (\S+)/g)) assert.match(action, /^actions\/(?:checkout|setup-node)@v\d+$/);
});

// The pre-push hook of this repo. It does not go out, so in the public tree these tests are skipped.
const HOOK = path.join(import.meta.dirname, '..', 'docs', 'develop', 'hooks', 'pre-push');
const PRIVATE = fs.existsSync(HOOK) ? false : 'the pre-push hook is private and does not go out';
const PUBLIC_URLS = [
  'https://github.com/elmayii/second-brain.git',
  'https://github.com/elmayii/second-brain',
  'https://github.com/ElMayii/Second-Brain/',
  `${['git', 'github.com'].join('@')}:elmayii/second-brain.git`,
  `${['git', 'github.com'].join('@')}:elmayii/second-brain`,
  `ssh://${['git', 'github.com'].join('@')}/elmayii/second-brain.git`,
];
const OTHER_URLS = ['https://github.com/elmayii/brain.git', 'https://github.com/elmayii/second-brain-old.git', 'https://github.com/someone/second-brain.git'];

// A source repo with its public branch and the hook, copied and made executable as the human does, and two bare repos:
// one that the hook takes for the public repo, because of its path, and one that stands for the private one.
function pushing() {
  const dir = repo();
  assert.equal(run(dir).status, 0);
  git(dir, 'branch', 'cdev/sprint-09', 'main');
  // Its own hooks folder, set in the repo: a core.hooksPath of the machine neither hides the hook nor receives it.
  const hooks = path.join(dir, '.git', 'hooks');
  git(dir, 'config', 'core.hooksPath', hooks);
  fs.mkdirSync(hooks, { recursive: true });
  fs.copyFileSync(HOOK, path.join(hooks, 'pre-push'));
  fs.chmodSync(path.join(hooks, 'pre-push'), 0o755);
  const bare = (where: string) => {
    fs.mkdirSync(where, { recursive: true });
    git(where, 'init', '-q', '--bare');
    return where;
  };
  const out = bare(path.join(tempDir(), 'github.com', 'elmayii', 'second-brain.git'));
  const own = bare(path.join(tempDir(), 'brain.git'));
  git(dir, 'remote', 'add', 'origin', out);
  git(dir, 'config', 'remote.origin.push', 'refs/heads/public:refs/heads/main');
  git(dir, 'remote', 'add', 'origin1', own);
  return { dir, out, own };
}

const push = (dir: string, ...args: string[]) => spawnSync('git', ['push', '-q', ...args], { cwd: dir, encoding: 'utf8' });
const refs = (bare: string) => git(bare, 'for-each-ref', '--format=%(refname) %(objectname)');
const hook = (dir: string, url: string, lines: string) => spawnSync(HOOK, ['origin', url], { cwd: dir, input: lines, encoding: 'utf8' });
const ZERO = '0'.repeat(40);

test('toward the public repo, the hook lets through only the tip of public onto main, and the tags on its commits', { skip: PRIVATE }, () => {
  const { dir, out } = pushing();
  const done = push(dir, 'origin');
  assert.equal(done.status, 0, done.stderr);
  git(dir, 'tag', '-a', 'v0.1.0', 'refs/heads/public', '-m', 'v0.1.0');
  assert.equal(push(dir, 'origin', 'v0.1.0').status, 0);
  const pushed = refs(out);
  assert.deepEqual(pushed.split('\n'), [`refs/heads/main ${tip(dir)}`, `refs/tags/v0.1.0 ${git(dir, 'rev-parse', 'v0.1.0')}`]);

  // Without --force git refuses main by itself, before the hook: the history of main is not the one of public.
  git(dir, 'tag', 'sin-public', 'main');
  for (const [args, what, why] of [
    [['origin', 'cdev/sprint-09'], 'refs/heads/cdev/sprint-09 -> refs/heads/cdev/sprint-09', 'only main and tags go to the public repo'],
    [['--dry-run', 'origin', 'cdev/sprint-09'], 'refs/heads/cdev/sprint-09 -> refs/heads/cdev/sprint-09', 'only main and tags go to the public repo'],
    [['--force', 'origin', 'main'], 'refs/heads/main -> refs/heads/main', 'only the tip of refs/heads/public goes to main'],
    [['origin', 'refs/heads/public:refs/heads/public'], 'refs/heads/public -> refs/heads/public', 'only main and tags go to the public repo'],
    [['origin', 'sin-public'], 'refs/tags/sin-public -> refs/tags/sin-public', 'the tag is not on a commit of refs/heads/public'],
    [['origin', 'cdev/sprint-09:refs/tags/v9'], 'refs/heads/cdev/sprint-09 -> refs/tags/v9', 'the tag is not on a commit of refs/heads/public'],
    [['origin', ':refs/heads/main'], '(delete) -> refs/heads/main', 'it deletes a ref of the public repo'],
    [['--force', '--all', 'origin'], 'refs/heads/main -> refs/heads/main', 'only the tip of refs/heads/public goes to main'],
  ] as const) {
    const refused = push(dir, ...args);
    assert.notEqual(refused.status, 0, args.join(' '));
    assert.match(refused.stderr, new RegExp(`pre-push: refused ${what.replace(/[()]/g, '\\$&')}: ${why}`), refused.stderr);
  }
  assert.equal(refs(out), pushed);
});

test('the hook knows the public repo by any of its URLs, and refuses an old tip of public', { skip: PRIVATE }, () => {
  const { dir } = pushing();
  const history = `refs/heads/cdev/sprint-09 ${git(dir, 'rev-parse', 'main')} refs/heads/cdev/sprint-09 ${ZERO}\n`;
  for (const url of PUBLIC_URLS) assert.equal(hook(dir, url, history).status, 1, url);
  for (const url of OTHER_URLS) assert.equal(hook(dir, url, history).status, 0, url);

  const old = tip(dir);
  write(dir, 'src/a.ts', 'cambiado\n');
  commit(dir, 'un cambio');
  assert.equal(run(dir).status, 0);
  assert.equal(hook(dir, PUBLIC_URLS[0], `refs/heads/public ${old} refs/heads/main ${ZERO}\n`).status, 1);
  assert.equal(hook(dir, PUBLIC_URLS[0], `refs/heads/public ${tip(dir)} refs/heads/main ${old}\n`).status, 0);
  assert.equal(hook(dir, PUBLIC_URLS[0], '').status, 0);
});

test('toward any other repo, the hook does nothing', { skip: PRIVATE }, () => {
  const { dir, own } = pushing();
  git(dir, 'tag', 'sin-public', 'main');
  for (const args of [['origin1', 'main', 'cdev/sprint-09', 'sin-public'], ['origin1', 'refs/heads/public:refs/heads/public'], ['origin1', ':refs/heads/cdev/sprint-09']]) {
    const done = push(dir, ...args);
    assert.equal(done.status, 0, done.stderr);
  }
  assert.deepEqual(refs(own).split('\n').map((line) => line.split(' ')[0]), ['refs/heads/main', 'refs/heads/public', 'refs/tags/sin-public']);
});
