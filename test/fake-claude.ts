import fs from 'node:fs';
import path from 'node:path';
import type {
  McpServerStatus,
  PreToolUseHookInput,
  SDKAssistantMessage,
  SDKControlInitializeResponse,
  SDKControlRequest,
  SDKResultMessage,
  SDKSystemMessage,
} from '../src/claude.ts';

// A stand-in for Claude Code: a program that speaks with the real Agent SDK. Adapted from ../victus/test/fake-claude.ts,
// where every message was read in the installed package, 0.3.337 (sdk.mjs and its types); the compiler checks them
// against those types. What changes: the model reads with two tools, and answers nodes.

/** What the program does once it has the prompt. With an empty script it ends, without a result. */
export type Script = {
  /** What it says of its credential before it gets the prompt. Nothing, when there is no API key. */
  account?: SDKControlInitializeResponse['account'];
  /** The MCP servers it has before it gets the prompt, or the error it answers when it is asked for them. */
  servers?: McpServerStatus[] | string;
  /** What it declares at its start, on top of what the engine gave it. */
  start?: Partial<SDKSystemMessage>;
  /**
   * The tools it wants to use, with their input: it asks the hook before each one, as for every tool it has. `$CWD` in an
   * input is its working directory, and `$HOME` its HOME, which a test may not know.
   */
  uses?: [tool: string, input: unknown][];
  /** The tools that the model calls and Claude Code does not have: no hook gets to know. */
  unknown?: [tool: string, input: unknown][];
  /**
   * What the model asks of the server `brain`, one call after another: the tool, read_episodes or read_structure, and
   * its arguments as JSON text. Before the first one it asks for the list of tools.
   */
  reads?: [tool: string, args: string][];
  /** The fields of its result that matter to the test. Without them, the turn went well. */
  result?: Partial<SDKResultMessage>;
  /** Goes out as it is, in the place of the first message. */
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** It never answers and does not let go: neither the end of its input nor a SIGTERM ends it. */
  hang?: true;
  /** It answers only once this many launches have started, counting itself: they run at the same time. */
  together?: number;
  /** The script of a launch whose working directory has this name, in the place of this one. */
  in?: Record<string, Script>;
  /** Symbolic links it makes in its working directory, by name and target, once it has said what was there. */
  links?: Record<string, string>;
};

/** A model that answers these nodes. Without any, it has nothing to declare. */
export const answering = (...operations: object[]): Script => ({ result: { structured_output: { operations } } });

/** The twenty tools of the server of Chrome, as the Claude Code of the user declared them on 2026-12-13. */
export const CHROME_TOOLS = [
  'browser_batch',
  'computer',
  'file_upload',
  'find',
  'form_input',
  'get_page_text',
  'gif_creator',
  'javascript_tool',
  'list_connected_browsers',
  'navigate',
  'read_console_messages',
  'read_network_requests',
  'read_page',
  'resize_window',
  'select_browser',
  'switch_browser',
  'tabs_close_mcp',
  'tabs_context_mcp',
  'tabs_create_mcp',
  'upload_image',
].map((name) => `mcp__claude-in-chrome__${name}`);
export const chromeServer = { name: 'claude-in-chrome', status: 'connected', source: 'dynamic' } as const;

/** A Claude Code launched with --chrome, as the user saw it: the server of Chrome, which is not of the SDK, and its tools. */
export const inChrome = (script: Script = {}): Script => ({
  servers: [{ ...chromeServer, status: 'pending' }],
  start: { tools: [...CHROME_TOOLS, 'StructuredOutput'], mcp_servers: [chromeServer] },
  ...script,
});

type Message = { type: string; [field: string]: any };

/** What one launch of the program received. */
export type Launch = {
  pid: number;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** What was in its working directory, with what was in its folders, sorted. */
  files: string[];
  messages: Message[];
};

/**
 * Leaves in `dir` an executable that follows the script. The script and what the program receives travel in files of
 * `dir`: the environment of the program is one of the things under test.
 */
