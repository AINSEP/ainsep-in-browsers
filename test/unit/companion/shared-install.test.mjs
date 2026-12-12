import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installPlan, registerBrowser, registerBrowsers, unregisterBrowser } from '../../../src/companion/install.mjs';
import { companionDiscoveryPath, readCompanionDiscovery } from '../../../src/companion/registration/discovery.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../../../src/companion/ainsep.mjs', import.meta.url));
const extensionId = 'a'.repeat(32);

async function fixture(t) {
  const home = await fs.mkdtemp(join(tmpdir(), 'ainsep-shared-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const source = join(home, 'source');
  await fs.mkdir(join(source, 'src/companion'), { recursive: true });
  await fs.mkdir(join(source, 'src/protocol'));
  const entry = join(source, 'src/companion/ainsep.mjs');
  await fs.writeFile(entry, 'export {};');
  await fs.writeFile(join(source, 'src/protocol/example.js'), 'export {};');
  await fs.writeFile(join(source, 'src/package.json'), '{"type":"module"}');
  await fs.writeFile(join(source, 'README.md'), 'not installed');
  const discovery = companionDiscoveryPath({ home });
  const setVersion = (version) => fs.writeFile(join(source, 'package.json'), JSON.stringify({ version }));
  await setVersion('1.9.0');
  const plan = (overrides = {}) => installPlan({ extensionId, home, entry, configHome: '', ...overrides });
  return { home, source, entry, discovery, setVersion, plan };
}

test('installs a minimal immutable runtime, then upgrades all registrations without re-registering', async (t) => {
  const { discovery, plan, setVersion, source } = await fixture(t);
  const chrome = plan({ profile: 'work' });
  const firefox = plan({ browser: 'firefox', extensionId: 'fixture@local' });
  const first = await registerBrowsers([chrome, firefox], { discovery, source, bridge: 3 });
  assert.equal(first.status, 'installed');
  const base = join(dirname(discovery), 'companion/1.9.0/bridge-3');
  assert.equal(first.entry, join(base, 'src/companion/ainsep.mjs'));
  assert.deepEqual((await fs.readdir(base)).sort(), ['package.json', 'src']);
  assert.deepEqual((await fs.readdir(join(base, 'src'))).sort(), ['companion', 'package.json', 'protocol']);
  assert.equal(await fs.readFile(first.entry, 'utf8'), 'export {};');
  await setVersion('1.10.0');
  const upgraded = await registerBrowsers([], { discovery, source, bridge: 3 });
  assert.equal(upgraded.status, 'upgraded');
  const record = await readCompanionDiscovery(discovery);
  assert.equal(record.entry, upgraded.entry);
  assert.equal(await fs.readFile(first.entry, 'utf8'), 'export {};');
  for (const browser of [chrome, firefox]) {
    assert.ok((await fs.readFile(browser.launcher, 'utf8')).includes(upgraded.entry));
    assert.deepEqual(JSON.parse(await fs.readFile(browser.manifest, 'utf8')), browser.config);
  }
  await fs.rm(chrome.manifest);
  const bridgeUpgrade = await registerBrowsers([], { discovery, source, bridge: 4 });
  assert.equal(bridgeUpgrade.status, 'upgraded');
  assert.notEqual(bridgeUpgrade.entry, upgraded.entry);
  assert.ok((await fs.readFile(firefox.launcher, 'utf8')).includes(bridgeUpgrade.entry));
});

test('same version does not rewrite files and a lower package or bridge cannot change discovery', async (t) => {
  const { discovery, plan, setVersion, source } = await fixture(t);
  const chrome = plan();
  const installed = await registerBrowser(chrome, { source, bridge: 5 });
  const files = [discovery, chrome.launcher, chrome.manifest];
  const before = await Promise.all(files.map((name) => fs.readFile(name, 'utf8')));
  const readOnly = {
    ...fs,
    rename: (from, to) => {
      assert.equal(to, join(dirname(discovery), 'install.lock'), 'a no-op cannot replace any installed file');
      return fs.rename(from, to);
    },
  };
  const repeat = await registerBrowser(chrome, { source, fs: readOnly, bridge: 5 });
  assert.deepEqual(repeat, { ...installed, status: 'unchanged' });
  for (const [version, bridge] of [
    ['1.8.99', 6],
    ['2.0.0', 4],
    ['1.9.0', 4],
  ]) {
    await setVersion(version);
    const stale = await registerBrowser(chrome, { source, fs: readOnly, bridge });
    assert.deepEqual(stale, { ...installed, status: 'newer-present' });
  }
  for (const version of ['1.9', '1.9.0.0']) {
    await setVersion(version);
    assert.deepEqual(await registerBrowser(chrome, { source, bridge: 5 }), repeat);
  }
  assert.deepEqual(await Promise.all(files.map((name) => fs.readFile(name, 'utf8'))), before);
});

test('concurrent processes publish one complete runtime and merge different profile registrations', async (t) => {
  const { home, discovery } = await fixture(t);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: '' };
  const install = (profile) =>
    run(process.execPath, [cli, 'install', extensionId, '--profile', profile, '--silent', '--json'], { env });
  const outputs = await Promise.all(['first', 'second'].map(install));
  const results = outputs.map(({ stdout, stderr }) => {
    assert.equal(stderr, '');
    assert.equal(stdout.trim().split('\n').length, 1);
    return JSON.parse(stdout);
  });
  assert.deepEqual(results.map(({ status }) => status).sort(), ['installed', 'unchanged']);
  assert.equal(results[0].entry, results[1].entry);
  const record = await readCompanionDiscovery(discovery);
  assert.deepEqual(record.browsers.map(({ alias }) => alias).sort(), ['first', 'second']);
  assert.deepEqual(await fs.readdir(join(dirname(discovery), 'companion', record.version)), [
    `bridge-${record.bridgeVersion}`,
  ]);
  await fs.access(record.entry);
});

test('lock contention waits on the injected clock and never removes someone else’s lock', async (t) => {
  const { discovery, source } = await fixture(t);
  const lock = join(dirname(discovery), 'install.lock');
  await fs.mkdir(lock, { recursive: true });
  let now = 0;
  const clock = {
    now: () => now,
    sleep: async () => {
      now += 30_000;
    },
  };
  await assert.rejects(registerBrowsers([], { discovery, source, clock }), /installation is busy/);
  await fs.access(lock);
  await fs.rmdir(lock);
  const blocked = {
    ...fs,
    rename: async (from, to) => {
      if (to === lock) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.rename(from, to);
    },
  };
  await assert.rejects(registerBrowsers([], { discovery, source, fs: blocked }), /denied/);
});

test('a failed staging operation cleans up and a retry can reuse the completed runtime', async (t) => {
  const { discovery, source } = await fixture(t);
  const failStage = {
    ...fs,
    cp: async () => {
      throw new Error('copy failed');
    },
  };
  await assert.rejects(registerBrowsers([], { discovery, source, fs: failStage }), /copy failed/);
  const parent = join(dirname(discovery), 'companion/1.9.0');
  assert.deepEqual(await fs.readdir(parent), []);
  const failPublish = {
    ...fs,
    rename: async (from, to) => {
      if (to === discovery) throw new Error('discovery failed');
      return fs.rename(from, to);
    },
  };
  await assert.rejects(registerBrowsers([], { discovery, source, fs: failPublish }), /discovery failed/);
  const staged = await registerBrowsers([], { discovery, source, fs: failStage });
  assert.equal(staged.status, 'installed');
  const denied = {
    ...fs,
    access: async (file) => {
      if (file.includes('/companion/')) throw Object.assign(new Error('no access'), { code: 'EACCES' });
      return fs.access(file);
    },
  };
  await fs.rm(discovery);
  await assert.rejects(registerBrowsers([], { discovery, source, fs: denied }), /no access/);
});

test('invalid versions or a missing stored identity cannot be installed', async (t) => {
  const { discovery, plan, setVersion, source } = await fixture(t);
  const chrome = plan();
  await assert.rejects(registerBrowser(chrome, { source, bridge: -1 }), /Invalid AINSEP bridge version/);
  await setVersion('../invalid');
  await assert.rejects(registerBrowser(chrome, { source }), /Invalid AINSEP release version/);
  await setVersion('1.9.0');
  await registerBrowser(chrome, { source });
  const before = await fs.readFile(discovery, 'utf8');
  const { name, path } = chrome.config;
  await fs.writeFile(chrome.manifest, JSON.stringify({ name, path }));
  await setVersion('2.0.0');
  await assert.rejects(registerBrowsers([], { discovery, source }), /Invalid native host identity/);
  assert.equal(await fs.readFile(discovery, 'utf8'), before);
});

test('legacy discovery remains intact on a repeat and is removed by legacy unregister', async (t) => {
  const { discovery, entry, plan, source } = await fixture(t);
  const browser = plan();
  await fs.mkdir(dirname(discovery), { recursive: true });
  const legacy = {
    schema: 1,
    version: '1.9.0',
    bridgeVersion: 3,
    node: process.execPath,
    entry,
    browsers: [{ name: 'chrome', alias: '', manifest: browser.manifest }],
  };
  await fs.writeFile(discovery, JSON.stringify(legacy));
  const result = await registerBrowsers([], { discovery, source, bridge: 3 });
  assert.equal(result.entry, entry);
  assert.deepEqual(await readCompanionDiscovery(discovery), legacy);
  await unregisterBrowser(browser);
  assert.equal(await readCompanionDiscovery(discovery), undefined);
});

test('silent CLI supports all targets without installed extensions and fails clearly on bad input', async (t) => {
  const { home, discovery } = await fixture(t);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: '' };
  const install = (...args) =>
    spawnSync(process.execPath, [cli, 'install', ...args, '--silent', '--json'], { env, encoding: 'utf8' });
  const fresh = install();
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(JSON.parse(fresh.stdout).status, 'installed');
  const extra = install('--browser', 'all', '--chrome-id', extensionId, '--profile', 'work');
  assert.equal(extra.status, 0, extra.stderr);
  assert.equal(JSON.parse(extra.stdout).status, 'unchanged');
  const { browsers } = await readCompanionDiscovery(discovery);
  assert.deepEqual(
    browsers.map(({ name }) => name),
    ['chrome', 'chromium', 'chrome-for-testing', 'firefox'],
  );
  for (const [args, error] of [
    [['--browser', 'firefox', '--browser', 'chrome', '--user-data-dir', home], /with only one browser/],
    [['--browser', 'all', '--browser', 'unknown'], /Use --browser all without other/],
    [['--dry-run'], /Use --dry-run separately/],
    [['--browser', 'chrome'], /32-character/],
  ]) {
    const invalid = install(...args);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, error);
  }
});

