<p align="center">
  <img src="docs/header.svg" alt="Second Brain: one memory for all your AIs, kept on your own machine">
</p>

<p align="center">
  <img src="docs/icons/claudecode.svg" width="40" height="40" alt="Claude Code">&nbsp;&nbsp;
  <img src="docs/icons/claude.svg" width="40" height="40" alt="claude.ai and Claude Desktop">&nbsp;&nbsp;
  <img src="docs/icons/chatgpt.svg" width="40" height="40" alt="ChatGPT">
</p>

<p align="center">
  Claude Code, claude.ai, Claude Desktop and ChatGPT already share it.<br>
  macOS and Linux. Apache-2.0.
</p>

## What it is

You tell your AIs a lot: what you are building, what you decided and why, what you dropped. Each of them keeps its own slice, and none of them sees the rest.

Second Brain is one memory for all of them, and it lives on your machine.

- **Everything goes into a log that cannot be edited.** A note, a chat, a decision: each one is an episode, kept forever. A correction is a new episode, never an edit.
- **A graph is built from that log.** Your projects, the groups inside them and the leaves that hold what was said, each with the episodes it comes from. If the graph is lost, it is rebuilt from the log.
- **Your AIs read it and write to it through MCP.** Before they answer something about you, they ask the Brain. When something gets decided, they leave a note, with your own words quoted.
- **Its own agent keeps it in order.** It runs on your machine, on Claude Code and your own Claude plan. It reads what comes in, places it in the graph and answers your AIs' questions, citing what it used.

## How it works

```mermaid
flowchart TB
  subgraph ais["Your AIs"]
    cc["Claude Code"]
    cai["claude.ai and Claude Desktop"]
    gpt["ChatGPT"]
  end
  subgraph past["What you already said"]
    exp["Claude data export"]
    ses["Claude Code sessions"]
    chatmap["ChatGPT, on request"]
  end
  subgraph machine["Your machine"]
    mcp["MCP and API<br/>127.0.0.1:7420"]
    log[("Append-only log")]
    graph_db[("Graph of your projects")]
    agent["The Brain's agent<br/>on your Claude plan"]
  end
  cc <-- "ask, search, deposit" --> mcp
  cai <-- "through the tunnel" --> mcp
  gpt <-- "OAuth, through the tunnel" --> mcp
  past -- "the heavy sleep" --> log
  mcp --> log
  log -- "projector" --> graph_db
  graph_db --> mcp
  agent <-- "reads, then places" --> mcp
```

