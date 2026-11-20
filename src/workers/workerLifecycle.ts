import { serviceRealm } from '../core/realm/realm';
import { registerAiProcessors, startAiJobRecovery, stopAiJobRecovery } from './aiJobProcessors';
import { startAiWorkers, stopAiWorkers } from '../queues/aiQueues';
import { startPptPipelineWorker, stopPptPipelineWorker } from './pptWorkerCore';
import { startAppBuildWorker, stopAppBuildWorker } from './appBuildWorkerCore';

export type WorkerRole = 'api' | 'worker' | 'all';

export function workerRole(env: NodeJS.ProcessEnv = process.env): WorkerRole {
  const role = String(env.WORKER_ROLE || 'all').trim().toLowerCase();
  if (role === 'api' || role === 'worker' || role === 'all') return role;
  throw new Error(`Invalid WORKER_ROLE "${role}". Expected api, worker, or all.`);
}

export function workersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return workerRole(env) !== 'api';
}

let started = false;

export function startManagedWorkers(options: {
  startPpt: boolean;
  startAppBuild: boolean;
  forceAi?: boolean;
}): void {
  if (started) return;
  const role = workerRole();
  registerAiProcessors();
  if (role === 'api') {
    console.log(`[workerLifecycle] pid=${process.pid} role=api; embedded workers disabled`);
    return;
  }

  if (options.forceAi || process.env.AI_WORKERS_EMBEDDED !== 'false') {
    startAiWorkers();
    startAiJobRecovery();
  }

  if (options.startPpt) startPptPipelineWorker();
  if (options.startAppBuild && serviceRealm() === 'platform') startAppBuildWorker();

  started = true;
  console.log(
    `[workerLifecycle] pid=${process.pid} role=${role} realm=${serviceRealm()} ` +
      `ai=true ppt=${options.startPpt} appBuild=${options.startAppBuild}`,
  );
}

export async function stopManagedWorkers(): Promise<void> {
  if (!started) return;
  started = false;
  stopAiJobRecovery();
  await Promise.all([stopAiWorkers(), stopPptPipelineWorker(), stopAppBuildWorker()]);
}
