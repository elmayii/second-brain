// The page of the onboarding and of the heavy sleep. It talks only to its own server, with the cookie that the link of
// the command left. It never gets a token or a path of the user.

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const out = (name) => $(`[data-out="${name}"]`);

// ChatGPT is not a source of the sleep: it is asked from its button, in the step 3 (2026-12-19).
const ASLEEP = ['claude', 'claude-code-sessions', 'claude-code'];
const NAMES = { chatgpt: 'ChatGPT', claude: 'Chats con Claude', 'claude-code-sessions': 'Sesiones de Claude Code', 'claude-code': 'Conectores de claude.ai' };
const MADE = { created: 'creado', exists: 'ya estaba', failed: 'falló' };
const OUTCOMES = { wrote: 'escrita', done: 'ya estaba de antes', already: 'ya estaba en el log', skipped: 'saltada', failed: 'falló', off: 'quitada' };
const ENDINGS = { consumed: 'ordenó todo lo que tenía', 'waiting-projects': 'espera a que revises tus proyectos', 'method-failed': 'falló al ordenar tus proyectos', 'max-time': 'llegó al tope de tiempo' };
const PHASES = { projects: 'propone tus proyectos', read: 'lee los chats', tree: 'ordena el árbol', reports: 'escribe los informes', suns: 'escribe los soles', relations: 'busca relaciones entre proyectos' };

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
  show(out('zips'), extraction.zips ? `(${extraction.zips} ZIP listos)` : '');
  const notes = {
    claude: extraction.zips ? ` (${extraction.zips} ZIP)` : ' (sin ZIP: se salta)',
    'claude-code-sessions': found.count ? ` (${found.count})` : ' (se salta)',
    'claude-code': extraction.connectors ? '' : ' (sin conectores marcados: se salta)',
  };
  const off = ASLEEP.filter((name) => !order.includes(name)).map((name) => NAMES[name]);
  show(out('going'), `Van, en este orden: ${order.map((name, i) => `${i + 1}. ${NAMES[name]}${notes[name]}`).join(' · ')}${off.length ? `. No van: ${off.join(', ')}` : ''}`);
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
  return [move(-1, '↑', 'Antes'), ' ', move(1, '↓', 'Después')];
}