1. **Sources come in.** Your AIs connect live, through MCP. What you said before you had a Brain comes in through [the heavy sleep](#bring-in-what-you-already-said-the-heavy-sleep): your Claude data export, your Claude Code sessions and, when you ask for it, a map of your ChatGPT chats.
2. **The Brain puts it in order.** Every episode lands in the log. Its agent reads the new ones, and decides where each belongs. The projector turns the log into the graph, with no model in between.
3. **Your AIs read and deposit.** They search the graph, ask the Brain in plain words and leave notes. Each one has its own token, so the Brain always knows who said what.

## Sources

**Active** sources are AIs that ask the Brain and leave notes in it. **Passive** sources are read by the Brain itself, while it sleeps.

| | Source | How it connects | Status |
|:-:|---|---|---|
| <img src="docs/icons/claudecode.svg" width="28" height="28" alt="Claude Code"> | **Claude Code** | MCP on `127.0.0.1`, set up by `npm run setup`. Your past sessions are read from `~/.claude/projects`. | Connected |
| <img src="docs/icons/claude.svg" width="28" height="28" alt="claude.ai"> | **claude.ai** | A custom connector through the tunnel, with its own token. Your past chats come from your data export. | Connected |
| <img src="docs/icons/claude.svg" width="28" height="28" alt="Claude Desktop"> | **Claude Desktop** | The same connector as claude.ai. A daily scheduled task picks up what nobody deposited. | Connected |
| <img src="docs/icons/chatgpt.svg" width="28" height="28" alt="ChatGPT"> | **ChatGPT** | A connector with OAuth through the tunnel, approved on your machine. A daily scheduled task, and a map of your chats when you ask for it. | Connected |

### On the way

These are planned. **None of them works yet.**

| | Source | Kind | Status |
|:-:|---|---|---|
| <img src="docs/icons/notion.svg" width="28" height="28" alt="Notion"> | **Notion** | Passive | On the way |
| <img src="docs/icons/jira.svg" width="28" height="28" alt="Jira"> | **Jira** | Passive | On the way |
| <img src="docs/icons/obsidian.svg" width="28" height="28" alt="Obsidian"> | **Obsidian** | Passive | On the way |
| <img src="docs/icons/grok.svg" width="28" height="28" alt="Grok"> | **Grok** | Active | On the way |
| <img src="docs/icons/googlecalendar.svg" width="28" height="28" alt="Google Calendar"> | **Google Calendar** | Passive | On the way |
| <img src="docs/icons/gmail.svg" width="28" height="28" alt="Gmail"> | **Gmail** | Passive | On the way |

Until then, the heavy sleep can already ask your claude.ai connectors, such as Notion or Gmail, for a read-only map of what they hold. You choose which of their tools it may use.

## Install

**You need:**

- macOS or Linux. macOS is where it runs every day. On Linux, only the test suite has run so far, in a container.
- [Node.js](https://nodejs.org) 26 or later. It runs the TypeScript as it is, with no build step.
- [Docker](https://docs.docker.com/get-docker/), running, with `docker compose`.
- [Claude Code](https://code.claude.com/docs), signed in with your Claude plan. The Brain's agent runs on it. It does not use an API key: with `ANTHROPIC_API_KEY` set, the agent will not start.
- For claude.ai and ChatGPT, [Tailscale](https://tailscale.com). For the ChatGPT map and its scheduled task, Google Chrome with the Claude extension, signed in to ChatGPT.

**Then:**

```bash
git clone https://github.com/elmayii/second-brain.git
cd second-brain
npm ci
npm run setup
```

`npm run setup` asks before each step that writes something. `npm run setup -- --yes` says yes to all of them but the last one. In order, it:

1. **checks** Node, Docker and Claude Code. If something is missing, it tells you what and where to get it, and stops without writing anything;
2. **stops if it finds an install already**, and writes nothing. It never touches a compose project, data or tokens that exist;
3. creates the agents' folder, `~/.second-brain-agent`, and a password for the Neo4j Browser in `.env`, both readable only by you;
4. **starts the Brain** with `docker compose up -d --build --wait`, and waits until it answers. The first time, Docker downloads Neo4j, some 340 MB;
5. creates the tokens of the agents `brain` and `extractor`, each one in its own file;
6. **connects Claude Code:** a token for `claude-code`, and `claude mcp add --scope user second-brain`. That token goes only to Claude Code: it is neither saved nor shown;
7. offers to keep the local web and the worker always on, with launchd on macOS or `systemd --user` on Linux. The answer is no unless you type `y`. It writes the two files and gives you the commands that load them. It never loads them itself.

**Check it:**

```bash
curl http://127.0.0.1:7420/api/health    # {"ok":true}
claude mcp list                          # second-brain, connected
```

**Open the local web.** It walks you through the rest in five steps: the engine, the browser, your sources, their order and the first heavy sleep.

```bash
export SECOND_BRAIN_CLAUDE_PATH="$(command -v claude)"   # an absolute path
unset ANTHROPIC_API_KEY
node src/web.ts
```

It prints a link, `http://127.0.0.1:7421/?key=<key>`, with a new key on every start, and opens it in your browser. **The local web is in Spanish for now.** Everything else, this guide, the command line and what your AIs read from the Brain, is in English.

## Connect your AIs

### Claude Code

`npm run setup` already did it. By hand, with the Brain running:

```bash
docker compose exec brain node src/cli.ts token create claude-code   # shown once: keep it
claude mcp add --scope user --transport http second-brain http://127.0.0.1:7420/mcp \
  --header "Authorization: Bearer <token>"
claude mcp list
```

Try it in any session: *"What do I know about \<a project of yours\>?"*, and once something is settled, *"Deposit this."*

### Open the Brain to the internet

claude.ai and ChatGPT live in the cloud, so they need to reach your Brain over HTTPS. [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel) gives it a public address and publishes **only the `/mcp` path**. Behind it there is a second gate: with `SECOND_BRAIN_PUBLIC_HOST` set, the Brain answers nothing else under that name.

1. Install Tailscale, sign in, and check that the `tailscale` command works in your terminal.
2. Open the tunnel, only for `/mcp`:

   ```bash
   tailscale funnel --bg --https=443 --set-path=/mcp http://127.0.0.1:7420/mcp
   tailscale funnel status   # your address: https://<machine>.<tailnet>.ts.net/mcp
   ```

   The first time, it gives you a link to turn on HTTPS and Funnel in your tailnet. `--bg` keeps it on until you turn it off, across restarts too.
3. Tell the Brain its public name, with no `https://` and no `/mcp`, and restart it:

   ```bash
   echo 'SECOND_BRAIN_PUBLIC_HOST=<machine>.<tailnet>.ts.net' >> .env
   docker compose up -d
   curl -s -o /dev/null -w '%{http_code}\n' https://<machine>.<tailnet>.ts.net/mcp          # 401: the Brain asks for a token
   curl -s -o /dev/null -w '%{http_code}\n' https://<machine>.<tailnet>.ts.net/api/health   # 404: nothing else is there
   ```

   If the first one says 404, the tunnel does not take `/mcp` to `/mcp`: check step 2 with `tailscale funnel status`.

### claude.ai and Claude Desktop

One connector serves claude.ai on the web, Claude Desktop and the mobile apps. You need [the tunnel](#open-the-brain-to-the-internet) first.

1. Make its token, once, and keep it: `docker compose exec brain node src/cli.ts token create claude-ai`.
2. In claude.ai, go to **Settings → Connectors**, then **Add custom connector**:
   - the URL is `https://<machine>.<tailnet>.ts.net/mcp`;
   - under **Sign-in method**, choose **API key**, paste the token, and set **Send as** to **Authorization: Bearer**.

   On the free plan there is room for one custom connector.
3. Try it in a chat: *"What do I know about \<a project of yours\>?"*. claude.ai waits for a tool up to 240 seconds, and `ask` answers well before that when [the worker](#the-worker) is on.

### ChatGPT

ChatGPT connects with OAuth or with nothing at all, and with nothing at all anyone who found the address could read and write your whole Brain. So ChatGPT registers itself, asks for your permission, and **you approve it on your own machine**: the page ChatGPT opens has no button to approve. Once you say yes, ChatGPT gets a Brain token like any other, for the agent `chatgpt`.

You need steps 1 to 3 of [the tunnel](#open-the-brain-to-the-internet) first. Then:

1. **Open the four OAuth paths too.** Under its public name, the Brain answers only `/mcp` and these:

   ```bash
   for p in /.well-known /register /authorize /token; do
     tailscale funnel --bg --https=443 --set-path=$p http://127.0.0.1:7420$p
   done
   curl -s https://<machine>.<tailnet>.ts.net/.well-known/oauth-authorization-server   # a JSON with "issuer"
   ```

2. **Add the connector.** In ChatGPT, under **Settings → Apps & Connectors**, create one with the URL `https://<machine>.<tailnet>.ts.net/mcp` and **OAuth** as its authentication. There is nothing to copy: ChatGPT registers itself.
3. **Approve it.** ChatGPT opens a page that asks you to approve it in your Brain. Leave it open, and within 10 minutes open [the local web](#the-local-web-and-the-3d-atlas). In the «Tus IA» (*your AIs*) section, under «Conexiones pendientes» (*pending connections*), ChatGPT shows up with the domain it will return to, `chatgpt.com`. Approve it only if you have just connected it yourself. The ChatGPT page carries on by itself.

<details>
<summary>Approve it from the terminal instead</summary>

```bash
docker compose exec brain node src/cli.ts oauth list                    # the id, the client, its domain and the time
docker compose exec brain node src/cli.ts oauth approve <id> [agent]    # chatgpt, unless you name another
docker compose exec brain node src/cli.ts oauth reject <id>
```

</details>

A request that nobody approves within 10 minutes, or that you reject, goes back to ChatGPT as denied. Each code works once, and only with the PKCE proof of whoever asked for it.

### Scheduled tasks

Once a day, a task in each app gathers what nobody deposited during the day. Both are set up from the «Tus IA» section of the local web, at the time you choose (23:00 by default).

- **Claude.** Press «Crear o actualizar la tarea de Claude». The web shows a text and copies it. Paste it into a Cowork session in Claude Desktop: it creates the scheduled task `second-brain` with the app's own tools, or changes only what is different. Each run calls `my_deposits`, looks for what came after it for each project and chat, and deposits one note per topic.
- **ChatGPT.** Press «Crear o actualizar la tarea de ChatGPT». The extraction engine opens `chatgpt.com` in your Chrome and asks ChatGPT to create the task «Second Brain» at that time, or to change only what is different. The page shows what ChatGPT says it did. From the terminal: `node src/extract.ts chatgpt-task 23:00`.

Not confirmed yet: whether ChatGPT lets a scheduled task call `deposit` on its own, or pauses it for you.

### Ask and deposit at the end of every answer

Optional, and worth it: the Brain learns a decision the moment it is made, not at night.

**ChatGPT and Claude.** Paste these two paragraphs into your ChatGPT custom instructions, and into your personal instructions in Claude's Settings:

```text
Second Brain (connector): it is my memory, shared by ChatGPT, Claude and Claude Code: what I have said and decided, ordered by project. When you need context about me, my projects or what I decided, and whenever you search the chat history, the memory or other projects, search the Second Brain too (search; for an open question, ask, and if it returns an id, get_answer). Say what you took from it.

Second Brain: before you end each answer, check whether something relevant was decided or changed (a new project, a new capability or scope in a project, a decision between options, a plan or a sprint, a change of status). If so, call my_deposits and then deposit from the Second Brain connector: one note per topic, with my words quoted, the project and a stable key. End with: Brain: saved "<title>". If nothing changed, do not mention it.
```

**Claude Code.** A `Stop` hook. Once per turn, before it ends, Claude Code checks what it just did and deposits what was decided. It adds one short step to each turn. It needs `jq`.

<details>
<summary>The hook, and how to register it</summary>

Save this as `~/.claude/hooks/second-brain-stop.sh`, and make it executable with `chmod +x ~/.claude/hooks/second-brain-stop.sh`:

```bash
#!/bin/bash
# Stop hook: once per turn, Claude Code checks what it just did and deposits in the Second Brain what was decided or changed.
PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
command -v jq >/dev/null || exit 0

input=$(cat)
# The second stop of the same turn comes after this hook's own step: let it end, or it never would.
[ "$(printf '%s' "$input" | jq -r '.stop_hook_active // false')" = "true" ] && exit 0

reason=$(cat <<'EOF'
Second Brain, closing step. Look only at this turn: was something relevant decided or changed? It counts: a new project; a new capability or a change of scope in a project; a decision between options; a plan or a sprint scheduled; a change of status (done, dropped, blocked). Questions, explanations and code changes without a decision do not count.
- If there is nothing: end with one line, "Brain: nothing new", without calling any tool.
- If there is: call mcp__second-brain__my_deposits and then mcp__second-brain__deposit, one note per topic, only with what you have not deposited yet. Each note: what happened and what was decided, with the user's words quoted; the project as its scope; coveredFrom and coveredUntil; a stable key "<project>:<YYYY-MM-DD>:<topic>". End with one line: Brain: saved "<title>".
- If the Second Brain does not answer, say so in one line and end.
EOF
)
jq -n --arg reason "$reason" '{decision: "block", reason: $reason}'
```

Then add it to the `hooks` of `~/.claude/settings.json`, next to any you already have:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "~/.claude/hooks/second-brain-stop.sh", "timeout": 10 }
        ]
      }
    ]
  }
}
```

To turn it off, disable it in `/hooks`, or remove it from `settings.json`.

</details>

### Disconnect a source

Revoke its token. It stops working on the next request, with no restart:

```bash
docker compose exec brain node src/cli.ts token list           # the id of each token, never the token
docker compose exec brain node src/cli.ts token revoke <id>
tailscale funnel --https=443 --set-path=/mcp off               # and close the tunnel, if nothing else uses it
```

## Use it

### The local web and the 3D Atlas

`node src/web.ts` serves the app of your Brain on `127.0.0.1:7421`. Its five steps check the engine, find your sources, let you review the chats that may carry credentials, order your sources, and launch the heavy sleep and show how it goes. The «Tus IA» section holds the scheduled tasks and the pending connections.

Its **3D Atlas** draws your Brain: each group is a sphere of points holding its nodes, each project has its colour, and at the centre of a group shines its sun: the central idea the Brain wrote for it. Drag to turn it, click to go in, and read any node with the episodes it comes from.

### The worker

The Brain's agent, always at work: it answers the questions your AIs ask, orders what comes into the log every few minutes, and rewrites the central idea of each group it touched once a day. Its model can only read; the code writes, after checking that every quote is really in the episode and every link leads to a node.

Start it from the web, keep it always on with step 7 of `npm run setup`, or by hand:

```bash
read -r SECOND_BRAIN_AGENT_TOKEN < ~/.second-brain-agent/brain.token
export SECOND_BRAIN_AGENT_TOKEN
export SECOND_BRAIN_CLAUDE_PATH="$(command -v claude)"
node src/worker.ts
```

It runs on your Claude plan. Its settings, such as a daily budget, live in `~/.second-brain-agent/worker.json`.

### Bring in what you already said: the heavy sleep

One command, launched by you, that goes through your sources one after another and orders your chats into projects. It reads your Claude data export (*Settings → Privacy → Export data* in claude.ai) and your Claude Code sessions, and asks your claude.ai connectors if you allowed it. It works in two passes, and you sit in between: it proposes your projects and stops; you review them in the web, and launch it again to order each one.

Launch it from step 5 of the web, or from the terminal:

```bash
node src/sleep.ts ~/Downloads/<your export>.zip
```

It keeps your machine awake while it runs, with `caffeinate` on macOS or `systemd-inhibit` on Linux. On a Mac with the lid closed it stops anyway: leave it plugged in, with the lid open. Run again, it carries on where it stopped. It spends your Claude plan, and it never asks ChatGPT on its own: the web has a button for that.

### The MCP tools

Every tool has its twin in the HTTP API, with the same token.

| Tool | What it does | HTTP |
|---|---|---|
| `ask` | Asks the Brain in plain words. Its agent answers, citing the nodes it used | `POST /api/questions` |
| `get_answer` | Picks up an answer that took longer than the wait | `GET /api/questions/<id>` |
| `search` | Finds the nodes whose name, idea or text fit best, with their path | `GET /api/search` |
| `read_structure` | Reads the structure of the graph, whole or from one node | `GET /api/structure` |
| `read_episodes` | Reads the log | `GET /api/episodes` |
| `deposit` | Leaves a note. A repeated or near-identical one is not written twice | `POST /api/deposits` |
| `my_deposits` | Says which notes this source already left, and up to when | `GET /api/deposits/mine` |
| `write_event` | Writes any event to the log | `POST /api/episodes` |

When it connects, every AI also gets the Brain's instructions: ask before answering about you, deposit what was decided, one topic per note, and never a whole conversation.

## Privacy and security

- **It all lives on your machine.** The log is a SQLite file in a Docker volume. The Brain listens only on `127.0.0.1`, and Neo4j publishes no port at all.
- **Nobody reaches it from outside unless you open the tunnel.** The tunnel publishes only `/mcp`, plus the four OAuth paths if you connect ChatGPT. Under its public name, every other path is a 404, whatever the tunnel lets through.
- **One token per agent.** It is shown once and only its hash is stored. A revoked token stops working on the next request. The agent comes from the token, never from what the request says.
- **The log cannot be edited or deleted.** Database triggers refuse every `UPDATE` and `DELETE`. Nothing is ever rewritten: a correction is a new episode.
- **No model in the way of reading or writing.** The Brain itself never calls a model. Its agent is a client like any other, and its model can only read.
- **What the agent orders goes to Claude.** It runs Claude Code on your own plan, so the episodes it works on are sent to Claude, as any chat with Claude would be. It never uses an API key.
- **Keys stay out.** Before anything extracted is written, whatever has the shape of a key or a password is replaced with `[removed]`. A chat that may carry credentials waits for your review, because what enters the log never leaves it.
- **The local web is yours alone.** It listens on `127.0.0.1` only, asks for the key of its link, refuses other origins and loads nothing from outside.

## Good to know

| Variable | Default | What it sets |
|---|---|---|
| `SECOND_BRAIN_PORT` | `7420` | The port of the Brain, on `127.0.0.1` |
| `SECOND_BRAIN_PUBLIC_HOST` | none | The name of the Brain behind the tunnel |
| `SECOND_BRAIN_AGENT_HOME` | `~/.second-brain-agent` | The agents' folder: their tokens, their settings and their log |
| `SECOND_BRAIN_CLAUDE_PATH` | none | The absolute path of Claude Code, for the agent, the worker and the web |
| `SECOND_BRAIN_WEB_PORT` | `7421` | The port of the local web |
| `SECOND_BRAIN_AGENT_MODEL` | `claude-opus-5-5` | The model of the Brain's agent |

- **Your data** is in the Docker volume `second-brain_brain-data`. It survives `docker compose down`, rebuilds and new containers.
- **`docker compose down -v` deletes the log and every token, for good.** So does removing that volume.
- **The graph is disposable.** It lives in `second-brain_neo4j-data`, and the Brain rebuilds it from the log on its own if you remove it.

## What it does not do yet

- **The local web speaks Spanish.** The rest is in English.
- **Linux is untested on a real machine.** The test suite passes there, in a container, and `npm run setup` knows `systemd`. macOS is where it runs every day.
- **The sources on the way do not work yet:** Notion, Jira, Obsidian, Grok, Google Calendar and Gmail.
- **It needs a Claude plan.** The Brain's agent runs on Claude Code with your plan, and does not take an API key.
- **The ChatGPT map and its scheduled task need Google Chrome** with the Claude extension, signed in to ChatGPT.

## Development

```bash
npm run typecheck
npm test
npm run test:docker    # needs Docker running; about three minutes
```

The tests start the real process on a free port, in a temporary folder. They never use port 7420 or your data, and a fake Claude Code stands in for the real one: no test opens a browser or spends your plan. `npm run test:docker` runs the same checks against the real containers, in a compose project of its own that it removes when it ends.

## License

[Apache-2.0](LICENSE).

The logos are trademarks of their owners, and are here only to name each source. They come from [Simple Icons](https://simpleicons.org) 16.41.0 (CC0). Simple Icons has no logo for ChatGPT or Grok, so those two are a neutral tile with their name.
