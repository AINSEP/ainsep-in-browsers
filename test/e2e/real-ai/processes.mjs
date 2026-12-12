import { once } from 'node:events';
import { lstat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { openCodeVersion } from './config.mjs';
import { createRuntime } from '../scenarios/runtime.mjs';

// Lock acquisition must be quick enough to leave time for Chrome and the model.
const lockTimeout = 10_000;

export async function holdLock(executable, { signal, childOptions, defer, fail }) {
  const runtime = createRuntime(signal, () => {});
  const child = runtime.launch(executable, [], { ...childOptions, stdio: ['pipe', 'pipe', 'ignore'] });
  let releasing = false;
  child.stdin.on('error', () => {});
  child.once('exit', () => {
    if (!releasing) fail(new Error('The SubQ lock command exited before release.'));
  });
  defer(async () => {
    releasing = true;
    child.stdin.end();
    // Give the lock helper time to remove its lock before terminating its process group.
    const grace = AbortSignal.timeout(1000);
    try {
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit', { signal: grace });
    } catch {
      // The process-group teardown below also runs if the helper does not exit on EOF.
    }
    const errors = await runtime.close();
    if (child.exitCode !== 0) errors.push('The SubQ lock command did not acknowledge clean release.');
    return errors;
  });
  const ready = AbortSignal.any([signal, AbortSignal.timeout(lockTimeout)]);
  const decoder = new TextDecoder();
  let line = '';
  // A small readiness message is the entire lock handshake.
  for await (const chunk of abortableOutput(child.stdout, ready)) {
    line += decoder.decode(chunk, { stream: true });
    if (line === 'LOCKED\n') return;
    if (!'LOCKED\n'.startsWith(line)) break;
  }
  throw new Error('The SubQ lock command did not acknowledge acquisition.');
}

async function* abortableOutput(stream, signal) {
  signal.throwIfAborted();
  const abort = () => stream.destroy(new Error('Timed out or interrupted waiting for a child.'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    // A readiness reader must not destroy stdout while the helper still holds the lock.
    yield* stream.iterator({ destroyOnReturn: false });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function checkManagedPreferences() {
  if (process.platform !== 'darwin') return;
  // This OpenCode version reads macOS configuration profiles after the isolated JSON config.
  const directory = '/Library/Managed Preferences';
  for (const scope of ['', userInfo().username]) {
    const file = join(directory, scope, 'ai.opencode.managed.plist');
    const present = await lstat(file).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (present) throw new Error('The installed OpenCode management profile takes precedence over the fixture config.');
  }
}

export async function verifyOpenCode(executable, { runtime, childOptions }) {
  await checkManagedPreferences();
  const child = runtime.launch(executable, ['--version'], { ...childOptions, stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  child.stdout.on('data', (chunk) => {
    // A version line is short. Discard arbitrary extra output.
    output = (output + chunk).slice(-100);
  });
  const [code] = await once(child, 'close', { signal: runtime.signal });
  if (code !== 0 || output.trim() !== openCodeVersion) throw new Error(`Use OpenCode ${openCodeVersion}.`);
}

export async function runOpenCode(executable, { args, runtime, childOptions }) {
  const child = runtime.launch(executable, args, { ...childOptions, stdio: 'ignore' });
  const [code] = await once(child, 'close', { signal: runtime.signal });
  return code;
}
