import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

async function waitFor(check, description, { signal, timeout, child }) {
  const deadline = performance.now() + timeout;
  let lastError;
  do {
    signal.throwIfAborted();
    if (child && (child.exitCode !== null || child.signalCode !== null))
      throw new Error('Process exited before ' + description + ' (' + (child.exitCode ?? child.signalCode) + ').');
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error.message;
    }
    // Let browser events and panel refreshes run between checks.
    await delay(100, undefined, { signal });
  } while (performance.now() < deadline);
  const detail = lastError ? ` Last error: ${lastError}` : '';
  throw new Error(`Timed out waiting for ${description}.${detail}`);
}

function signalGroup(child, signal) {
  if (!child.pid) return false;
  try {
    // The harness starts each child in its own group, including browser descendants.
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function stopProcess(child) {
  if (!signalGroup(child, 'SIGTERM')) return;
  // Give the browser and native host a short grace period before forcing group exit.
  const deadline = performance.now() + 3000;
  do {
    await delay(100);
    if (!signalGroup(child, 0)) return;
  } while (performance.now() < deadline);
  signalGroup(child, 'SIGKILL');
  // Wait for the process to release its profile before the temporary directory is removed.
  if (child.exitCode === null && child.signalCode === null)
    await Promise.race([once(child, 'exit'), delay(3000, undefined, { ref: false })]);
}

export function createRuntime(signal, remember) {
  const cleanup = [];
  const defer = (stop) => cleanup.push(stop);
  function launch(executable, args, options) {
    signal.throwIfAborted();
    const child = spawn(executable, args, { ...options, detached: true });
    defer(async () => {
      try {
        await stopProcess(child);
      } finally {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    });
    child.stderr?.on('data', remember);
    child.on('error', (error) => remember(error.message + '\n'));
    return child;
  }
  async function close() {
    const errors = [];
    for (const stop of cleanup.reverse()) {
      try {
        await stop();
      } catch (error) {
        errors.push(error.message);
      }
    }
    return errors;
  }
  return {
    signal,
    remember,
    defer,
    launch,
    close,
    // Routine UI checks get their own deadline inside the overall scenario budget.
    // Browser launch has a separate budget, but an exited process cannot recover.
    startup: (child, check, description) => waitFor(check, description, { signal, timeout: 45_000, child }),
    waitFor: (check, description, timeout = 20_000) => waitFor(check, description, { signal, timeout }),
  };
}

export const waitForSpawn = (child, signal) => once(child, 'spawn', { signal });