function drawOrder() {
  const list = $('[data-order]');
  list.replaceChildren(
    ...order.map((name, i) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = NAMES[name];
      const remove = button(
        'Quitar',
        'El sueño no le pregunta',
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
        button(`Añadir ${NAMES[name]}`, 'El sueño vuelve a preguntarle', () => {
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
          if (!tool.reads) label.title = 'No lee, por su nombre: no se puede marcar';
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
      text.textContent = `${title} · ${NAMES[source]}, ${new Date(at).toLocaleDateString('es')} · ${keys} claves quitadas, ${mentions} menciones${verdict === 'waiting' ? ' · sin revisar' : ''}`;
      label.append(box, 'fuera', text);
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
  if (!list) return ['Todavía no hay ninguno: los propone el primer sueño', 'muted'];
  return list.approved ? [`${list.projects.length} proyectos, aprobados`, 'good'] : [`${list.projects.length} proyectos esperan tu revisión`, 'warn'];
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
        const to = choose('Mover a…', i === NONE ? others(i) : [...others(i), [NONE, 'Ningún proyecto']], (j) => {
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
      name.setAttribute('aria-label', 'Nombre del proyecto');
      // On change, and not on each key: drawing again would take the focus away.
      name.addEventListener('change', () => {
        project.name = name.value.trim() || project.name;
        drawProjects();
      });
      const kind = document.createElement('label');
      const real = document.createElement('input');
      Object.assign(real, { type: 'checkbox', checked: project.project });
      real.addEventListener('change', () => (project.project = real.checked));
      kind.append(real, 'Es un proyecto');
      kind.title = 'Con aspectos: parte técnica, tareas, documentación… Sin marcar, es una lista: trámites, aprendizaje, vida personal';
      const row = document.createElement('div');
      row.className = 'row';
      row.append(
        name,
        kind,
        ...movers(projects, i, drawProjects),
        choose('Unir con…', others(i), (j) => {
          give(j, project.chats);
          projects.splice(i, 1);
        }),
        button('Quitar', 'Sus chats que no estén en otro proyecto quedan sin ninguno', () => {
          projects.splice(i, 1);
          settle();
          drawProjects();
        }),
      );
      box.append(row, group(project, count(project.chats), chatsOf(project.chats, i)));
      return box;
    }),
    group(NONE, `${count(list.none)} de ningún proyecto`, chatsOf(list.none, NONE)),
  );
}
const opened = new Set();
$('[data-new-project]').addEventListener('click', () => {
  list.projects.push({ name: 'Proyecto nuevo', project: true, chats: [] });
  drawProjects();
  $$('[data-projects] input[type="text"]').at(-1).select();
});

const actions = {
  async chatgpt() {
    await post('/api/chatgpt');
    pollChatgpt();
    return ['Preguntando en tu Chrome. Tarda unos minutos', 'good'];
  },
  async claudeTask() {
    const { text } = await get(`/api/tasks/claude?at=${encodeURIComponent($('[data-task="claude"]').value)}`);
    const shown = out('claudeTaskText');
    shown.textContent = text;
    shown.hidden = false;
    await navigator.clipboard.writeText(text);
    return ['Copiado: pégalo en Cowork, en Claude Desktop', 'good'];
  },
  async chatgptTask() {
    await post('/api/tasks/chatgpt', { at: $('[data-task="chatgpt"]').value });
    pollChatgptTask();
    return ['Pidiéndoselo a ChatGPT en tu Chrome. Tarda unos minutos', 'good'];
  },
  async workerStart() {
    await post('/api/worker', { action: 'start' });
    return ['Arrancado', 'good'];
  },
  async workerStop() {
    await post('/api/worker', { action: 'stop' });
    return ['Parado', 'good'];
  },
  async workerConfig() {
    const value = (name) => $(`[data-worker="${name}"]`).value;
    const budget = value('dailyBudgetUsd');
    const { config } = await post('/api/worker/config', {
      concurrency: Number(value('concurrency')),
      notesEveryMinutes: Number(value('notesEveryMinutes')),
      dailyBudgetUsd: budget === '' ? null : Number(budget),
    });
    return [`Guardado: ${config.concurrency} a la vez, cada ${config.notesEveryMinutes} min, ${config.dailyBudgetUsd === null ? 'sin tope' : `tope de ${config.dailyBudgetUsd} $`}`, 'good'];
  },
  projects: loadProjects,
  async approve() {
    const { projects, none } = list;
    const r = await post('/api/projects', { projects, none });
    if (!r.ok) return [r.reason, 'bad'];
    show(out('projects'), ...(await loadProjects()));
    return ['Aprobados. Lanza el sueño otra vez en el paso 5: sigue desde aquí, sin volver a preguntar a las fuentes', 'good'];
  },
  async engine() {
    const r = await post('/api/engine');
    return r.ok ? [`${r.engine}, con la sesión de tu plan (${r.plan})`, 'good'] : [r.reason, 'bad'];
  },
  async tokens() {
    const r = await post('/api/tokens');
    const text = Object.entries(r).map(([agent, { made, code }]) => `${agent}: ${MADE[made]}${made === 'failed' ? ` (docker acabó con ${code ?? 'un error'})` : ''}`);
    return [text.join(' · '), Object.values(r).some(({ made }) => made === 'failed') ? 'bad' : 'good'];
  },
  async brain() {
    const r = await get('/api/brain');
    const text = Object.entries(r).map(([agent, { ok, reason }]) => `${agent}: ${ok ? 'responde' : reason}`);
    return [text.join(' · '), Object.values(r).every(({ ok }) => ok) ? 'good' : 'bad'];
  },
  async browser() {
    const r = await post('/api/browser');
    if (!r.ok) return [r.reason, 'bad'];
    return r.session ? ['Chrome, la extensión y tu sesión de ChatGPT están', 'good'] : ['No hay sesión de ChatGPT: entra en chatgpt.com en tu Chrome', 'bad'];
  },
  async sessions() {
    const r = await get('/api/sessions');
    return r.reason ? [r.reason, 'bad'] : [`${r.count} sesiones`, 'good'];
  },
  async chats() {
    const r = await get('/api/chats');
    if (!r.ok) return [r.reason, 'bad'];
    drawChats(r.chats);
    const missing = r.reasons.map(({ source, reason }) => `${NAMES[source]}: ${reason}`);
    return [[r.chats.length ? `${r.chats.length} sospechosos` : 'Ningún sospechoso', ...missing].join(' · '), missing.length ? 'warn' : ''];
  },
  async review() {
    const boxes = $$('[data-chats] input');
    const r = await post('/api/chats', { chats: Object.fromEntries(boxes.map(({ checked, dataset }) => [dataset.id, checked ? 'out' : dataset.last])) });
    if (!r.ok) return [r.reason, 'bad'];
    const out = boxes.filter(({ checked }) => checked).length;
    return [`Guardada: ${out} fuera y ${boxes.length - out} dentro`, 'good'];
  },
  async probe() {
    const r = await post('/api/connectors/probe');
    if (!r.ok) return [r.reason, 'bad'];
    drawConnectors(r.connectors);
    return [r.connectors.length ? `${r.connectors.length} conectores` : 'No hay conectores de claude.ai', ''];
  },
  async connectors() {
    const tools = $$('[data-connectors] input:checked').map(({ value }) => value);
    await post('/api/connectors', { tools });
    refresh();
    return [tools.length ? `Guardadas ${tools.length}` : 'Ninguna: el sueño salta los conectores', 'good'];
  },
  async priority() {
    await post('/api/priority', { order });
    refresh();
    return ['Guardado', 'good'];
  },
  async sleep() {
    await post('/api/sleep');
    poll();
    return ['Lanzado', 'good'];
  },
  async doubts() {
    const r = await get('/api/doubts');
    if (!r.ok) return [r.reason, 'bad'];
    $('[data-doubts]').replaceChildren(
      ...r.doubts.map(({ name, episodes }) => {
        const item = document.createElement('li');
        item.textContent = `${name} · episodios ${episodes.join(', ')}`;
        return item;
      }),
    );
    return [r.doubts.length ? `${r.doubts.length} dudas` : 'No hay dudas', ''];
  },
};
for (const button of $$('[data-do]')) {
  button.addEventListener('click', async () => {
    const name = button.dataset.do;
    button.disabled = true;
    show(out(name), 'Un momento…', 'muted');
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
  if (files.length === 0) return show(out('zips'), '(solo ZIP)', 'bad');
  try {
    for (const [i, file] of files.entries()) {
      show(out('zips'), `(subiendo ${i + 1} de ${files.length}…)`, 'muted');
      await api('POST', '/api/uploads', file, 'application/zip');
    }
    refresh();
  } catch (error) {
    show(out('zips'), error.message, 'bad');
  }
});

// The sleep: where it goes, every 2 s. It is of the server, and closing the page does not stop it.
const time = (at) => new Date(at).toLocaleTimeString('es');
async function poll() {
  let progress;
  try {
    progress = await get('/api/sleep');
  } catch {
    return;
  }
  const { running, sleep, facts, slept, last, code } = progress;
  $('[data-sleep]').hidden = !sleep && !accepted.includes('extraction');
  if (!sleep) return show(out('state'), 'Todavía no hay ningún sueño.', 'muted');
  const written = Object.keys(sleep.sources).map((name) => NAMES[name] ?? name);
  const where = running ? 'Sigue corriendo.' : sleep.finished ? 'Terminó.' : 'Quedó a medias: el siguiente sigue desde aquí.';
  // What the method is at.
  const at = running ? facts.findLast(({ fact }) => ['phase', 'started', 'slept'].includes(fact)) : undefined;
  const now = at?.fact === 'phase' ? ` Ahora ${PHASES[at.phase] ?? at.phase}${at.project ? `, en el proyecto ${at.project} de ${at.of}` : ''}.` : '';
  show(out('state'), `Empezó a las ${time(sleep.start)} del ${new Date(sleep.start).toLocaleDateString('es')}. Fuentes escritas: ${written.join(', ') || 'ninguna'}. ${where}${now}`);
  // The line of a launch before this one says nothing of this one.
  if (slept && !running) {
    const sources = Object.entries(slept.sources).map(([name, outcome]) => {
      const n = slept.chats?.[name];
      const chats = n ? ` (${n.wrote} chats nuevos, ${n.already} ya estaban, ${n.waiting} esperan tu revisión y ${n.large} no caben)` : '';
      return `${NAMES[name] ?? name}: ${OUTCOMES[outcome] ?? outcome}${chats}`;
    });
    const { method } = slept;
    const ordered = method?.projects || method?.failed ? `${method.projects} proyectos ordenados, ${method.failed} fallidos, ${method.nodes} nodos y ${method.doubts} dudas. ` : '';
    show(
      out('result'),
      `Acabó: ${ENDINGS[slept.ending] ?? slept.ending}. ${ordered}${sources.join(' · ')}.${last ? ` Última línea: «${last}».` : ''}${code === null ? '' : ` Código ${code}.`}`,
      slept.ending === 'consumed' ? 'good' : 'warn',
    );
  } else show(out('result'), running ? '' : last ? `Última línea: «${last}»${code === null ? '' : `, código ${code}`}.` : '', 'muted');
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
  const where = running ? (here ? 'En marcha.' : 'En marcha, arrancado desde una terminal.') : 'Parado.';
  const said = last ? ` Lo último, a las ${time(last.at)}: ${last.fact}.` : '';
  const wrong = ignored.length ? ` worker.json tiene valores fuera de sus límites: ${ignored.join(', ')}.` : '';
  show(out('worker'), `${where} Hoy ha gastado ${spentToday} $.${said}${wrong}`, wrong ? 'warn' : '');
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
  const map = !ok ? `No se puede leer el último mapa: ${reason}.` : last ? `Último mapa: ${new Date(last).toLocaleDateString('es')}.` : 'Aún no hay ningún mapa: se le pedirá entero.';
  const now = running ? ' Preguntando…' : code === null ? '' : code === 0 ? ' La última petición acabó bien.' : ` La última petición falló (código ${code}): mira la terminal de la web.`;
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
  shown.textContent = said ? `ChatGPT dice: ${said}` : '';
  if (running) show(out('chatgptTask'), 'Pidiéndoselo a ChatGPT en tu Chrome…');
  else if (code !== null && code !== 0) show(out('chatgptTask'), `Falló (código ${code}): mira la terminal de la web.`, 'warn');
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
    return note(`No se pueden ver (${error.message}): ¿está en marcha el Brain de Docker, con su imagen reconstruida después de OAuth?`, 'warn');
  }
  const ids = found.map(({ request }) => request).join();
  if (ids === waiting) return;
  waiting = ids;
  if (found.length === 0) return note('Ninguna.');
  list.replaceChildren(
    ...found.map(({ request, client, domain, at }) => {
      const item = document.createElement('li');
      const agent = Object.assign(document.createElement('input'), { value: 'chatgpt', size: 14 });
      const said = document.createElement('span');
      const decide = (action) => async () => {
        try {
          await post('/api/connections', { request, action, ...(action === 'approve' && { agent: agent.value }) });
          show(said, action === 'approve' ? 'Aprobada' : 'Rechazada', 'good');
        } catch (error) {
          show(said, error.message, 'bad');
        }
      };
      item.append(`${client}, que volverá a ${domain}, pedida a las ${new Date(at).toLocaleTimeString('es')}. Agente `, agent, ' ');
      item.append(button('Aprobar', 'Le da un token de ese agente', decide('approve')), ' ', button('Rechazar', 'No le da nada', decide('reject')), ' ', said);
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
