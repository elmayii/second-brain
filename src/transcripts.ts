import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Missing, withoutKeys } from './extraction.ts';
import { newEpisodeSchema } from './log.ts';
import type { Episode, NewEpisode } from './log.ts';

// The chats of the user with Claude, out of the export of its data, and with Claude Code, out of its sessions: whole,
// one episode for each one, read by the code and not by a model (the decision of the user, 2026-12-16). Only what was
// said: no thinking, no tools, nothing that the program writes. Without keys, as all that goes to the log. A chat that
// seems to hold credentials waits until the user says it may go: what is in the log is never taken away. No message here
// carries a text or a path of the user.

export const CHATS_OF = ['claude', 'claude-code-sessions'] as const;
export type ChatSource = (typeof CHATS_OF)[number];

type Message = { id: string; at: string; who: 'tú' | 'la IA'; text: string };

/** One chat, ready for the log. `last` is the id of its last message: with another one, the chat grew. */
export type Chat = { source: ChatSource; id: string; last: string; title: string; at: string; event: NewEpisode; keys: number; mentions: number };

// What makes a chat a suspect, besides a key: naming credentials this many times. The words are those measured on the
// chats of the user on 2026-12-16, and more managers of passwords.
const CREDENTIALS = /contraseña|password|credencial|api key|clave de (?:la )?api|2fa|vaultwarden|bitwarden|keepass|lastpass|dashlane/gi;
const MENTIONS = 5;

/** The episode of a chat, or nothing if nobody said anything in it. */
function toChat(source: ChatSource, id: string, name: string | null | undefined, messages: Message[], where: { url: string } | { project: string }): Chat | undefined {
  let before: string | undefined;
  const said = messages.filter(({ who, text }) => {
    if (text === '') return false;
    if (who === 'la IA') return true;
    // The same message of the user twice in a row is one sent again.
    const again = text === before;
    before = text;
    return !again;
  });
  const last = said.at(-1);
  if (!last) return undefined;
  let keys = 0;
  // Each text on its own: a private key without its end takes away all that comes after it.
  const clean = (text: string) => {
    const kept = withoutKeys(text);
    keys += kept.keys;
    return kept.text;
  };
  const title = clean(name?.trim() || 'Sin título');
  const content = said.map(({ who, at, text }) => `## ${who}, ${at.slice(0, 16).replace('T', ' ')}\n\n${clean(text)}`).join('\n\n');
  return {
    source,
    id,
    last: last.id,
    title,
    at: last.at,
    event: { source, kind: 'chat', content, occurredAt: last.at, metadata: { title, chat: id, messages: said.length, ...where }, externalId: `chat:${id}:${last.id}` },
    keys,
    mentions: `${title}\n${content}`.match(CREDENTIALS)?.length ?? 0,
  };
}

// The export of Claude, as it was on 2026-12-16: only what is read here. Anything else in it is dropped, and a shape that
// is not this one stops the source: better no chat than half of one.
const when = z.iso.datetime({ offset: true }).transform((at) => new Date(at).toISOString());
const conversations = z.array(
  z.object({
    uuid: z.string().min(1),
    name: z.string().nullish(),
    updated_at: when,
    chat_messages: z.array(
      z.object({
        uuid: z.string().min(1),
        sender: z.enum(['human', 'assistant']),
        created_at: when,
        // Not `text`: where there is no text here, it holds a warning of the program, or a copy of a tool.
        content: z.array(z.object({ type: z.string(), text: z.string().nullish() })),
        attachments: z.array(z.object({ file_name: z.string().nullish(), extracted_content: z.string().nullish() })).nullish(),
      }),
    ),
  }),
);
type Conversation = z.infer<typeof conversations>[number];

function ofExport({ uuid, name, chat_messages }: Conversation): Chat | undefined {
  const messages = chat_messages.map((message): Message => {
    const texts = message.content.flatMap(({ type, text }) => (type === 'text' && text?.trim() ? [text.trim()] : []));
    const attached = (message.attachments ?? []).flatMap(({ file_name, extracted_content }) =>
      extracted_content?.trim() ? [`[adjunto: ${file_name || 'sin nombre'}]\n\n${extracted_content.trim()}`] : [],
    );
    return { id: message.uuid, at: message.created_at, who: message.sender === 'human' ? 'tú' : 'la IA', text: [...texts, ...attached].join('\n\n') };
  });
  return toChat('claude', uuid, name, messages, { url: `https://claude.ai/chat/${uuid}` });
}

// What is in `dir` and in its folders, by name and type. Not through a link: the recursive readdirSync of Node goes
// through them, out of the folder and round a loop.
const walk = (dir: string): fs.Dirent[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => [entry, ...(entry.isDirectory() ? walk(path.join(dir, entry.name)) : [])]);

