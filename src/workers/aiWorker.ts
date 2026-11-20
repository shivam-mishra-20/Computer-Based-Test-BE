import { registerTenancy, verifyTenantPluginApplied } from '../core/tenancy';
registerTenancy();

/* eslint-disable @typescript-eslint/no-var-requires */
const { connectDB } = require('../config/db') as typeof import('../config/db');
const { closeRedis } = require('../config/redis') as typeof import('../config/redis');
const { closeBullmqQueues } = require('../queues/pptPipelineQueue') as typeof import('../queues/pptPipelineQueue');
const { startManagedWorkers, stopManagedWorkers } =
  require('./workerLifecycle') as typeof import('./workerLifecycle');
/* eslint-enable @typescript-eslint/no-var-requires */

async function main(): Promise<void> {
  verifyTenantPluginApplied();
  await connectDB();
  startManagedWorkers({ startPpt: true, startAppBuild: false, forceAi: true });
  console.log(`[aiWorker] pid=${process.pid} started as the explicit worker runtime`);
}

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`[aiWorker] pid=${process.pid} ${signal} shutting down`);
  await stopManagedWorkers();
  await closeBullmqQueues();
  await closeRedis();
  const mongoose = require('mongoose');
  await mongoose.connection.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((error) => {
  console.error(`[aiWorker] pid=${process.pid} startup failed:`, error);
  process.exit(1);
});
