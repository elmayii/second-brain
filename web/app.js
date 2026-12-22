// The page of the onboarding and of the heavy sleep. It talks only to its own server, with the cookie that the link of
// the command left. It never gets a token or a path of the user.

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const out = (name) => $(`[data-out="${name}"]`);

// ChatGPT is not a source of the sleep: it is asked from its button, in the step 3 (2026-12-19).
const ASLEEP = ['claude', 'claude-code-sessions', 'claude-code'];
const NAMES = { chatgpt: 'ChatGPT', claude: 'Chats with Claude', 'claude-code-sessions': 'Claude Code sessions', 'claude-code': 'claude.ai connectors' };
const MADE = { created: 'created', exists: 'already there', failed: 'failed' };
const OUTCOMES = { wrote: 'written', done: 'already done before', already: 'already in the log', skipped: 'skipped', failed: 'failed', off: 'removed' };
const ENDINGS = { consumed: 'it ordered everything it had', 'waiting-projects': 'it waits for you to review your projects', 'method-failed': 'it failed to order your projects', 'max-time': 'it reached its time limit' };
const PHASES = { projects: 'proposes your projects', read: 'reads the chats', tree: 'orders the tree', reports: 'writes the reports', suns: 'writes the suns', relations: 'looks for relations between projects' };

async function api(method, where, body, type = 'application/json') {
  const answer = await fetch(where, {
    method,
    headers: body === undefined ? {} : { 'content-type': type },
    body: body === undefined ? undefined : type === 'application/json' ? JSON.stringify(body) : body,
  });
  const json = await answer.json().catch(() => ({}));
  if (!answer.ok) throw new Error(json.error ?? `HTTP ${answer.status}`);
  return json;
}
const get = (where) => api('GET', where);
const post = (where, body = {}) => api('POST', where, body);

function show(element, text, kind = '') {
  element.textContent = text;
  element.className = kind;
}

function button(text, title, click, disabled = false) {
  const element = document.createElement('button');
  Object.assign(element, { type: 'button', className: 'btn', textContent: text, title, disabled });
  element.addEventListener('click', click);
  return element;
}

// The steps: each one shows what it is going to do, and does nothing until it is accepted, after the ones before it.
let accepted = [];
let shown; // the last sleep that ended, when its projects were loaded
function render() {
  $$('[data-step]').forEach((step, i) => {
    const done = accepted.includes(step.dataset.step);
    step.classList.toggle('accepted', done);
    step.classList.toggle('locked', i > accepted.length);
    $('[data-accept]', step).hidden = done;
    $('[data-accept]', step).disabled = i > accepted.length;
    $('[data-body]', step).hidden = !done;
  });
}
for (const button of $$('[data-accept]')) {
  button.addEventListener('click', async () => {
    try {
      ({ accepted } = await post('/api/onboarding', { step: button.closest('[data-step]').dataset.step }));
      render();
      refresh();
    } catch (error) {
      alert(error.message);
    }
  });
}

// What the step 5 says before it is accepted: the prompts, the sources that go and their order.
let order = [];
async function refresh() {
  const [extraction, found] = await Promise.all([get('/api/extraction'), get('/api/sessions')]);
  order = extraction.order.filter((name) => ASLEEP.includes(name));
  $('[data-prompt="chats"]').textContent = extraction.prompts.chats;
  $('[data-prompt="connectors"]').textContent = extraction.prompts.connectors;
  show(out('zips'), extraction.zips ? `(${extraction.zips} ZIP ready)` : '');
  const notes = {
    claude: extraction.zips ? ` (${extraction.zips} ZIP)` : ' (no ZIP: skipped)',
    'claude-code-sessions': found.count ? ` (${found.count})` : ' (skipped)',
    'claude-code': extraction.connectors ? '' : ' (no connector checked: skipped)',
  };
  const off = ASLEEP.filter((name) => !order.includes(name)).map((name) => NAMES[name]);
  show(out('going'), `Going, in this order: ${order.map((name, i) => `${i + 1}. ${NAMES[name]}${notes[name]}`).join(' · ')}${off.length ? `. Not going: ${off.join(', ')}` : ''}`);
  drawOrder();
}