test('interactive install clearly reports a newer discovery record and can preview multiple targets', async (t) => {
  const { home, plan, setVersion, source } = await fixture(t);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: '' };
  const invoke = (...args) => run(process.execPath, [cli, 'install', ...args], { env });
  const targets = ['--browser', 'firefox', '--browser', 'chromium', '--chrome-id', extensionId];
  const preview = JSON.parse((await invoke(...targets, '--dry-run')).stdout);
  assert.equal(preview.length, 2);
  assert.deepEqual(preview[0].config.allowed_extensions, ['ainsep-in-firefox@ainsep.local']);
  await setVersion('999.0.0');
  await registerBrowser(plan(), { source });
  const { stdout } = await invoke(extensionId);
  assert.match(stdout, /Registered AINSEP in Browsers for Google Chrome/);
  assert.match(stdout, /AINSEP is already newer \(999\.0\.0, bridge \d+\)/);
});

test('a same-version install restores a deleted entry from a complete staged runtime', async (t) => {
  const { discovery, plan, source } = await fixture(t);
  const chrome = plan();
  const installed = await registerBrowser(chrome, { source, bridge: 3 });
  await fs.rm(installed.entry);
  const copies = [];
  const copying = {
    ...fs,
    cp: (from, to, options) => {
      copies.push(from);
      return fs.cp(from, to, options);
    },
  };
  const repaired = await registerBrowsers([], { discovery, source, fs: copying, bridge: 3 });
  assert.deepEqual(repaired, { ...installed, status: 'repaired' });
  assert.deepEqual(copies, [join(source, 'src/companion'), join(source, 'src/protocol')]);
  assert.equal(await fs.readFile(repaired.entry, 'utf8'), 'export {};');
  assert.equal((await readCompanionDiscovery(discovery)).entry, repaired.entry);
  assert.ok((await fs.readFile(chrome.launcher, 'utf8')).includes(repaired.entry));
});

