import type { AddressInfo } from 'node:net';
import { config } from './config.ts';
import { openLog } from './log.ts';
import { startProjector } from './projector.ts';
import { createServer } from './server.ts';

const { home, port, bind, allowedHosts, neo4jUrl, neo4jPassword, askWait, publicHost } = config(process.env);
const log = openLog(home);
let projector: ReturnType<typeof startProjector> | undefined;
// Read through the projector: without neo4j there is none, and nothing to read.
const server = createServer(log, {
  allowedHosts,
  structure: async (node) => projector?.structure(node),
  search: async (q, limit) => projector?.search(q, limit),
  askWait,
  publicHost,
});

server.on('error', (err: NodeJS.ErrnoException) => {
  // One line and no stack trace: this is read by whoever starts the daemon.
  console.error(err.code === 'EADDRINUSE' ? `port ${port} is already in use` : err.message);
  log.close();
  process.exit(1);
});

server.listen(port, bind, () => {
  // The first line of stdout, with the real port: with port 0 it is the only way to know it.
  console.log(`Second Brain listening on http://${bind}:${(server.address() as AddressInfo).port}`);
  if (bind !== '127.0.0.1') console.error(`warning: listening on ${bind}; publish this port on 127.0.0.1 only`);
  if (neo4jUrl) projector = startProjector(log, neo4jUrl, neo4jPassword);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    // The database is closed before the process ends, and only after the last request and the projector, which reads
    // it, are out of the way.
    const stopped = projector?.stop();
    server.close(async () => {
      await stopped;
      log.close();
      process.exit(0);
    });
    server.closeAllConnections();
  });
}