/** The two buttons that take the one at `i` up or down in its list. */
function movers(all, i, draw) {
  const move = (by, text, title) =>
    button(
      text,
      title,
      () => {
        [all[i], all[i + by]] = [all[i + by], all[i]];
        draw();
      },
      i + by < 0 || i + by >= all.length,
    );
  return [move(-1, '↑', 'Earlier'), ' ', move(1, '↓', 'Later')];
}

function drawOrder() {
  const list = $('[data-order]');
  list.replaceChildren(
    ...order.map((name, i) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = NAMES[name];
      const remove = button(
        'Remove',
        'The sleep does not ask it',
        () => {
          order.splice(i, 1);
          drawOrder();
        },
        order.length === 1,
      );
      item.append(label, ...movers(order, i, drawOrder), ' ', remove);
      return item;
    }),
  );
  $('[data-off]').replaceChildren(
    ...ASLEEP.filter((name) => !order.includes(name))
      .map((name) =>
        button(`Add ${NAMES[name]}`, 'The sleep asks it again', () => {
          order.push(name);
          drawOrder();
        }),
      ),
  );
}

// The connectors, as Claude Code lists them: only the tools that read can be marked.
function drawConnectors(connectors) {
  const box = $('[data-connectors]');
  box.replaceChildren(
    ...connectors.map(({ name, tools }) => {
      const group = document.createElement('fieldset');
      group.className = 'connector';
      const legend = document.createElement('legend');
      legend.textContent = name;
      group.append(
        legend,
        ...tools.map((tool) => {
          const label = document.createElement('label');
          const box = document.createElement('input');
          Object.assign(box, { type: 'checkbox', value: tool.name, disabled: !tool.reads });
          label.className = tool.reads ? '' : 'off';
          label.append(box, tool.name.replace(/^mcp__claude_ai_[^_].*?__/, ''));
          if (!tool.reads) label.title = 'By its name it does not read: it cannot be checked';
          return label;
        }),
      );
      return group;
    }),
  );
  $('[data-save-connectors]').hidden = connectors.length === 0;
}

// The chats that may hold credentials, by source: each one is out until the user says it is not.
function drawChats(chats) {
  $('[data-chats]').replaceChildren(
    ...chats.map(({ source, id, last, title, at, keys, mentions, verdict }) => {
      const label = document.createElement('label');
      const box = document.createElement('input');
      Object.assign(box, { type: 'checkbox', checked: verdict !== 'in' });
      Object.assign(box.dataset, { id, last });
      const text = document.createElement('span');
      text.textContent = `${title} · ${NAMES[source]}, ${new Date(at).toLocaleDateString('en')} · ${keys} keys removed, ${mentions} mentions${verdict === 'waiting' ? ' · not reviewed' : ''}`;
      label.append(box, 'out', text);
      return label;
    }),
  );
  $('[data-save-chats]').hidden = chats.length === 0;
}

// The projects that the method proposed, as they are on the page: the user changes them here, and nothing is saved until
// they are approved.
let list = null;
async function loadProjects() {
  const r = await get('/api/projects');
  list = r.ok ? r.list : null;
  drawProjects();
  if (!r.ok) return [r.reason, 'bad'];
  if (!list) return ['None yet: the first sleep proposes them', 'muted'];
  return list.approved ? [`${list.projects.length} projects, approved`, 'good'] : [`${list.projects.length} projects wait for your review`, 'warn'];
}

function choose(label, options, pick) {
  const element = document.createElement('select');
  element.setAttribute('aria-label', label);
  element.append(new Option(label, ''), ...options.map(([value, text]) => new Option(text, value)));
  element.addEventListener('change', () => {
    pick(Number(element.value));
    drawProjects();
  });
  return element;
}

