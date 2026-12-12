import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const lockWaitMs = 30_000; // Bound how long callers wait for an active installer.
const lockRetryMs = 25; // Avoid hammering the filesystem while another host is copying a release.
const lockMaxAgeMs = 10 * 60_000; // Give a slow live installer ample time and bound stale locks after PID reuse.
const privateDirectoryMode = 0o700; // Only the installing user needs access to their runtime and lock.
/** @type {{ now: () => number, sleep: (ms: number) => Promise<void> }} */
const defaultClock = { now: () => Date.now(), sleep: delay };

function processIsAlive(pid) {
  try {
    process.kill(pid, 0); // Signal zero checks process existence without delivering a signal.
    return true;
  } catch (error) {
    // A process we lack permission to signal may still be holding the lock.
    return error.code !== 'ESRCH';
  }
}

async function ifPresent(read) {
  try {
    return await read();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function parseOwner(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function removeLock(lock, owner, fs) {
  try {
    // A stale owner must only unlink its own marker. rmdir cannot remove a successor's populated lock.
    if (owner) await fs.unlink(owner);
    await fs.rmdir(lock);
    return true;
  } catch {
    return false;
  }
}

function validOwner(record) {
  return Number.isFinite(record?.startedAt) && Number.isSafeInteger(record.pid) && record.pid > 0;
}

async function lockAvailable(lock, { fs, clock, isAlive }) {
  const files = await ifPresent(() => fs.readdir(lock));
  if (!files) return true;
  const file = files.find((name) => name.startsWith('owner-'));
  const owner = file && path.join(lock, file);
  const record = owner && parseOwner(await ifPresent(() => fs.readFile(owner, 'utf8')));
  const now = clock.now();
  if (validOwner(record)) {
    return (now - record.startedAt >= lockMaxAgeMs || !isAlive(record.pid)) && removeLock(lock, owner, fs);
  }
  // Older installers used an empty directory. Its age also covers a damaged owner record.
  const stat = await ifPresent(() => fs.stat(lock));
  return Boolean(stat && now - stat.mtimeMs >= lockMaxAgeMs && (await removeLock(lock, owner, fs)));
}

async function claimLock(lock, { fs, clock }) {
  const temporary = await fs.mkdtemp(path.join(path.dirname(lock), '.install-lock-'));
  const name = `owner-${path.basename(temporary)}.json`;
  try {
    await fs.writeFile(path.join(temporary, name), JSON.stringify({ pid: process.pid, startedAt: clock.now() }));
    // Publish the marker and directory together. Rename cannot replace another installer's nonempty directory.
    await fs.rename(temporary, lock);
    return path.join(lock, name);
  } catch (error) {
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
    return undefined;
  }
}

async function acquire(lock, deps) {
  const { clock } = deps;
  const deadline = clock.now() + lockWaitMs;
  for (;;) {
    if (await lockAvailable(lock, deps)) {
      const owner = await claimLock(lock, deps);
      if (owner) return owner;
    }
    if (clock.now() >= deadline)
      throw new Error(`AINSEP installation is busy (${lock}). Retry when the active installer finishes.`);
    await clock.sleep(lockRetryMs);
  }
}

export async function withInstallLock(discovery, work, { fs, clock = defaultClock, isAlive = processIsAlive }) {
  const directory = path.dirname(discovery);
  const lock = path.join(directory, 'install.lock');
  await fs.mkdir(directory, { recursive: true, mode: privateDirectoryMode });
  const owner = await acquire(lock, { fs, clock, isAlive });
  try {
    return await work();
  } finally {
    await removeLock(lock, owner, fs);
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

export async function runtimeExists(entry, fs) {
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
    // A repair may find an incomplete directory at this version. Keep it until the replacement is ready.
    await fs.rm(destination, { recursive: true, force: true });
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