test('a same-version install repoints requested and retained launchers after Node moves', async (t) => {
  const { home, discovery, plan, source } = await fixture(t);
  const oldNode = join(home, 'original node');
  const node = join(home, 'current node');
  await fs.writeFile(oldNode, '');
  const chrome = plan();
  const firefox = plan({ browser: 'firefox', extensionId: 'fixture@local' });
  const installed = await registerBrowsers([chrome, firefox], { discovery, source, fs, node: oldNode, bridge: 3 });
  await fs.rename(oldNode, node);
  const repaired = await registerBrowsers([chrome], { discovery, source, fs, node, bridge: 3 });
  assert.deepEqual(repaired, { ...installed, status: 'repaired' });
  const record = await readCompanionDiscovery(discovery);
  assert.equal(record.node, node);
  assert.equal(record.entry, repaired.entry);
  for (const browser of [chrome, firefox]) {
    const launcher = await fs.readFile(browser.launcher, 'utf8');
    assert.ok(launcher.includes(`exec '${node}' '${repaired.entry}'`));
    assert.ok(!launcher.includes(oldNode));
  }
});

test('an older installer registers a new browser and alias against the newer runtime', async (t) => {
  const { discovery, plan, setVersion, source } = await fixture(t);
  const chrome = plan();
  const firefox = plan({ browser: 'firefox', profile: 'work', extensionId: 'fixture@local' });
  const installed = await registerBrowser(chrome, { source, bridge: 5 });
  const original = await readCompanionDiscovery(discovery);
  const chromeLauncher = await fs.readFile(chrome.launcher, 'utf8');
  const runtime = await fs.readFile(installed.entry, 'utf8');
  await setVersion('1.8.0');
  const noCopy = { ...fs, cp: () => assert.fail('the older runtime must never be staged') };
  const newer = await registerBrowser(firefox, { source, fs: noCopy, bridge: 4 });
  assert.deepEqual(newer, { ...installed, status: 'newer-present' });
  const record = await readCompanionDiscovery(discovery);
  assert.deepEqual(record, {
    ...original,
    browsers: [...original.browsers, { name: 'firefox', alias: 'work', manifest: firefox.manifest }],
  });
  assert.deepEqual(JSON.parse(await fs.readFile(firefox.manifest, 'utf8')), firefox.config);
  assert.ok((await fs.readFile(firefox.launcher, 'utf8')).includes(`exec '${original.node}' '${original.entry}'`));
  assert.equal(await fs.readFile(chrome.launcher, 'utf8'), chromeLauncher);
  assert.equal(await fs.readFile(installed.entry, 'utf8'), runtime);
});

