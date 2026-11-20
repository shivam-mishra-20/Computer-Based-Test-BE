/**
 * The platform runtime: the organization platform, as a child of the main
 * process — see realm.ts for why it is a separate process at all.
 *
 * The main process (the existing system, /api/*) starts it when
 * PLATFORM_MONGODB_URI is configured, and forwards /platform-api/* to it
 * (platformGateway.ts). The runtime listens on loopback only, on a port the OS
 * picks, and reports that port back over IPC once it is serving. If it exits,
 * /platform-api/* answers 503 until the parent is restarted — /api/* never notices.
 */

import { fork, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import { databaseNameOf, platformDatabaseUri, platformRuntimeEnv } from './realm';

export const RUNTIME_LISTENING = 'platform-realm:listening';
export const RUNTIME_SHUTDOWN = 'platform-realm:shutdown';

interface RuntimeState {
  configured: boolean;
  port: number | null;
  gatewayKey: string;
  child: ChildProcess | null;
  stopping: boolean;
}

const state: RuntimeState = {
  configured: false,
  port: null,
  // Per boot, never configured: it exists only between this process and its
  // own child, so there is nothing to leak or rotate.
  gatewayKey: crypto.randomBytes(32).toString('hex'),
  child: null,
  stopping: false,
};

/** Where /platform-api/* goes right now. `port: null` means starting or stopped. */
export function platformRuntimeTarget(): { configured: boolean; port: number | null; gatewayKey: string; restarts: number } {
  return { configured: state.configured, port: state.port, gatewayKey: state.gatewayKey, restarts: 0 };
}

/**
 * Start the platform runtime when the platform is configured.
 *
 * @param configured  the operator's environment (dataSource.configuredEnv())
 * @param options.entry    the file to run: this process's own entry point
 * @param options.primary  whether this runtime may run singleton work — the
 *                         same answer this process gives for its own cron
 * @returns false when PLATFORM_MONGODB_URI is not set (nothing started)
 * @throws RealmConfigurationError for a platform configuration that must not start
 */
export function startPlatformRuntime(
  configured: NodeJS.ProcessEnv,
  options: { entry: string; primary: boolean },
): boolean {
  if (!platformDatabaseUri(configured)) {
    state.configured = false;
    return false;
  }
  if (state.configured) return true;
  const env = platformRuntimeEnv(configured, { primary: options.primary, gatewayKey: state.gatewayKey });
  state.configured = true;
  state.stopping = false;
  spawn(env, options.entry);
  return true;
}

function spawn(env: NodeJS.ProcessEnv, entry: string): void {
  // Under ts-node (development) the entry is TypeScript; a built deployment
  // runs the bundle. The parent's own execArgv is deliberately NOT inherited:
  // it can carry a debugger port or a file watcher that must not be doubled.
  const execArgv = entry.endsWith('.ts') ? ['-r', require.resolve('ts-node/register/transpile-only')] : [];
  const child = fork(entry, [], { env, execArgv, stdio: 'inherit' });
  state.child = child;

  child.on('message', (message: unknown) => {
    const msg = message as { type?: string; port?: unknown } | null;
    if (msg && msg.type === RUNTIME_LISTENING && typeof msg.port === 'number') {
      state.port = msg.port;
      console.log(
        `✅ [platform] /platform-api/* → platform runtime on 127.0.0.1:${msg.port} (database "${databaseNameOf(env.MONGO_URI)}")`,
      );
    }
  });

  child.on('exit', (code, signal) => {
    state.port = null;
    if (state.child === child) state.child = null;
    if (state.stopping) return;
    console.error(
      `❌ [platform] the platform runtime exited (${signal || `code ${code}`}); ` +
        '/platform-api/* answers 503 until the parent process is restarted. /api/* is unaffected.',
    );
  });
}

/** Stop the runtime: ask first (a signal cannot be handled on Windows), then insist. */
export async function stopPlatformRuntime(timeoutMs = 8_000): Promise<void> {
  state.stopping = true;
  state.port = null;
  const child = state.child;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      if (child.connected) child.send({ type: RUNTIME_SHUTDOWN });
      else child.kill('SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  });
}
