import cluster from 'node:cluster';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env'), override: true });

if (cluster.isPrimary) {
  const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const requested = Number(process.env.CLUSTER_WORKERS || 0);
  const workerCount = Math.max(1, requested > 0 ? requested : cpuCount);

  console.log(`Vani Garments primary ${process.pid} starting ${workerCount} cluster workers...`);

  // Seed once from primary via first worker or run seed in worker 0 only
  let seeded = false;
  const spawnWorker = () => {
    const worker = cluster.fork({ RUN_SEED: seeded ? 'false' : 'true' });
    seeded = true;
    return worker;
  };

  for (let i = 0; i < workerCount; i += 1) {
    spawnWorker();
  }

  let shuttingDown = false;
  cluster.on('exit', (worker, code, signal) => {
    if (shuttingDown) return;
    console.warn(`Worker ${worker.process.pid} exited (${signal || code}). Respawning...`);
    setTimeout(spawnWorker, 500);
  });

  const forwardShutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Primary ${process.pid} received ${signal}, stopping workers...`);
    for (const id of Object.keys(cluster.workers)) {
      cluster.workers[id]?.process.kill(signal);
    }
    setTimeout(() => process.exit(0), 12_000).unref();
  };

  process.on('SIGINT', () => forwardShutdown('SIGINT'));
  process.on('SIGTERM', () => forwardShutdown('SIGTERM'));
} else {
  const { startServer } = await import('./index.js');
  const shouldSeed = process.env.RUN_SEED !== 'false';
  startServer({ seed: shouldSeed }).catch((err) => {
    console.error(`Worker ${process.pid} failed to start:`, err.message);
    process.exit(1);
  });
}