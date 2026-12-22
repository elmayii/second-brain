import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KEYS } from '../src/extraction.ts';

// The public tree of the Second Brain: from the last commit of the branch you are on, a commit on the local branch
// public with only the closed list, after a scan that fails on anything of the user. The first time, the commit has no
// parent, so the history never goes out; after, its parent is the last tip of public. It does not touch the working
// tree, the index or the branch you are on. It never pushes and never uses the network: pushing is for the human.
// With --check it only scans.

const USAGE = 'usage: node scripts/public.ts [--check]';
// One word per line, any case: the name of the user, their machine, their real projects. It never goes out.
const DENY = 'docs/develop/public-deny.txt';
// The author and the committer of the public commits, because their mail goes out too.
const NAME = 'elmayii';
const MAIL = '80637061+elmayii@users.noreply.github.com';
const MESSAGE = 'Second Brain: the public tree';

// The closed list: what goes out, and as what. Nothing else does. Not docs/*.png: the diagrams name a real project of the
// user, and the scanner does not read the text of an image.
const DIRS = ['src/', 'test/', 'web/', 'scripts/', 'docs/icons/'];
const FILES = ['compose.yaml', 'compose.browser.yaml', 'Dockerfile', '.dockerignore', '.gitignore', 'package.json', 'package-lock.json', 'tsconfig.json', 'docs/header.svg'];
const RENAMED: Record<string, string> = { 'public/README.md': 'README.md', 'public/LICENSE': 'LICENSE', 'public/.github/workflows/ci.yml': '.github/workflows/ci.yml' };
export const outAs = (file: string) => RENAMED[file] ?? (FILES.includes(file) || DIRS.some((dir) => file.startsWith(dir)) ? file : undefined);

// Values with the shape of a key that are not one: the mark of the filter itself, the words of a comment, a version, and
// the made-up keys of the tests. A made-up key of the tests usually says so, with «inventad» in it; these are the others.
const NOT_KEYS = new Set([
  '[removed]',
  'the',
  'secret',
  '^3.1.0',
  ' con: espacios ',
  'contenido-que-no-sale',
  'sk-ant-api03-not-a-real-one',
  'sb_brain',
  'sb_extractor',
  'sb_brain_de_la_variable',
  'sb_unknownunknownunknownunknownunknownunknown12',
  'SW52ZW50YWRhOmNsYXZl',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJpbnZlbnRhZG8ifQ.ZmlybWEtaW52ZW50YWRh',
  String.raw`-----BEGIN OPENSSH PRIVATE KEY-----\nSW52ZW50YWRh\n-----END OPENSSH PRIVATE KEY-----`,
]);
const MAILS = new Set([MAIL, 'someone@chatgpt.com']);
const HOSTS = new Set(['mac.tail1234.ts.net', 'brain.example.ts.net', 'mac.ts.net']);

