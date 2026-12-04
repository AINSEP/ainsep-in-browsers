import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { appendProbeSource, selectTestChromium } from '../../../scripts/test-browser.mjs';

const mac = process.platform === 'darwin';
const supported = mac || process.platform === 'linux';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ainsep-test-browser-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function executable(path) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  return path;
}

test('browser test launchers reject the regular Chrome binary even through a symlink', { skip: !supported }, async (t) => {
  const root = await fixture(t);
  const stable = await executable(mac
    ? join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')
    : join(root, 'opt', 'google', 'chrome', 'chrome'));
  const alias = join(root, 'setup', ...(mac
    ? ['Chromium.app', 'Contents', 'MacOS', 'Chromium'] : ['chrome-linux64', 'chrome']));
  await mkdir(dirname(alias), { recursive: true });
  await symlink(stable, alias);
  await assert.rejects(selectTestChromium(stable), /cannot be used/);
  await assert.rejects(selectTestChromium(alias), /cannot be used/);
});

test('browser tests accept a standalone testing binary and discover the cached Playwright browser', { skip: !supported }, async (t) => {
  const root = await fixture(t);
  const revision = join(root, 'chromium-1234');
  const bundle = join(revision, `chrome-mac-${process.arch}`, 'Google Chrome for Testing.app', 'Contents');
  const browser = await executable(mac ? join(bundle, 'MacOS', 'Google Chrome for Testing') : join(revision, 'chrome-linux64', 'chrome'));
  if (mac) await writeFile(join(bundle, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.google.chrome.for.testing</string></dict></plist>');
  await mkdir(join(root, 'chromium-9876'));
  await mkdir(join(root, 'chromium-invalid'));
  await writeFile(join(root, 'chromium-9999'), 'not a directory');
  const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
  process.env.PLAYWRIGHT_BROWSERS_PATH = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previous;
  });
  assert.equal(await selectTestChromium(browser), browser);
  assert.equal(await selectTestChromium(''), browser);
  await rm(root, { recursive: true });
  await assert.rejects(selectTestChromium(''), /No Playwright Chromium browser was found/, 'a missing cache reports the configured browser options');
});

test('smoke coverage stores a probe only when DevTools returns its source', () => {
  const scripts = [];
  const probe = { scriptId: '7', functions: [] };
  appendProbeSource(scripts, probe, undefined);
  appendProbeSource(scripts, probe, { scriptSource: '' });
  assert.deepEqual(scripts, [], 'unavailable and empty source are skipped');
  appendProbeSource(scripts, probe, { scriptSource: 'function probe() {}' });
  assert.deepEqual(scripts, [{ ...probe, source: 'function probe() {}' }], 'the original probe metadata accompanies its source');
});

function browserPorts(platform, options) {
  return {
    process: { platform, arch: 'arm64', env: {} },
    realpath: async (file) => file,
    access: async () => {},
    stat: async () => ({ isFile: () => true }),
    runFile: async () => ({ stdout: 'org.chromium.Chromium\n' }),
    homedir: () => '/home/tester',
    readdir: async () => [],
    ...options,
  };
}

