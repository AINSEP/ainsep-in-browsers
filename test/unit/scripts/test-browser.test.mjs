import assert from 'node:assert/strict';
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