const MAIL_SHAPE = /[\w.%+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi;
const HOST_SHAPE = /[\w-]+(?:\.[\w-]+)*\.ts\.net\b/gi;
// The home folders of macOS and of Linux. The one of the made-up user of the tests is not anyone's.
const HOME = /\/(?:Users|home)\/[\w.-]+/g;
const HOMES = new Set(['/home/ana']);
// They stay as names in comments: they say where something came from, and nothing about the user.
const PRIVATE_PATH = /\.\.\/victus|docs\/develop\//;

type Found = { file: string; line?: number; what: string };

// What follows `token:` or `Bearer` without quotes is often a name or a call of the code, not a value: no key in it, no
// run of 16 letters, and signs of the code, or a name alone in a .ts or .js file. Between quotes, a variable of the
// environment is not a value either.
// shortcut: a bare password in a .ts or .js file passes when it looks like a name; upgrade to a list of names if one slips.
const expression = (value: string, code: boolean) =>
  !/[a-z\d]{16}/i.test(value) && (/[.()[\]{}$=:?^`\\/]/.test(value) || (code && /^[\w$]+$/.test(value))) && [...value.matchAll(KEYS)].length === 0;

function notKey([all, bearer, name, , basic, url]: RegExpMatchArray, code: boolean): boolean {
  const value = all.slice((bearer ?? name ?? basic ?? url ?? '').length);
  const quoted = /^(["']).*\1$/.test(value);
  const bare = quoted ? value.slice(1, -1) : value;
  if (NOT_KEYS.has(bare) || /inventad/i.test(bare)) return true;
  return quoted ? /^\$?\$\{[^}]*\}$/.test(bare) : expression(bare, code);
}

const madeUpMail = (mail: string) => MAILS.has(mail.toLowerCase()) || /@(?:[\w-]+\.)*example\.(?:com|org|net)$/i.test(mail);

/** What of the user is in one file: in its name, and in each line, or anywhere if it is binary. Never what it found. */
function scan(file: string, content: Buffer, words: string[], authors: string[]): { found: Found[]; warned: Found[] } {
  const found: Found[] = [];
  const warned: Found[] = [];
  const fixed = (text: string, line?: number) => {
    const lower = text.toLowerCase();
    if (words.some((word) => lower.includes(word))) found.push({ file, line, what: `a word of ${DENY}` });
    if (authors.some((mail) => lower.includes(mail))) found.push({ file, line, what: 'the mail of an author of the history' });
  };
  fixed(file);
  if (content.includes(0)) {
    fixed(content.toString('latin1'));
    return { found, warned };
  }
  const code = /\.(?:ts|js)$/.test(file);
  content.toString('utf8').split('\n').forEach((text, i) => {
    const line = i + 1;
    fixed(text, line);
    if ([...text.matchAll(MAIL_SHAPE)].some(([mail]) => !madeUpMail(mail))) found.push({ file, line, what: 'a mail' });
    if ([...text.matchAll(HOST_SHAPE)].some(([host]) => !HOSTS.has(host.toLowerCase()))) found.push({ file, line, what: 'a host of a tailnet' });
    if ([...text.matchAll(HOME)].some(([home]) => !HOMES.has(home))) found.push({ file, line, what: 'a home folder' });
    if ([...text.matchAll(KEYS)].some((match) => !notKey(match, code))) found.push({ file, line, what: 'a key, a token or a password' });
    if (PRIVATE_PATH.test(text)) warned.push({ file, line, what: 'names a path that is not public' });
  });
  return { found, warned };
}

const where = ({ file, line, what }: Found) => `${file}${line === undefined ? '' : `:${line}`}: ${what}`;

function main(args: string[]): number {
  const check = args[0] === '--check';
  if (args.length > (check ? 1 : 0)) {
    console.error(USAGE);
    return 2;
  }
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const git = (...rest: string[]) => execFileSync('git', rest, { cwd: root, encoding: 'utf8', stdio: 'pipe', maxBuffer: 256 * 1024 * 1024 });

  const deny = path.join(root, DENY);
  if (!fs.existsSync(deny)) throw new Error(`${DENY} is missing: without the private list nothing is scanned, and nothing goes out`);
  const words = fs.readFileSync(deny, 'utf8').split('\n').map((word) => word.trim().toLowerCase()).filter(Boolean);
  if (words.length === 0) throw new Error(`${DENY} has no words: without them nothing is scanned, and nothing goes out`);
  // No identity is configured on the machine of the user, so the authors come from the history, not from git config.
  const authors = [...new Set(git('log', '--all', '--format=%ae%n%ce').split('\n'))].map((mail) => mail.trim().toLowerCase()).filter((mail) => mail && mail !== MAIL);

  const picked = git('ls-tree', '-r', '-z', '--full-tree', 'HEAD')
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const [info, file] = entry.split('\t');
      const [mode, , sha] = info.split(' ');
      return { mode, sha, file, as: outAs(file) };
    })
    .filter(({ as }) => as !== undefined);
  const missing = [...FILES, ...Object.keys(RENAMED)].filter((file) => !picked.some((entry) => entry.file === file));
  if (missing.length > 0) throw new Error(`the last commit has no ${missing.join(', ')}: the public tree needs them`);

  const found: Found[] = [];
  const warned: Found[] = [];
  for (const { file, sha } of picked) {
    const content = execFileSync('git', ['cat-file', 'blob', sha], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
    const scanned = scan(file, content, words, authors);
    found.push(...scanned.found);
    warned.push(...scanned.warned);
  }
  for (const warning of warned) console.log(`warning: ${where(warning)}`);
  if (found.length > 0) {
    for (const finding of found) console.error(where(finding));
    console.error(`${found.length} found: public was not touched`);
    return 1;
  }
  if (check) {
    console.log(`clean: ${picked.length} files`);
    return 0;
  }

  if (spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim() === 'refs/heads/public') throw new Error('you are on public: run it from the branch of the source');
  // A tree of its own, written from an index of its own: the index and the working tree of the user stay as they were.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-public-'));
  let tree: string;
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index') };
    execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: root, env, stdio: 'pipe', input: picked.map(({ mode, sha, as }) => `${mode} ${sha}\t${as}\n`).join('') });
    tree = execFileSync('git', ['write-tree'], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const last = spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/heads/public'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  if (last && git('rev-parse', `${last}^{tree}`).trim() === tree) {
    console.log(`public: nothing changed since ${last}`);
    return 0;
  }
  // In UTC: the zone of a date says where the user lives.
  const now = `${Math.floor(Date.now() / 1000)} +0000`;
  const env = { ...process.env, GIT_AUTHOR_NAME: NAME, GIT_AUTHOR_EMAIL: MAIL, GIT_AUTHOR_DATE: now, GIT_COMMITTER_NAME: NAME, GIT_COMMITTER_EMAIL: MAIL, GIT_COMMITTER_DATE: now };
  const commit = execFileSync('git', ['commit-tree', '--no-gpg-sign', '-m', MESSAGE, ...(last ? ['-p', last] : []), tree], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  // With the old tip, or none: if public moved in between, this fails instead of losing a commit.
  execFileSync('git', ['update-ref', '-m', 'scripts/public.ts', 'refs/heads/public', commit, last], { cwd: root, env, stdio: 'pipe' });
  console.log(`public: ${commit}`);
  return 0;
}

// Imported, it only gives the closed list: test/docker.e2e.ts installs from a copy of the public tree.
if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