const NONE = -1;
const count = (chats) => `${chats.length} ${chats.length === 1 ? 'chat' : 'chats'}`;
function drawProjects() {
  $('[data-save-projects]').hidden = !list;
  if (!list) return $('[data-projects]').replaceChildren();
  const { projects, titles } = list;
  const others = (i) => projects.flatMap(({ name }, j) => (j === i ? [] : [[j, name]]));
  // A chat that is left without a project goes to the ones of none.
  const all = [...new Set([...projects.flatMap(({ chats }) => chats), ...list.none])];
  const settle = () => {
    const placed = new Set(projects.flatMap(({ chats }) => chats));
    list.none = all.filter((chat) => !placed.has(chat));
  };
  const give = (to, chats) => (projects[to].chats = [...new Set([...projects[to].chats, ...chats])]);
  const chatsOf = (chats, i) => {
    const rows = document.createElement('ul');
    rows.append(
      ...chats.map((chat) => {
        const row = document.createElement('li');
        const title = document.createElement('span');
        title.textContent = titles[chat] ?? chat;
        const to = choose('Move to…', i === NONE ? others(i) : [...others(i), [NONE, 'No project']], (j) => {
          if (i !== NONE) projects[i].chats = chats.filter((other) => other !== chat);
          if (j !== NONE) give(j, [chat]);
          settle();
        });
        row.append(title, to);
        return row;
      }),
    );
    return rows;
  };
  const group = (key, text, ...inside) => {
    const details = document.createElement('details');
    details.open = opened.has(key);
    details.addEventListener('toggle', () => (details.open ? opened.add(key) : opened.delete(key)));
    const summary = document.createElement('summary');
    summary.textContent = text;
    details.append(summary, ...inside);
    return details;
  };
  $('[data-projects]').replaceChildren(
    ...projects.map((project, i) => {
      const box = document.createElement('fieldset');
      const name = document.createElement('input');
      Object.assign(name, { type: 'text', value: project.name, maxLength: 200 });
      name.setAttribute('aria-label', 'Name of the project');
      // On change, and not on each key: drawing again would take the focus away.
      name.addEventListener('change', () => {
        project.name = name.value.trim() || project.name;
        drawProjects();
      });
      const kind = document.createElement('label');
      const real = document.createElement('input');
      Object.assign(real, { type: 'checkbox', checked: project.project });
      real.addEventListener('change', () => (project.project = real.checked));
      kind.append(real, 'It is a project');
      kind.title = 'With aspects: technical side, tasks, documentation… Unchecked, it is a list: paperwork, learning, personal life';
      const row = document.createElement('div');
      row.className = 'row';
      row.append(
        name,
        kind,
        ...movers(projects, i, drawProjects),
        choose('Join with…', others(i), (j) => {
          give(j, project.chats);
          projects.splice(i, 1);
        }),
        button('Remove', 'Its chats that are in no other project are left with none', () => {
          projects.splice(i, 1);
          settle();
          drawProjects();
        }),
      );
      box.append(row, group(project, count(project.chats), chatsOf(project.chats, i)));
      return box;
    }),
    group(NONE, `${count(list.none)} in no project`, chatsOf(list.none, NONE)),
  );
}
const opened = new Set();
$('[data-new-project]').addEventListener('click', () => {
  list.projects.push({ name: 'New project', project: true, chats: [] });
  drawProjects();
  $$('[data-projects] input[type="text"]').at(-1).select();
});