const byDate = (chats: (Chat | undefined)[]) => chats.filter((chat) => chat !== undefined).sort((a, b) => (a.at < b.at ? -1 : 1));

/**
 * The chats of the export of Claude that the user leaves in `zips`, one or more, the oldest first. They are unzipped in
 * a new temporary directory, which is gone when this ends, however it ends. A chat in two ZIPs is the one updated last.
 * It throws without a ZIP, or with one that is not there, cannot be unzipped or does not have the shape of an export.
 * Its messages say which ZIP by its place, never by its path.
 */
export function claudeChats(zips: string[]): Chat[] {
  if (zips.length === 0) throw new Missing('no ZIP of the export was given');
  zips.forEach((zip, i) => {
    if (!fs.existsSync(zip)) throw new Error(`ZIP ${i + 1} does not exist`);
  });
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-claude-'));
  try {
    zips.forEach((zip, i) => {
      // Absolute, so that a path cannot be taken for an option. -o: a name twice in a ZIP would make it ask, and nobody
      // answers.
      const { status } = spawnSync('/usr/bin/unzip', ['-q', '-o', path.resolve(zip), '-d', path.join(copy, String(i + 1))], { stdio: 'ignore' });
      // 1 is a warning, after which the rest was unzipped (unzip(1), EXIT STATUS).
      if (status !== 0 && status !== 1) throw new Error(`ZIP ${i + 1} cannot be unzipped`);
    });
    // Only files: Info-ZIP makes the links of a ZIP again, and one may point out of the copy.
    const files = walk(copy).filter((entry) => entry.isFile() && /^conversations.*\.json$/.test(entry.name));
    if (files.length === 0) throw new Error('there is no conversations.json in the export');
    const newest = new Map<string, Conversation>();
    for (const file of files) {
      let read: Conversation[];
      try {
        // shortcut: the whole file as one text, at most 512 MB in Node; by parts, when an export gets there.
        read = conversations.parse(JSON.parse(fs.readFileSync(path.join(file.parentPath, file.name), 'utf8')));
      } catch {
        // What failed would quote the file.
        throw new Error('a conversations.json of the export does not have the shape that is known');
      }
      for (const chat of read) {
        const other = newest.get(chat.uuid);
        if (!other || chat.updated_at > other.updated_at) newest.set(chat.uuid, chat);
      }
    }
    return byDate([...newest.values()].map(ofExport));
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * The files of the sessions of the user with Claude Code, in `home`/.claude/projects: one .jsonl for each one, in a
 * folder for each project. The ones of its subagents are in folders inside, and are not chats of the user. It throws
 * without a session, or with a link anywhere in the folder: it could take the reading out of it. Nothing is written.
 */
export function sessionFiles(home: string): { project: string; id: string; file: string }[] {
  const projects = path.join(home, '.claude', 'projects');
  let entries: fs.Dirent[];
  try {
    entries = walk(projects);
  } catch {
    throw new Missing('there is no folder ~/.claude/projects');
  }
  if (entries.some((entry) => !entry.isFile() && !entry.isDirectory())) throw new Error('there is a link, or something else that is not a file or a folder, in ~/.claude/projects');
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl') && path.dirname(entry.parentPath) === projects)
    .map(({ name, parentPath }) => ({ project: path.basename(parentPath), id: name.slice(0, -'.jsonl'.length), file: path.join(parentPath, name) }));
  if (files.length === 0) throw new Missing('there is no session in ~/.claude/projects');
  return files;
}

// What the user wrote, without what the program puts in their messages. A message that is only of the program is empty.
function ofUser(text: string): string {
  const said = text.replace(/<system-reminder>[^]*?<\/system-reminder>/g, '').trim();
  return /^<(?:task-notification>|command-|local-command-|bash-)/.test(said) ? '' : said;
}

// One session. Its lines have no published shape: what is not a message with its id, its date and a text is passed over.
// So is a line that is not JSON: the session that is open is being written.
function ofSession({ project, id, file }: ReturnType<typeof sessionFiles>[number]): Chat | undefined {
  const messages: Message[] = [];
  const titles: Record<string, unknown> = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === 'custom-title') titles.custom = entry.customTitle;
    if (entry?.type === 'ai-title') titles.ai = entry.aiTitle;
    if ((entry?.type !== 'user' && entry?.type !== 'assistant') || entry.isMeta || entry.isSidechain || entry.isCompactSummary) continue;
    const at = when.safeParse(entry.timestamp);
    if (!at.success || typeof entry.uuid !== 'string') continue;
    const content = entry.message?.content;
    const blocks: any[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    const text = blocks
      .flatMap((block) => (block?.type === 'text' && typeof block.text === 'string' ? [entry.type === 'user' ? ofUser(block.text) : block.text.trim()] : []))
      .filter((said) => said !== '')
      .join('\n\n');
    messages.push({ id: entry.uuid, at: at.data, who: entry.type === 'user' ? 'tú' : 'la IA', text });
  }
  // The title that the user gave, before the one of the AI.
  const title = [titles.custom, titles.ai].find((given) => typeof given === 'string' && given.trim() !== '') as string | undefined;
  return toChat('claude-code-sessions', id, title, messages, { project });
}

/** The sessions of the user with Claude Code, as `sessionFiles` finds them, the oldest first. */
export const sessionChats = (home: string): Chat[] => byDate(sessionFiles(home).map(ofSession));

/** Whether a chat may hold credentials. A guess: the user decides. */
const suspicious = ({ keys, mentions }: Chat) => keys > 0 || mentions >= MENTIONS;

// home/chats.json, the review of the user: for each chat, `out`, or the id of the last message that was reviewed.
const review = z.record(z.string(), z.string().min(1));
export type Review = z.infer<typeof review>;

/** The review there is. Without the file, nothing is reviewed; with one that is not a review, nothing may go on. */
export function reviewOf(home: string): Review {
  let text: string;
  try {
    text = fs.readFileSync(path.join(home, 'chats.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  try {
    return review.parse(JSON.parse(text));
  } catch {
    throw new Error('chats.json is not the review of the chats: delete it, and review them again');
  }
}

// `out` is for ever. A yes is for what was reviewed: a suspect that grew is asked again.
function verdict(chat: Chat, reviewed: Review): 'in' | 'out' | 'waiting' {
  if (reviewed[chat.id] === 'out') return 'out';
  return suspicious(chat) && reviewed[chat.id] !== chat.last ? 'waiting' : 'in';
}

/** The suspects, of the two sources that go, for the user to review: what tells them apart, why, and never what they say. */
export function suspects(home: string, user: string, zips: string[], going: readonly string[] = CHATS_OF) {
  const reviewed = reviewOf(home);
  const reasons: { source: ChatSource; reason: string }[] = [];
  const chats = CHATS_OF.filter((source) => going.includes(source)).flatMap((source) => {
    try {
      return (source === 'claude' ? claudeChats(zips) : sessionChats(user))
        .filter(suspicious)
        .map((chat) => ({ source, id: chat.id, last: chat.last, title: chat.title, at: chat.at, keys: chat.keys, mentions: chat.mentions, verdict: verdict(chat, reviewed) }));
    } catch (error) {
      reasons.push({ source, reason: (error as Error).message });
      return [];
    }
  });
  return { chats, reasons };
}

/** What happened to the chats of a source: written now, in the log already, waiting for the review, or over the limit of the log. */
export type ChatCounts = { wrote: number; already: number; waiting: number; large: number };

export const told = ({ wrote, already, waiting, large }: ChatCounts) =>
  `${wrote} chats written, ${already} already there, ${waiting} waiting for your review, ${large} over the limit of the log`;

/**
 * Writes the chats of a source, one after another, and gives back how many of each and the episode of the last one. The
 * log does not take a pair of source and externalId twice: a chat that did not grow is never written again, and one
 * that did is another episode, whole. One that fails stops here, with the ones before it written. Its facts go to
 * `note`, with ids, codes and counts only.
 */
export async function writeChats(
  source: ChatSource,
  chats: Chat[],
  reviewed: Review,
  write: (event: NewEpisode) => Promise<{ episode: Episode; created: boolean }>,
  note: (fact: Record<string, unknown>) => void,
): Promise<{ counts: ChatCounts; episode?: number }> {
  const counts: ChatCounts = { wrote: 0, already: 0, waiting: 0, large: 0 };
  let [episode, keys]: [number | undefined, number] = [undefined, 0];
  try {
    for (const chat of chats) {
      const said = verdict(chat, reviewed);
      if (said === 'waiting') counts.waiting += 1;
      if (said !== 'in') continue;
      // All but the size is made here: an event that the log would not take is one that is too large.
      if (!newEpisodeSchema.safeParse(chat.event).success) {
        counts.large += 1;
        continue;
      }
      const written = await write(chat.event);
      counts[written.created ? 'wrote' : 'already'] += 1;
      episode = written.episode.id;
      keys += chat.keys;
    }
  } catch (error) {
    note({ fact: 'failed', code: 'write', ...counts, source });
    throw error;
  }
  note({ fact: 'chats', ...counts, keys, source });
  return { counts, episode };
}
