import { createApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { redis } from './redis/client.js';
import { closeWorkers, startWorkers } from './workers/dispatchWorker.js';

const app = createApp();
const server = app.listen(env.port, () => {
  console.log(`Tomato Live API listening on http://localhost:${env.port}`);
  console.log(`OpenAPI docs available at http://localhost:${env.port}/docs`);
  startWorkers();
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nReceived ${signal}, shutting down gracefully...`);

  server.close(async () => {
    await closeWorkers();
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  });

  // Force exit if an SSE connection or hung socket refuses to close
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