const actions = {
  async chatgpt() {
    await post('/api/chatgpt');
    pollChatgpt();
    return ['Asking in your Chrome. It takes a few minutes', 'good'];
  },
  async claudeTask() {
    const { text } = await get(`/api/tasks/claude?at=${encodeURIComponent($('[data-task="claude"]').value)}`);
    const shown = out('claudeTaskText');
    shown.textContent = text;
    shown.hidden = false;
    await navigator.clipboard.writeText(text);
    return ['Copied: paste it into Cowork, in Claude Desktop', 'good'];
  },
  async chatgptTask() {
    await post('/api/tasks/chatgpt', { at: $('[data-task="chatgpt"]').value });
    pollChatgptTask();
    return ['Asking ChatGPT for it in your Chrome. It takes a few minutes', 'good'];
  },
  async workerStart() {
    await post('/api/worker', { action: 'start' });
    return ['Started', 'good'];
  },
  async workerStop() {
    await post('/api/worker', { action: 'stop' });
    return ['Stopped', 'good'];
  },
  async workerConfig() {
    const value = (name) => $(`[data-worker="${name}"]`).value;
    const budget = value('dailyBudgetUsd');
    const { config } = await post('/api/worker/config', {
      concurrency: Number(value('concurrency')),
      notesEveryMinutes: Number(value('notesEveryMinutes')),
      dailyBudgetUsd: budget === '' ? null : Number(budget),
    });
    return [`Saved: ${config.concurrency} at once, every ${config.notesEveryMinutes} min, ${config.dailyBudgetUsd === null ? 'no cap' : `a cap of ${config.dailyBudgetUsd} $`}`, 'good'];
  },
  projects: loadProjects,
  async approve() {
    const { projects, none } = list;
    const r = await post('/api/projects', { projects, none });
    if (!r.ok) return [r.reason, 'bad'];
    show(out('projects'), ...(await loadProjects()));
    return ['Approved. Launch the sleep again in step 5: it goes on from here, without asking the sources again', 'good'];
  },
  async engine() {
    const r = await post('/api/engine');
    return r.ok ? [`${r.engine}, with the session of your plan (${r.plan})`, 'good'] : [r.reason, 'bad'];
  },
  async tokens() {
    const r = await post('/api/tokens');
    const text = Object.entries(r).map(([agent, { made, code }]) => `${agent}: ${MADE[made]}${made === 'failed' ? ` (docker ended with ${code ?? 'an error'})` : ''}`);
    return [text.join(' · '), Object.values(r).some(({ made }) => made === 'failed') ? 'bad' : 'good'];
  },
  async brain() {
    const r = await get('/api/brain');
    const text = Object.entries(r).map(([agent, { ok, reason }]) => `${agent}: ${ok ? 'answers' : reason}`);
    return [text.join(' · '), Object.values(r).every(({ ok }) => ok) ? 'good' : 'bad'];
  },
  async browser() {
    const r = await post('/api/browser');
    if (!r.ok) return [r.reason, 'bad'];
    return r.session ? ['Chrome, the extension and your ChatGPT session are there', 'good'] : ['There is no ChatGPT session: sign in to chatgpt.com in your Chrome', 'bad'];
  },
  async sessions() {
    const r = await get('/api/sessions');
    return r.reason ? [r.reason, 'bad'] : [`${r.count} sessions`, 'good'];
  },
  async chats() {
    const r = await get('/api/chats');
    if (!r.ok) return [r.reason, 'bad'];
    drawChats(r.chats);
    const missing = r.reasons.map(({ source, reason }) => `${NAMES[source]}: ${reason}`);
    return [[r.chats.length ? `${r.chats.length} suspicious` : 'None suspicious', ...missing].join(' · '), missing.length ? 'warn' : ''];
  },
  async review() {
    const boxes = $$('[data-chats] input');
    const r = await post('/api/chats', { chats: Object.fromEntries(boxes.map(({ checked, dataset }) => [dataset.id, checked ? 'out' : dataset.last])) });
    if (!r.ok) return [r.reason, 'bad'];
    const out = boxes.filter(({ checked }) => checked).length;
    return [`Saved: ${out} out and ${boxes.length - out} in`, 'good'];
  },
  async probe() {
    const r = await post('/api/connectors/probe');
    if (!r.ok) return [r.reason, 'bad'];
    drawConnectors(r.connectors);
    return [r.connectors.length ? `${r.connectors.length} connectors` : 'There are no claude.ai connectors', ''];
  },
  async connectors() {
    const tools = $$('[data-connectors] input:checked').map(({ value }) => value);
    await post('/api/connectors', { tools });
    refresh();
    return [tools.length ? `Saved ${tools.length}` : 'None: the sleep skips the connectors', 'good'];
  },
  async priority() {
    await post('/api/priority', { order });
    refresh();
    return ['Saved', 'good'];
  },
  async sleep() {
    await post('/api/sleep');
    poll();
    return ['Launched', 'good'];
  },
  async doubts() {
    const r = await get('/api/doubts');
    if (!r.ok) return [r.reason, 'bad'];
    $('[data-doubts]').replaceChildren(
      ...r.doubts.map(({ name, episodes }) => {
        const item = document.createElement('li');
        item.textContent = `${name} · episodes ${episodes.join(', ')}`;
        return item;
      }),
    );
    return [r.doubts.length ? `${r.doubts.length} doubts` : 'There are no doubts', ''];
  },
};
for (const button of $$('[data-do]')) {
  button.addEventListener('click', async () => {
    const name = button.dataset.do;
    button.disabled = true;
    show(out(name), 'One moment…', 'muted');
    try {
      show(out(name), ...(await actions[name]()));
    } catch (error) {
      show(out(name), error.message, 'bad');
    } finally {
      button.disabled = false;
    }
  });
}

