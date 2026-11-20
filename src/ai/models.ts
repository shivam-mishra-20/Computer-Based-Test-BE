/**
 * Task → route. Feature code never names a model; it asks for a TASK and the
 * gateway resolves it per provider from the verified allowlist:
 *
 *   generation — papers, lessons, explanations, grading
 *   vision     — reading pages, photos, diagrams, timetables
 *   fast       — metadata, JSON formatting, classification, small rewrites
 *
 * `pickModel` returns a task token (`task:fast`) for `ChatOptions.model`, so
 * the existing call sites keep their shape while the provider behind them is
 * free to change.
 */
import type { AiTask } from './config';

export type { AiTask } from './config';

export function pickModel(task: AiTask): string {
  return `task:${task}`;
}
