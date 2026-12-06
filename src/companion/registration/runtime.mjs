import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const lockWaitMs = 30_000; // Bound the wait if an installer was killed while holding the lock.
const lockRetryMs = 25; // Avoid hammering the filesystem while another host is copying a release.
const privateDirectoryMode = 0o700; // Only the installing user needs access to their runtime and lock.
/** @type {{ now: () => number, sleep: (ms: number) => Promise<void> }} */
const defaultClock = { now: () => performance.now(), sleep: delay };

async function acquire(lock, { fs, clock }) {
  const deadline = clock.now() + lockWaitMs;
  for (;;) {
    try {
      await fs.mkdir(lock, { mode: privateDirectoryMode });
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (clock.now() >= deadline) {
        throw new Error(
          `AINSEP installation is busy. If no installer is running, remove the empty lock directory ${lock} and retry.`,
        );
      }
      await clock.sleep(lockRetryMs);
    }
  }
}

export async function withInstallLock(discovery, work, { fs, clock = defaultClock }) {
  const directory = path.dirname(discovery);
  const lock = path.join(directory, 'install.lock');
  await fs.mkdir(directory, { recursive: true, mode: privateDirectoryMode });
  await acquire(lock, { fs, clock });
  try {
    return await work();
  } finally {
    await fs.rmdir(lock);
  }
}

function versionParts(version) {
  // The browser manifests and release builder use two to four numeric components.
  if (typeof version !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(version)) {
    throw new Error('Invalid AINSEP release version.');
  }
  return version.split('.').map((part) => BigInt(part));
}

function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const delta = (a[i] ?? 0n) - (b[i] ?? 0n);
    if (delta !== 0n) return delta > 0n ? 1 : -1;
  }
  return 0;
}

function compareBridge(left, right) {
  if (![left, right].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Invalid AINSEP bridge version.');
  }
  return left - right;
}

export function installStatus(current, candidate) {
  const previous = current ?? candidate;
  const version = compareVersions(previous.version, candidate.version);
  const bridge = compareBridge(previous.bridgeVersion, candidate.bridgeVersion);
  if (!current) return 'installed';
  if (version > 0 || bridge > 0) return 'newer-present';
  if (version === 0 && bridge === 0) return 'unchanged';
  return 'upgraded';
}

export function sharedEntry(discovery, { version, bridgeVersion }) {
  // Keep both identities in the path so a bridge-only upgrade cannot mutate a running copy.
  return path.join(
    path.dirname(discovery),
    'companion',
    version,
    `bridge-${bridgeVersion}`,
    'src',
    'companion',
    'ainsep.mjs',
  );
}

async function runtimeExists(entry, fs) {
  try {
    await fs.access(entry);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

export async function stageRuntime(source, entry, { fs, version }) {
  if (await runtimeExists(entry, fs)) return;
  const destination = path.resolve(path.dirname(entry), '../..');
  const parent = path.dirname(destination);
  await fs.mkdir(parent, { recursive: true, mode: privateDirectoryMode });
  // Readers must see a complete runtime. Build beside the destination before the atomic rename.
  const temporary = await fs.mkdtemp(path.join(parent, '.install-'));
  try {
    for (const directory of ['src/companion', 'src/protocol']) {
      await fs.cp(path.join(source, directory), path.join(temporary, directory), { recursive: true });
    }
    await fs.copyFile(path.join(source, 'src/package.json'), path.join(temporary, 'src/package.json'));
    await fs.writeFile(path.join(temporary, 'package.json'), JSON.stringify({ version }));
    await fs.access(path.join(temporary, path.relative(destination, entry)));
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