// The ZIPs of the export, dropped on the page, one after another. A file dropped anywhere else is not opened.
for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault());
const drop = $('[data-drop]');
drop.addEventListener('dragover', () => drop.classList.add('over'));
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', async (event) => {
  drop.classList.remove('over');
  const files = [...event.dataTransfer.files].filter(({ name }) => name.toLowerCase().endsWith('.zip'));
  if (files.length === 0) return show(out('zips'), '(ZIP only)', 'bad');
  try {
    for (const [i, file] of files.entries()) {
      show(out('zips'), `(uploading ${i + 1} of ${files.length}…)`, 'muted');
      await api('POST', '/api/uploads', file, 'application/zip');
    }
    refresh();
  } catch (error) {
    show(out('zips'), error.message, 'bad');
  }
});

// The sleep: where it goes, every 2 s. It is of the server, and closing the page does not stop it.
const time = (at) => new Date(at).toLocaleTimeString('en');
async function poll() {
  let progress;
  try {
    progress = await get('/api/sleep');
  } catch {
    return;
  }
  const { running, sleep, facts, slept, last, code } = progress;
  $('[data-sleep]').hidden = !sleep && !accepted.includes('extraction');
  if (!sleep) return show(out('state'), 'There is no sleep yet.', 'muted');
  const written = Object.keys(sleep.sources).map((name) => NAMES[name] ?? name);
  const where = running ? 'It is still running.' : sleep.finished ? 'It finished.' : 'It was left halfway: the next one goes on from here.';
  // What the method is at.
  const at = running ? facts.findLast(({ fact }) => ['phase', 'started', 'slept'].includes(fact)) : undefined;
  const now = at?.fact === 'phase' ? ` Now it ${PHASES[at.phase] ?? at.phase}${at.project ? `, in project ${at.project} of ${at.of}` : ''}.` : '';
  show(out('state'), `It started at ${time(sleep.start)} on ${new Date(sleep.start).toLocaleDateString('en')}. Sources written: ${written.join(', ') || 'none'}. ${where}${now}`);
  // The line of a launch before this one says nothing of this one.
  if (slept && !running) {
    const sources = Object.entries(slept.sources).map(([name, outcome]) => {
      const n = slept.chats?.[name];
      const chats = n ? ` (${n.wrote} new chats, ${n.already} already there, ${n.waiting} waiting for your review and ${n.large} too large)` : '';
      return `${NAMES[name] ?? name}: ${OUTCOMES[outcome] ?? outcome}${chats}`;
    });
    const { method } = slept;
    const ordered = method?.projects || method?.failed ? `${method.projects} projects ordered, ${method.failed} failed, ${method.nodes} nodes and ${method.doubts} doubts. ` : '';
    show(
      out('result'),
      `It ended: ${ENDINGS[slept.ending] ?? slept.ending}. ${ordered}${sources.join(' · ')}.${last ? ` Last line: «${last}».` : ''}${code === null ? '' : ` Code ${code}.`}`,
      slept.ending === 'consumed' ? 'good' : 'warn',
    );
  } else show(out('result'), running ? '' : last ? `Last line: «${last}»${code === null ? '' : `, code ${code}`}.` : '', 'muted');
  $('[data-facts]').replaceChildren(
    ...facts.map(({ at, ...fact }) => {
      const item = document.createElement('li');
      item.textContent = `${time(at)} ${Object.entries(fact).map(([key, value]) => (key === 'fact' ? value : `${key}=${JSON.stringify(value)}`)).join(' ')}`;
      return item;
    }),
  );
  for (const name of ['sleep', 'approve']) $(`[data-do="${name}"]`).disabled = running;
  if (!running && slept && slept.at !== shown) {
    shown = slept.at;
    show(out('projects'), ...(await loadProjects()));
  }
}