test('an older installer fails a registration clearly when the newer runtime is unusable', async (t) => {
  const { discovery, plan, setVersion, source } = await fixture(t);
  const installed = await registerBrowsers([], { discovery, source, fs, bridge: 5 });
  const before = await fs.readFile(discovery, 'utf8');
  await fs.rm(installed.entry);
  await setVersion('1.8.0');
  const firefox = plan({ browser: 'firefox', extensionId: 'fixture@local' });
  const older = { discovery, source, fs, bridge: 4 };
  await assert.rejects(registerBrowsers([firefox], older), /registration was not made.*newer runtime/i);
  assert.deepEqual(await registerBrowsers([], older), { ...installed, status: 'newer-present' });
  await assert.rejects(fs.access(firefox.manifest), { code: 'ENOENT' });
  await assert.rejects(fs.access(firefox.launcher), { code: 'ENOENT' });
  assert.equal(await fs.readFile(discovery, 'utf8'), before);
});

test('an invalid retained registration leaves every requested and retained launcher untouched', async (t) => {
  const { discovery, plan, setVersion, source } = await fixture(t);
  const chrome = plan();
  const first = plan({ profile: 'first' });
  const broken = plan({ browser: 'firefox', extensionId: 'fixture@local' });
  const options = { discovery, source, bridge: 3 };
  const installed = await registerBrowsers([first, broken, chrome], options);
  const { name, path } = broken.config;
  await fs.writeFile(broken.manifest, JSON.stringify({ name, path }));
  const paths = [discovery, first.launcher, broken.launcher, chrome.launcher, chrome.manifest];
  const before = await Promise.all(paths.map((file) => fs.readFile(file, 'utf8')));
  await setVersion('2.0.0');
  const writes = [];
  const tracing = {
    ...fs,
    rename: async (from, to) => {
      if (to !== join(dirname(discovery), 'install.lock')) writes.push(to);
      return fs.rename(from, to);
    },
  };
  await assert.rejects(registerBrowsers([chrome], { ...options, fs: tracing }), /Invalid native host identity/);
  assert.deepEqual(await Promise.all(paths.map((file) => fs.readFile(file, 'utf8'))), before);
  assert.deepEqual(writes, [], 'registration validation finishes before staging or writing');
  assert.ok((await fs.readFile(chrome.launcher, 'utf8')).includes(installed.entry));
});

