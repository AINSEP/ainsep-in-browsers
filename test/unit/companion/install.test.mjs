import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { installPlan, registerBrowser } from '../../../src/companion/install.mjs';

test('the installer locates the Firefox native host directory on macOS', () => {
  const plan = installPlan({
    extensionId: 'ainsep-in-firefox@ainsep.local',
    entry: '/fixture/ainsep.mjs',
    browser: 'firefox',
    platform: 'darwin',
    home: '/fixture/user',
    configHome: '/fixture/xdg',
  });
  assert.equal(
    plan.manifest,
    '/fixture/user/Library/Application Support/Mozilla/NativeMessagingHosts/com.ainsep.firefox.json',
    'the Firefox install uses the macOS native messaging directory',
  );
});

test('the installer refuses a manifest owned by another launcher or host', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ainsep-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plan = installPlan({
    extensionId: 'a'.repeat(32),
    entry: join(home, 'ainsep.mjs'),
    platform: 'linux',
    home,
    configHome: '',
  });
  await mkdir(dirname(plan.manifest), { recursive: true });
  for (const previous of [
    { ...plan.config, path: join(home, 'other-launcher') },
    { ...plan.config, name: 'other.host' },
  ]) {
    const contents = JSON.stringify(previous);
    await writeFile(plan.manifest, contents);
    await assert.rejects(
      registerBrowser(plan),
      { message: `Another application owns ${plan.manifest}.` },
      'a different owner cannot be replaced by this registration',
    );
    assert.equal(await readFile(plan.manifest, 'utf8'), contents, 'the existing manifest is left intact');
    await assert.rejects(readFile(plan.launcher), { code: 'ENOENT' }, 'a failed ownership check writes no launcher');
  }
});
