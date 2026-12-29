import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { installPlan, registerBrowser, unregisterBrowser } from '../../../src/companion/install.mjs';
import { companionDiscoveryPath, readCompanionDiscovery } from '../../../src/companion/registration/discovery.mjs';
import { bridgeVersion } from '../../../src/protocol/tools.js';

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

test('discovery records are merged by browser and alias and replaced atomically', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ainsep-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plan = (options = {}) =>
    installPlan({ extensionId: 'a'.repeat(32), entry: '/fixture/ainsep.mjs', home, ...options });
  const chrome = plan();
  const chromium = plan({ browser: 'chromium', profile: 'work' });
  const testing = plan({ browser: 'chrome-for-testing', profile: 'work', userDataDir: join(home, 'test profile') });
  const firefox = plan({ extensionId: 'x@y', browser: 'firefox', profile: 'work' });
  const file = join(home, '.local/share/ainsep/companion.json');
  const { version } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  const expected = {
    schema: 1,
    node: process.execPath,
    entry: join(dirname(file), 'companion', version, `bridge-${bridgeVersion}`, 'src/companion/ainsep.mjs'),
    version,
    bridgeVersion,
    browsers: [{ name: 'chrome', alias: '', manifest: chrome.manifest }],
  };
  const replacements = [];
  const fs = {
    ...nodeFs,
    async rename(from, to) {
      if (to === file) {
        assert.equal(dirname(from), dirname(to), 'rename must be on the same filesystem');
        assert.match(from, /\.tmp$/);
        replacements.push({
          before: await readCompanionDiscovery(file),
          next: JSON.parse(await readFile(from, 'utf8')),
        });
      }
      await nodeFs.rename(from, to);
    },
  };
  await registerBrowser(chrome, { fs });
  assert.deepEqual(await readCompanionDiscovery(file), expected);
  assert.deepEqual(replacements, [{ before: undefined, next: expected }]);
  for (const plan of [chromium, testing, firefox]) await registerBrowser(plan, { fs });
  const current = await readCompanionDiscovery(file);
  assert.deepEqual(current.browsers, [chrome, chromium, testing, firefox].map(browserEntry));
  const updated = plan({ entry: '/new install/ainsep.mjs', node: join(home, 'new node') });
  await writeFile(updated.node, '');
  const result = await registerBrowser(updated, { fs });
  assert.equal(result.status, 'unchanged');
  assert.deepEqual(await readCompanionDiscovery(file), current);
  assert.equal(replacements.length, 4, 'matching browser registration and version do not rewrite discovery');
  assert.match(await readFile(updated.launcher, 'utf8'), /bridge-\d+\/src\/companion\/ainsep\.mjs/);
});

function browserEntry(plan) {
  return { name: plan.browser, alias: plan.alias, manifest: plan.manifest };
}

test('a failed discovery rename leaves the old JSON in place and cleans the temporary file', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ainsep-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { extensionId: 'a'.repeat(32), entry: '/fixture/ainsep.mjs', home };
  const original = installPlan(options);
  await registerBrowser(original);
  const before = await readFile(original.discovery, 'utf8');
  const updated = installPlan({ ...options, profile: 'update' });
  let staged;
  const fs = {
    ...nodeFs,
    async rename(from, to) {
      if (to !== updated.discovery) return nodeFs.rename(from, to);
      staged = from;
      throw new Error('rename failed');
    },
  };
  await assert.rejects(registerBrowser(updated, { fs }), /rename failed/);
  assert.equal(await readFile(original.discovery, 'utf8'), before);
  await assert.rejects(readFile(staged), { code: 'ENOENT' });
});

test('uninstall only removes its own registration and retains the shared runtime', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ainsep-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { extensionId: 'a'.repeat(32), entry: '/fixture/ainsep.mjs', home, browser: 'chromium' };
  const first = installPlan({ ...options, profile: 'work', userDataDir: join(home, 'work chrome') });
  const second = installPlan(options);
  const fs = { ...nodeFs };
  await unregisterBrowser(first, { fs });
  await registerBrowser(first, { fs });
  await registerBrowser(second, { fs });
  const otherDirectory = installPlan({ ...options, profile: 'work' });
  await assert.rejects(unregisterBrowser(otherDirectory, { fs }), /already serves/);
  await rm(first.launcher);
  await unregisterBrowser(otherDirectory, { fs });
  assert.deepEqual((await readCompanionDiscovery(first.discovery)).browsers, [first, second].map(browserEntry));
  await unregisterBrowser(first, { fs });
  assert.deepEqual((await readCompanionDiscovery(first.discovery)).browsers, [browserEntry(second)]);
  assert.match(await readFile(second.launcher, 'utf8'), /bridge-\d+\/src\/companion\/ainsep\.mjs/);
  await assert.rejects(readFile(first.manifest), { code: 'ENOENT' });
  await unregisterBrowser(first, { fs });
  await unregisterBrowser(second, { fs });
  assert.deepEqual((await readCompanionDiscovery(second.discovery)).browsers, []);
  for (const file of [second.manifest, second.launcher]) {
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
});

test('discovery uses the per-user path on macOS and Windows', () => {
  assert.equal(
    companionDiscoveryPath({ platform: 'darwin', home: '/Users/me' }),
    '/Users/me/.local/share/ainsep/companion.json',
  );
  assert.equal(
    companionDiscoveryPath({ platform: 'win32', localAppData: 'D:\\local' }),
    'D:\\local\\ainsep\\companion.json',
  );
  assert.equal(
    companionDiscoveryPath({ platform: 'win32', home: 'C:\\Users\\me' }),
    'C:\\Users\\me\\AppData\\Local\\ainsep\\companion.json',
  );
});

test('failed uninstall restores the native manifest and launcher so the registration still works', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ainsep-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plan = installPlan({ extensionId: 'a'.repeat(32), entry: '/fixture/ainsep.mjs', home });
  await registerBrowser(plan);
  const files = [plan.manifest, plan.launcher, plan.discovery];
  const before = await Promise.all(files.map((file) => readFile(file, 'utf8')));
  for (const failure of ['launcher removal', 'discovery write']) {
    const fs = {
      ...nodeFs,
      async rm(file, options) {
        if (failure === 'launcher removal' && file === plan.launcher) throw new Error(failure);
        await nodeFs.rm(file, options);
      },
      async rename(from, to) {
        if (failure === 'discovery write' && to === plan.discovery) throw new Error(failure);
        await nodeFs.rename(from, to);
      },
    };
    await assert.rejects(unregisterBrowser(plan, { fs }), { message: failure });
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8').catch(({ code }) => code))), before);
  }
  await unregisterBrowser(plan);
  assert.deepEqual((await readCompanionDiscovery(plan.discovery)).browsers, []);
});

test('reading discovery reports incompatible schemas and I/O errors instead of treating them as missing', async () => {
  for (const text of ['null', '{"schema":2,"browsers":[]}', '{"schema":1}']) {
    const fs = { ...nodeFs, readFile: async () => text };
    await assert.rejects(readCompanionDiscovery('/fixture/companion.json', { fs }), /Unsupported AINSEP/);
  }
  const fs = {
    ...nodeFs,
    readFile: async () => {
      throw Object.assign(new Error('cannot read'), { code: 'EACCES' });
    },
  };
  await assert.rejects(readCompanionDiscovery('/fixture/companion.json', { fs }), { code: 'EACCES' });
});
