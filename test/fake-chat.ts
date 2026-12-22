import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// Fake pages that look like a chat, for the rehearsal of the user with the real engine, before trying it with the
// accounts: `node test/fake-chat.ts`, and then `node src/extract.ts rehearsal` with the address it says. As ChatGPT, a
// page takes the question from ?q= and leaves it written in the box of the message, and does nothing until it is sent,
// with Enter or with the button (the check of the user, 2026-12-13). A few seconds later it answers a fixed JSON: the
// engine has to read the page again until the answer is there. Only on 127.0.0.1, and nothing of it is kept.

/** What the fake chat always answers: the shape that prompt 1 asks for, made up, and saying so. */
export const FAKE_ANSWER = JSON.stringify({
  proyectos: [
    {
      nombre: 'Proyecto de ensayo',
      que_es: 'Un proyecto inventado por la página de mentira',
      estado: 'activo',
      primera_fecha: '2026-01-01',
      ultima_fecha: '2026-12-01',
      temas_tecnicos: ['ensayo'],
      tareas_abiertas: [],
      investigaciones: [],
      proyectos_relacionados: [],
      apps: [],
      chats: ['Chat de ensayo'],
      confianza: 'baja',
    },
  ],
  trayectoria: [],
  sin_proyecto: [],
  no_visto: ['Todo: esto lo responde una página de mentira'],
});

const WAIT = 3_000; // from the question sent to the answer shown, in ms

// Inside a paragraph only these three are markup.
const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function page(question: string): string {
  // The answer is fixed and has no "</": it can go as it is in the script. In the box, the question is escaped, so that
  // a "</textarea>" in it is text.
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>Chat de mentira</title></head>
<body><main>
<form id="ask">
<textarea id="prompt" name="q" aria-label="Mensaje">${escaped(question)}</textarea>
<button type="submit" id="send" aria-label="Enviar">Enviar</button>
</form>
<p id="answer"></p>
</main>
<script>
const answer = document.getElementById('answer');
function send() {
  if (answer.textContent !== '') return;
  answer.textContent = 'Pensando…';
  setTimeout(() => { answer.textContent = ${JSON.stringify(FAKE_ANSWER)}; }, ${WAIT});
}
document.getElementById('ask').addEventListener('submit', (event) => { event.preventDefault(); send(); });
// Enter sends, as in ChatGPT; Shift+Enter is a new line.
document.getElementById('prompt').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); } });
</script>
</body></html>
`;
}

/** The fake chat on a free port of 127.0.0.1. */
export async function startFakeChat(): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const question = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('q') ?? '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(question));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
}

if (import.meta.main) {
  const { url } = await startFakeChat();
  console.log(`Fake chat on ${url}. Stop it with Ctrl+C.`);
}
