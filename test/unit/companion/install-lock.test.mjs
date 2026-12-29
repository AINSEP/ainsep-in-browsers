import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withInstallLock } from '../../../src/companion/registration/runtime.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ainsep-lock-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lock = join(root, 'install.lock');
  const discovery = join(root, 'companion.json');
  let now = Date.now();
  const clock = {
    now: () => now,
    sleep: async (ms) => {
      // Advance past the contention deadline if the stale owner was not recovered.
      now += Math.max(ms, 30_000);
    },
  };
  return { root, lock, discovery, clock };
}

test('an installer reclaims a dead owner and records its own PID and start time', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  const deadPid = 1234;
  await fs.mkdir(lock);
  await fs.writeFile(join(lock, 'owner-dead.json'), JSON.stringify({ pid: deadPid, startedAt: clock.now() }));
  const probes = [];
  const isAlive = (pid) => {
    probes.push(pid);
    return false;
  };
  const result = await withInstallLock(
    discovery,
    async () => {
      const owners = await fs.readdir(lock);
      assert.equal(owners.length, 1);
      assert.notEqual(owners[0], 'owner-dead.json');
      assert.deepEqual(JSON.parse(await fs.readFile(join(lock, owners[0]), 'utf8')), {
        pid: process.pid,
        startedAt: clock.now(),
      });
      return 'recovered';
    },
    { fs, clock, isAlive },
  );
  assert.equal(result, 'recovered');
  assert.deepEqual(probes, [deadPid]);
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
});

test('an overage lock can be reclaimed even if the recorded PID is still alive', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  await fs.mkdir(lock);
  await fs.writeFile(
    join(lock, 'owner-expired.json'),
    JSON.stringify({
      pid: process.pid,
      startedAt: clock.now() - 60 * 60 * 1000,
    }),
  );
  assert.equal(await withInstallLock(discovery, () => 'recovered', { fs, clock }), 'recovered');
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
});

test('cleanup preserves the result if the lock disappears and preserves the work error if cleanup fails', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  assert.equal(
    await withInstallLock(
      discovery,
      async () => {
        await fs.rm(lock, { recursive: true });
        return 42;
      },
      { fs, clock },
    ),
    42,
  );
  const workError = new Error('installer failed');
  const denied = async () => {
    throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
  };
  await assert.rejects(
    withInstallLock(
      discovery,
      () => {
        throw workError;
      },
      { fs: { ...fs, rmdir: denied }, clock },
    ),
    (error) => error === workError,
  );
});

test('a recent lock survives both a live PID and an inaccessible PID', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  await fs.mkdir(lock);
  const marker = join(lock, 'owner-existing.json');
  const owner = JSON.stringify({ pid: process.pid, startedAt: clock.now() });
  await fs.writeFile(marker, owner);
  await assert.rejects(withInstallLock(discovery, assert.fail, { fs, clock }), /installation is busy/);
  t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
  });
  await assert.rejects(withInstallLock(discovery, assert.fail, { fs, clock }), /installation is busy/);
  assert.equal(await fs.readFile(marker, 'utf8'), owner);
});

test('the default PID probe reclaims a missing process', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  const pid = 1234;
  await fs.mkdir(lock);
  await fs.writeFile(join(lock, 'owner-missing.json'), JSON.stringify({ pid, startedAt: clock.now() }));
  const probe = t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
  });
  assert.equal(await withInstallLock(discovery, () => true, { fs, clock }), true);
  assert.deepEqual(
    probe.mock.calls.map(({ arguments: args }) => args),
    [[pid, 0]],
  );
});

test('old empty and damaged locks recover using the directory age', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  const yesterday = new Date(clock.now() - 24 * 60 * 60 * 1000);
  for (const content of [undefined, '{', '{"startedAt":0,"pid":0}', '{"startedAt":0,"pid":"123"}']) {
    await fs.mkdir(lock);
    if (content !== undefined) await fs.writeFile(join(lock, 'owner-damaged.json'), content);
    await fs.utimes(lock, yesterday, yesterday);
    assert.equal(await withInstallLock(discovery, () => true, { fs, clock }), true);
  }
});

test('cleanup of an expired installer leaves its successor’s lock alone', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  const later = { ...clock, now: () => clock.now() + 60 * 60 * 1000 };
  let finishSuccessor;
  const canFinish = new Promise((resolve) => {
    finishSuccessor = resolve;
  });
  let successor;
  let successorOwner;
  await withInstallLock(
    discovery,
    () =>
      new Promise((started) => {
        successor = withInstallLock(
          discovery,
          async () => {
            [successorOwner] = await fs.readdir(lock);
            started();
            await canFinish;
          },
          { fs, clock: later },
        );
      }),
    { fs, clock },
  );
  try {
    assert.deepEqual(await fs.readdir(lock), [successorOwner]);
  } finally {
    finishSuccessor();
    await successor;
  }
});

test('a competing claim retries without deleting the winning owner', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  const marker = join(lock, 'owner-winner.json');
  const winner = JSON.stringify({ pid: process.pid, startedAt: clock.now() });
  const removedWhileWaiting = [];
  for (const code of ['EEXIST', 'ENOTEMPTY']) {
    let lostClaim = false;
    const racing = {
      ...fs,
      rename: async (from, to) => {
        if (lostClaim) return fs.rename(from, to);
        lostClaim = true;
        await fs.mkdir(to);
        await fs.writeFile(marker, winner);
        throw Object.assign(new Error('claim lost'), { code });
      },
      rm: async (file, options) => {
        if (file === lock) return fs.rm(file, options);
        throw new Error('temporary cleanup denied');
      },
    };
    const retryClock = {
      ...clock,
      sleep: async () => {
        assert.equal(await fs.readFile(marker, 'utf8'), winner, `${code} leaves the live owner in place`);
        removedWhileWaiting.push(code);
        await fs.rm(lock, { recursive: true });
      },
    };
    assert.equal(await withInstallLock(discovery, () => true, { fs: racing, clock: retryClock }), true);
  }
  assert.deepEqual(removedWhileWaiting, ['EEXIST', 'ENOTEMPTY']);
});

test('a vanished lock can be retried and unexpected reads fail clearly', async (t) => {
  const { discovery, lock, clock } = await fixture(t);
  const denied = {
    ...fs,
    readdir: async () => {
      throw Object.assign(new Error('lock read denied'), { code: 'EACCES' });
    },
  };
  await assert.rejects(withInstallLock(discovery, assert.fail, { fs: denied, clock }), /lock read denied/);
  await fs.mkdir(lock);
  const marker = join(lock, 'owner-vanished.json');
  await fs.writeFile(marker, '{}');
  const vanished = {
    ...fs,
    readFile: async (file, options) => {
      await fs.rm(lock, { recursive: true });
      return fs.readFile(file, options);
    },
  };
  const retryClock = { ...clock, sleep: async () => {} };
  assert.equal(await withInstallLock(discovery, () => true, { fs: vanished, clock: retryClock }), true);
});