export function fakeClaude(dir: string, script: Script) {
  const file = path.join(dir, 'fake-claude');
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(script));
  // Without an extension, so the SDK runs it as it runs the real one. Not a shell script, because a shell adds
  // variables of its own.
  const program = `import(${JSON.stringify(import.meta.url)}).then((fake) => fake.run(__dirname));`;
  fs.writeFileSync(file, `#!${process.execPath}\n${program}\n`, { mode: 0o755 });
  return {
    path: file,
    launches(): Launch[] {
      const seen = path.join(dir, 'seen.jsonl');
      const launches: Launch[] = [];
      for (const line of fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trimEnd().split('\n') : []) {
        const entry = JSON.parse(line);
        // Several launches may write at the same time: a message says whose it is.
        if (entry.message) launches.find(({ pid }) => pid === entry.of)!.messages.push(entry.message);
        else launches.push({ ...entry, messages: [] });
      }
      return launches;
    },
    /** Resolves when a script that hangs has the prompt. Ask before the launch. */
    hanging: () =>
      new Promise<void>((resolve) => {
        // Not persistent: if the launch never comes, its test ends and fails.
        const watcher = fs.watch(dir, { persistent: false }, () => {
          if (!fs.existsSync(path.join(dir, 'hanging'))) return;
          watcher.close();
          resolve();
        });
      }),
    /** Whether the input of a script that hangs has ended: the first thing the SDK does to end it. */
    ended: () => fs.existsSync(path.join(dir, 'ended')),
  };
}