test('browser validation uses the resolved executable and rejects unsupported binaries', async () => {
  const binary = join('/fixture', 'chromium');
  const io = browserPorts('linux', {
    process: { platform: 'linux', env: { AINSEP_CHROME: 'configured-alias' } },
    realpath: async (path) => {
      assert.equal(path, 'configured-alias', 'the environment supplies the default configured path');
      return binary;
    },
    access: async (path, mode) => {
      assert.deepEqual([path, mode], [binary, constants.X_OK], 'executable permission applies to the resolved binary');
    },
  });
  assert.equal(await selectTestChromium(undefined, io), binary, 'a standalone Chromium binary is accepted');
  const testingBinary = join('/fixture', 'chrome-linux64', 'chrome');
  assert.equal(
    await selectTestChromium(testingBinary, browserPorts('linux')),
    testingBinary,
    'a Chrome for Testing executable in the expected directory is accepted',
  );

  const invalid = [
    [binary, browserPorts('linux', { stat: async () => ({ isFile: () => false }) })],
    [binary, browserPorts('win32')],
    [join('/fixture', 'chrome', 'chrome'), browserPorts('linux')],
    [join('/fixture', 'chrome-linux64', 'other'), browserPorts('linux')],
    [join('/fixture', 'Chrome.app', 'Contents', 'MacOS', 'Chrome'), browserPorts('darwin')],
    [join('/fixture', 'Chromium.app', 'Contents', 'MacOS', 'wrong-name'), browserPorts('darwin')],
  ];
  for (const [path, ports] of invalid) {
    await assert.rejects(
      selectTestChromium(path, ports),
      { message: /^AINSEP_CHROME cannot be used for browser tests\./ },
      `rejects ${path} on ${ports.process.platform}`,
    );
  }
});

test('macOS browser validation checks the bundle identifier without launching the browser', async () => {
  const contents = join('/fixture', 'Chromium.app', 'Contents');
  const binary = join(contents, 'MacOS', 'Chromium');
  let stdout = 'com.google.Chrome\n';
  const io = browserPorts('darwin', {
    runFile: async (command, args) => {
      assert.equal(command, '/usr/bin/plutil', 'the bundle metadata reader is used');
      assert.deepEqual(
        args,
        ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(contents, 'Info.plist')],
        'only the bundle identifier is requested',
      );
      return { stdout };
    },
  });
  await assert.rejects(
    selectTestChromium(binary, io),
    (error) => /Use Playwright/.test(error.cause.message),
    'the expected path cannot substitute for the bundle identifier',
  );
  stdout = 'org.chromium.Chromium\n';
  assert.equal(await selectTestChromium(binary, io), binary, 'the valid identifier may have surrounding whitespace');
});

test('Playwright discovery searches macOS bundles newest first and skips absent candidates', async () => {
  const cache = join('/home/tester', 'Library', 'Caches', 'ms-playwright');
  const directory = join(cache, 'chromium-2000', 'chrome-mac-arm64');
  const chromium = join(directory, 'Chromium.app', 'Contents', 'MacOS', 'Chromium');
  const tried = [];
  const io = browserPorts('darwin', {
    readdir: async (path, options) => {
      assert.equal(path, cache, 'macOS default cache uses the Library path');
      assert.deepEqual(options, { withFileTypes: true }, 'cache results include their entry types');
      return [
        { name: 'chromium-1000', isDirectory: () => true },
        { name: 'chromium-2000', isDirectory: () => true },
        { name: 'chromium-3000', isDirectory: () => false },
        { name: 'chromium-stable', isDirectory: () => true },
      ];
    },
    realpath: async (candidate) => {
      tried.push(candidate);
      if (candidate !== chromium) throw new Error('missing');
      return candidate;
    },
  });
  assert.equal(await selectTestChromium(undefined, io), chromium, 'the valid newer Chromium bundle is selected');
  assert.deepEqual(
    tried,
    [join(directory, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'), chromium],
    'the two supported bundle names are tried in order within that revision',
  );
});

test('Linux browser discovery respects configured and default cache roots', async () => {
  const caches = [
    [{ PLAYWRIGHT_BROWSERS_PATH: '/custom', XDG_CACHE_HOME: '/xdg' }, '/custom'],
    [{ XDG_CACHE_HOME: '/xdg' }, join('/xdg', 'ms-playwright')],
    [{}, join('/home/tester', '.cache', 'ms-playwright')],
  ];
  for (const [env, cache] of caches) {
    const io = browserPorts('linux', {
      process: { platform: 'linux', env },
      readdir: async (directory) => {
        assert.equal(directory, cache, 'discovery uses the selected cache root');
        throw new Error('cache absent');
      },
    });
    await assert.rejects(
      selectTestChromium('', io),
      /No Playwright Chromium browser was found/,
      'an absent cache is reported',
    );
  }
});