// The worker: whether it runs and what it spent, every 2 s. Its settings are filled in once, not to undo what the user types.
let filled = false;
async function pollWorker() {
  let state;
  try {
    state = await get('/api/worker');
  } catch {
    return;
  }
  const { running, here, last, spentToday, config, ignored } = state;
  const where = running ? (here ? 'Running.' : 'Running, started from a terminal.') : 'Stopped.';
  const said = last ? ` The last thing, at ${time(last.at)}: ${last.fact}.` : '';
  const wrong = ignored.length ? ` worker.json has values out of their limits: ${ignored.join(', ')}.` : '';
  show(out('worker'), `${where} Today it has spent ${spentToday} $.${said}${wrong}`, wrong ? 'warn' : '');
  $('[data-do="workerStart"]').disabled = running;
  $('[data-do="workerStop"]').disabled = !here;
  if (!filled) {
    filled = true;
    for (const [name, value] of Object.entries(config)) $(`[data-worker="${name}"]`).value = value ?? '';
  }
}

// ChatGPT asked from the page: the day of its last map, and whether it is being asked, every 5 s.
async function pollChatgpt() {
  let state;
  try {
    state = await get('/api/chatgpt');
  } catch {
    return;
  }
  const { running, code, ok, last, reason } = state;
  const map = !ok ? `The last map cannot be read: ${reason}.` : last ? `Last map: ${new Date(last).toLocaleDateString('en')}.` : 'There is no map yet: it will be asked for the whole one.';
  const now = running ? ' Asking…' : code === null ? '' : code === 0 ? ' The last request ended well.' : ` The last request failed (code ${code}): look at the terminal of the web.`;
  show(out('chatgptState'), map + now, ok && (code === null || code === 0) ? '' : 'warn');
  $('[data-do="chatgpt"]').disabled = running;
}

// The task of ChatGPT, every 5 s: whether it is being asked, and what ChatGPT said it did, as text.
async function pollChatgptTask() {
  let state;
  try {
    state = await get('/api/tasks/chatgpt');
  } catch {
    return;
  }
  const { running, code, said } = state;
  $('[data-do="chatgptTask"]').disabled = running;
  const shown = out('chatgptTaskSaid');
  shown.hidden = !said;
  shown.textContent = said ? `ChatGPT says: ${said}` : '';
  if (running) show(out('chatgptTask'), 'Asking ChatGPT for it in your Chrome…');
  else if (code !== null && code !== 0) show(out('chatgptTask'), `It failed (code ${code}): look at the terminal of the web.`, 'warn');
}

// The connections that wait for you (src/oauth.ts), every 5 s. The list is drawn again only when it changes, so that a
// name being typed is not lost. The name of a client is whatever anyone registered: it goes in as text.
let waiting = null;
async function pollConnections() {
  // Each look is a docker compose exec: none while the tab is not seen.
  if (document.hidden) return;
  const list = out('connections');
  const note = (text, kind = 'muted') => list.replaceChildren(Object.assign(document.createElement('li'), { textContent: text, className: kind }));
  let found;
  try {
    ({ list: found } = await get('/api/connections'));
  } catch (error) {
    waiting = null;
    return note(`They cannot be seen (${error.message}): is the Brain of Docker running, with its image rebuilt after OAuth?`, 'warn');
  }
  const ids = found.map(({ request }) => request).join();
  if (ids === waiting) return;
  waiting = ids;
  if (found.length === 0) return note('None.');
  list.replaceChildren(
    ...found.map(({ request, client, domain, at }) => {
      const item = document.createElement('li');
      const agent = Object.assign(document.createElement('input'), { value: 'chatgpt', size: 14 });
      const said = document.createElement('span');
      const decide = (action) => async () => {
        try {
          await post('/api/connections', { request, action, ...(action === 'approve' && { agent: agent.value }) });
          show(said, action === 'approve' ? 'Approved' : 'Rejected', 'good');
        } catch (error) {
          show(said, error.message, 'bad');
        }
      };
      item.append(`${client}, which will go back to ${domain}, asked at ${new Date(at).toLocaleTimeString('en')}. Agent `, agent, ' ');
      item.append(button('Approve', 'Gives it a token of that agent', decide('approve')), ' ', button('Reject', 'Gives it nothing', decide('reject')), ' ', said);
      return item;
    }),
  );
}

({ accepted } = await get('/api/onboarding'));
render();
await refresh();
await poll();
await pollWorker();
await pollChatgpt();
setInterval(pollChatgpt, 5000);
await pollConnections();
setInterval(pollConnections, 5000);
await pollChatgptTask();
setInterval(pollChatgptTask, 5000);
setInterval(poll, 2000);
setInterval(pollWorker, 2000);