/** The program itself. */
export function run(dir: string): void {
  const given: Script = JSON.parse(fs.readFileSync(path.join(dir, 'script.json'), 'utf8'));
  const script = given.in?.[path.basename(process.cwd())] ?? given;
  const seen = path.join(dir, 'seen.jsonl');
  const note = (entry: object) => fs.appendFileSync(seen, `${JSON.stringify(entry)}\n`);
  // As Claude Code writes a line: the SDK splits them with readline, which also breaks at U+2028 and U+2029, and Claude
  // Code escapes both (its safeStringify, in the binary of the installed version).
  const lined = (text: string) => `${text.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}\n`;
  const send = (message: object) => process.stdout.write(lined(JSON.stringify(message)));
  const args = process.argv.slice(2);
  const flag = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const ids = { uuid: '00000000-0000-4000-8000-000000000001', session_id: '00000000-0000-4000-8000-000000000002' } as const;

  note({ pid: process.pid, args, env: process.env, cwd: process.cwd(), files: fs.readdirSync('.', { recursive: true }).sort() });
  for (const [name, target] of Object.entries(script.links ?? {})) fs.symlinkSync(target, name);
  if (script.hang) {
    process.on('SIGTERM', () => {});
    process.stdin.on('end', () => fs.writeFileSync(path.join(dir, 'ended'), ''));
    // A minute and not for ever: a test that fails must not leave it behind.
    setTimeout(() => process.exit(), 60_000);
  }
  // The same for a wait for other launches that never come; when they come, it does not keep the program alive.
  if (script.together) setTimeout(() => process.exit(), 60_000).unref();

  // One request of Claude Code to whoever launched it. It waits for the answer before the next one.
  let asked = 0;
  let answered = () => {};
  function ask(request: SDKControlRequest['request'], args = ''): Promise<void> {
    asked += 1;
    const message: SDKControlRequest = { type: 'control_request', request_id: `request-${asked}`, request };
    // The arguments go in as they were written: 1e999 is a number in JSON, and it would be a null after reading it and
    // writing it again.
    process.stdout.write(lined(JSON.stringify(message).replace('"ARGUMENTS"', () => args)));
    return new Promise((resolve) => (answered = resolve));
  }

  // To the server `brain`, which lives in the SDK. There is no handshake before it: the first message already brought
  // the answers to it (`sdkMcpServerManifests`).
  function askBrain(method: string, tool?: string, args?: string): Promise<void> {
    const params = tool === undefined ? {} : { name: tool, arguments: 'ARGUMENTS' };
    const message = { jsonrpc: '2.0' as const, id: asked + 1, method, params };
    return ask({ subtype: 'mcp_message', server_name: 'brain', message }, args);
  }

  // To the hook. The SDK said in the first message by which name it answers.
  let hook = '';
  function askHook(tool: string, input: unknown): Promise<void> {
    const use: PreToolUseHookInput = {
      hook_event_name: 'PreToolUse',
      session_id: ids.session_id,
      transcript_path: '',
      cwd: process.cwd(),
      tool_name: tool,
      tool_input: input,
      tool_use_id: `use-${asked + 1}`,
    };
    call(use.tool_use_id, tool, input);
    return ask({ subtype: 'hook_callback', callback_id: hook, input: use, tool_use_id: use.tool_use_id });
  }

  /** The message of the model that calls a tool. */
  function call(id: string, name: string, input: unknown): void {
    const message: Pick<SDKAssistantMessage, 'type' | 'parent_tool_use_id'> & { message: object } = {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
      parent_tool_use_id: null,
    };
    send({ ...message, ...ids });
  }

  function receive(message: Message): void {
    note({ of: process.pid, message });
    if (message.type === 'control_response') answered();
    if (message.type === 'control_request' && message.request.subtype === 'initialize') {
      hook = message.request.hooks?.PreToolUse[0].hookCallbackIds[0];
      const response: SDKControlInitializeResponse = {
        commands: [],
        agents: [],
        output_style: 'default',
        available_output_styles: ['default'],
        models: [],
        account: script.account ?? {},
        hooks_applied: true,
        hook_on_failure_supported: true,
      };
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
    }
    if (message.type === 'control_request' && message.request.subtype === 'mcp_status') {
      const mcpServers = script.servers ?? [{ name: 'brain', status: 'pending', source: 'sdk' }];
      const response = typeof mcpServers === 'string' ? { subtype: 'error', error: mcpServers } : { subtype: 'success', response: { mcpServers } };
      send({ type: 'control_response', response: { ...response, request_id: message.request_id } });
    }
    if (message.type === 'user') void turn();
  }

  async function turn(): Promise<void> {
    process.exitCode = script.exitCode ?? 0;
    if (script.stderr) process.stderr.write(script.stderr);
    if (script.stdout) process.stdout.write(script.stdout);
    else {
      const init: SDKSystemMessage = {
        type: 'system',
        subtype: 'init',
        apiKeySource: 'none',
        claude_code_version: '2.1.337',
        cwd: process.cwd(),
        // The last one is its own: the answer with a schema goes through it.
        tools: ['mcp__brain__read_episodes', 'mcp__brain__read_structure', 'StructuredOutput'],
        mcp_servers: [{ name: 'brain', status: 'connected', source: 'sdk' }],
        model: flag('model') ?? '',
        permissionMode: flag('permission-mode') as SDKSystemMessage['permissionMode'],
        slash_commands: [],
        output_style: 'default',
        skills: [],
        plugins: [],
        ...ids,
        ...script.start,
      };
      send(init);
    }
    const [here, home] = [process.cwd(), process.env.HOME ?? ''].map((dir) => JSON.stringify(dir).slice(1, -1));
    for (const [tool, input] of script.uses ?? []) await askHook(tool, JSON.parse(JSON.stringify(input).replaceAll('$CWD', here).replaceAll('$HOME', home)));
    for (const [i, [tool, input]] of (script.unknown ?? []).entries()) call(`unknown-${i}`, tool, input);
    if (script.reads) await askBrain('tools/list');
    for (const [tool, args] of script.reads ?? []) await askBrain('tools/call', tool, args);
    if (script.hang) return fs.writeFileSync(path.join(dir, 'hanging'), '');
    while (script.together && fs.readFileSync(seen, 'utf8').split('\n').filter((line) => line.startsWith('{"pid":')).length < script.together) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Without a result it is done. With one, the SDK closes its input, and that ends it.
    if (!script.result) return void process.stdin.destroy();
    const success: SDKResultMessage = {
      type: 'result',
      subtype: 'success',
      duration_ms: 1,
      duration_api_ms: 1,
      is_error: false,
      num_turns: 1,
      result: '',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: {
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        fallback_credit: null,
        inference_geo: '',
        input_tokens: 0,
        iterations: [],
        output_tokens: 0,
        output_tokens_details: { thinking_tokens: 0 },
        server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
        service_tier: 'standard',
        speed: 'standard',
      },
      modelUsage: {},
      permission_denials: [],
      ...ids,
    };
    send({ ...success, ...script.result });
  }

  // By hand and not with readline, which also splits at U+2028 and U+2029: both may come inside the text of an episode.
  let rest = '';
  process.stdin.setEncoding('utf8').on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop()!;
    for (const line of lines) receive(JSON.parse(line));
  });
}