test('a failing retained launcher write restores earlier changes and keeps discovery on the old runtime', async (t) => {
  const { discovery, plan, setVersion, source } = await fixture(t);
  const requested = plan({ profile: 'requested' });
  const retained = plan({ browser: 'firefox', extensionId: 'fixture@local' });
  const added = plan({ profile: 'added' });
  const options = { discovery, source, bridge: 3 };
  await registerBrowsers([requested, retained], options);
  const paths = [discovery, requested.launcher, retained.launcher];
  const before = await Promise.all(paths.map((file) => fs.readFile(file, 'utf8')));
  await setVersion('2.0.0');
  const failing = {
    ...fs,
    rename: async (from, to) => {
      if (to === retained.launcher) throw new Error('retained launcher write failed');
      return fs.rename(from, to);
    },
  };
  await assert.rejects(
    registerBrowsers([requested, added], { ...options, fs: failing }),
    /retained launcher write failed/,
  );
  assert.deepEqual(await Promise.all(paths.map((file) => fs.readFile(file, 'utf8'))), before);
  await assert.rejects(fs.access(added.launcher), { code: 'ENOENT' });
  await assert.rejects(fs.access(added.manifest), { code: 'ENOENT' });
  const upgraded = await registerBrowsers([requested, added], options);
  assert.equal(upgraded.status, 'upgraded');
  for (const browser of [requested, retained, added]) {
    assert.ok((await fs.readFile(browser.launcher, 'utf8')).includes(upgraded.entry));
  }
});

test('an upgrade restores original manifest bytes when discovery publication fails', async (t) => {
  const { plan, discovery, source, setVersion } = await fixture(t);
  const chrome = plan();
  const options = { source, bridge: 3 };
  await registerBrowser(chrome, options);
  const manifest = JSON.stringify(chrome.config);
  await fs.writeFile(chrome.manifest, manifest);
  const oldDiscovery = await fs.readFile(discovery, 'utf8');
  const oldLauncher = await fs.readFile(chrome.launcher, 'utf8');
  await setVersion('2.0.0');
  const publishError = new Error('discovery publish denied');
  const failing = {
    ...fs,
    rename: (from, to) => {
      if (to === discovery) throw publishError;
      return fs.rename(from, to);
    },
    rm: (file, options) => {
      if (file.startsWith(discovery + '.') && file.endsWith('.tmp')) return Promise.reject(new Error('cleanup denied'));
      return fs.rm(file, options);
    },
  };
  await assert.rejects(
    registerBrowser(plan({ extensionId: 'b'.repeat(32) }), { ...options, fs: failing }),
    (error) => error === publishError,
  );
  assert.equal(await fs.readFile(discovery, 'utf8'), oldDiscovery);
  assert.equal(await fs.readFile(chrome.launcher, 'utf8'), oldLauncher);
  assert.equal(await fs.readFile(chrome.manifest, 'utf8'), manifest);
});

test('a failed rollback reports both errors and still restores other launchers', async (t) => {
  const { plan, discovery, source, setVersion } = await fixture(t);
  const chrome = plan();
  const firefox = plan({ browser: 'firefox', extensionId: 'fixture@local' });
  const options = { discovery, source, bridge: 3 };
  await registerBrowser(chrome, options);
  const oldDiscovery = await fs.readFile(discovery, 'utf8');
  const oldLauncher = await fs.readFile(chrome.launcher, 'utf8');
  await setVersion('2.0.0');
  const publishError = new Error('discovery publish denied');
  const rollbackError = new Error('manifest removal denied');
  const failing = {
    ...fs,
    rename: (from, to) => {
      if (to === discovery) throw publishError;
      return fs.rename(from, to);
    },
    rm: (file, options) => {
      if (file === firefox.manifest) throw rollbackError;
      return fs.rm(file, options);
    },
  };
  await assert.rejects(registerBrowsers([chrome, firefox], { ...options, fs: failing }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [publishError, rollbackError]);
    return true;
  });
  assert.equal(await fs.readFile(discovery, 'utf8'), oldDiscovery);
  assert.equal(await fs.readFile(chrome.launcher, 'utf8'), oldLauncher);
  await assert.rejects(fs.access(firefox.launcher), { code: 'ENOENT' });
});

test('preflight prevents two user-data directories from claiming one launcher', async (t) => {
  const { discovery, home, plan, source } = await fixture(t);
  const first = plan({ userDataDir: join(home, 'first browser') });
  const second = plan({ userDataDir: join(home, 'second browser') });
  await assert.rejects(registerBrowsers([first, second], { discovery, source, fs }), /already serves/);
  for (const file of [discovery, first.launcher, first.manifest, second.manifest]) {
    await assert.rejects(fs.access(file), { code: 'ENOENT' });
  }
});
