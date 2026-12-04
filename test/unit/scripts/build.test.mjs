import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolvePackagePath, verifyManifestFiles } from '../../../scripts/build-files.mjs';
import { extensionPath, generateManifest, readBuildMetadata, readJson } from '../../../scripts/build-manifest.mjs';
import { expectedBrowserFiles } from '../../archive-baseline.mjs';
import { assertBrowserPackage } from '../../browser-package.mjs';

const runFile = promisify(execFile);
const checkout = new URL('../../../', import.meta.url);
const fixtures = new URL('test/fixtures/phase-1-baseline/', checkout);
const extension = fileURLToPath(new URL(extensionPath, checkout));
const { version } = await readJson(new URL('package.json', checkout));
const browsers = ['chrome', 'firefox'];

for (const browser of browsers) {
  test(`${browser} release manifest matches the baseline and the source manifests`, async () => {
    const generated = await generateManifest(extension, browser, { version });
    const baseline = await readJson(new URL(`${browser}-manifest.json`, fixtures));
    if (browser === 'chrome') {
      baseline.background.service_worker = 'platform/background.js';
      baseline.side_panel.default_path = 'platform/panel.html';
    } else {
      baseline.background.page = 'platform/background.html';
      baseline.sidebar_action.default_panel = 'platform/panel.html';
      // Added after the Phase 1 baseline: AINSEP declares that it collects no data.
      baseline.browser_specific_settings.gecko.data_collection_permissions = { required: ['none'] };
    }
    for (const icons of [baseline.icons, baseline.action.default_icon]) {
      for (const size of Object.keys(icons)) icons[size] = 'core/' + icons[size];
    }
    if (browser === 'firefox') baseline.sidebar_action.default_icon = 'core/' + baseline.sidebar_action.default_icon;
    assert.deepEqual(generated, baseline);
    const base = await readJson(join(extension, 'core/manifest.base.json'));
    const overlay = await readJson(join(extension, browser, 'manifest.json'));
    const permissions = [...new Set([...(overlay.permissions ?? []), ...base.permissions])];
    assert.deepEqual(generated, { ...base, ...overlay, version, permissions });
  });
}

test('the Chrome dev public key pins the documented extension ID', async () => {
  const { key, ...manifest } = await generateManifest(extension, 'chrome', { version, mode: 'dev' });
  const der = Buffer.from(key, 'base64');
  const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
  assert.equal(publicKey.asymmetricKeyType, 'rsa');
  assert.equal(publicKey.asymmetricKeyDetails.modulusLength, 2048);
  const id = createHash('sha256')
    .update(der)
    .digest('hex')
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => 'abcdefghijklmnop'[Number.parseInt(digit, 16)]);
  const readme = await readFile(new URL('docs/extension.md', checkout), 'utf8');
  assert.equal(readme.match(/fixed dev extension ID is `([a-p]{32})`/)?.[1], id);
  assert.deepEqual(
    manifest,
    await generateManifest(extension, 'chrome', { version }),
    'the dev key is the only difference in the Chrome manifest',
  );
  assert.deepEqual(
    await generateManifest(extension, 'firefox', { version, mode: 'dev' }),
    await generateManifest(extension, 'firefox', { version }),
    'the Firefox manifest is identical in dev and release modes',
  );
});

test('manifest validation includes optional assets and resource patterns', () => {
  const manifest = {
    background: { service_worker: 'background.js', scripts: ['other.js'] },
    side_panel: { default_path: 'panel.html' },
    action: { default_popup: 'popup.html' },
    chrome_url_overrides: { newtab: 'new-tab.html' },
    content_scripts: [{ js: ['content.js'] }, { css: ['content.css'] }],
    options_ui: { page: 'options.html' },
    web_accessible_resources: [{ resources: ['icons/*.png', 'panel.html'] }],
  };
  const files = [
    'background.js',
    'other.js',
    'panel.html',
    'popup.html',
    'new-tab.html',
    'content.js',
    'content.css',
    'options.html',
    'icons/16.png',
  ];
  verifyManifestFiles(manifest, 'chrome', files);
  for (const file of files) {
    assert.throws(
      () =>
        verifyManifestFiles(
          manifest,
          'chrome',
          files.filter((entry) => entry !== file),
        ),
      /manifest entry/,
    );
  }
});

test('local asset paths resolve within the package', () => {
  assert.equal(resolvePackagePath('../icons/16.png', 'lib/panel.html'), 'icons/16.png');
  assert.equal(resolvePackagePath('/root%20asset.js?cache#id', 'lib/panel.html'), 'root asset.js');
  for (const path of ['', '#hash', '..', '../../outside.js', '//other.test/lib.js', './bad\\path.js']) {
    assert.equal(resolvePackagePath(path, 'panel.html'), undefined, path);
  }
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ainsep-build-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [
    'package.json',
    extensionPath,
    'agent-plugin/ainsep-browser',
    'scripts/build.mjs',
    'scripts/build-files.mjs',
    'scripts/build-imports.mjs',
    'scripts/build-manifest.mjs',
    'scripts/chrome-dev-key.json',
  ];
  await Promise.all(files.map((file) => cp(new URL(file, checkout), join(root, file), { recursive: true })));
  await symlink(fileURLToPath(new URL('node_modules', checkout)), join(root, 'node_modules'), 'dir');
  const args = (browser, mode) => ['scripts/build.mjs', '--browser', browser, '--mode', mode];
  return {
    root,
    dist: join(root, 'dist'),
    put: (file, source) => writeFile(join(root, file), source),
    remove: (file) => rm(join(root, file)),
    run: (browser = 'chrome', mode = 'release') => runFile(process.execPath, args(browser, mode), { cwd: root }),
    watch: () => spawn(process.execPath, [...args('chrome', 'dev'), '--watch'], { cwd: root }),
  };
}

test('dev and release unpacked builds use the extension archive file lists', async (t) => {
  const build = await fixture(t);
  const archives = await readJson(new URL('archive-files.json', fixtures));
  for (const mode of ['dev', 'release']) {
    await build.run('all', mode);
    for (const browser of browsers) {
      const directory = join(build.dist, browser);
      const ext = browser === 'chrome' ? 'zip' : 'xpi';
      const entries = await readdir(directory, { recursive: true, withFileTypes: true });
      const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
      const files = paths.map((path) => path.slice(directory.length + 1)).sort();
      assert.deepEqual(
        files,
        expectedBrowserFiles(archives[`ainsep-in-browsers-${version}-${browser}.${ext}`], browser),
      );
      await assertBrowserPackage(directory, files, browser);
      assert.deepEqual(
        await readJson(join(directory, 'manifest.json')),
        await generateManifest(extension, browser, { version, mode }),
        `${browser} ${mode} build writes the generated manifest`,
      );
    }
    if (mode === 'dev') await build.put('dist/chrome/stale.js', '// old output');
  }
});

test('the unpacked build fails on missing manifest and HTML assets', async (t) => {
  const build = await fixture(t);
  await build.remove(extensionPath + '/core/icons/128.png');
  await assert.rejects(build.run(), { stderr: /Chrome manifest entry.*icons\/128\.png/ });
  await build.put(extensionPath + '/core/icons/128.png', await readFile(join(extension, 'core/icons/128.png')));
  await build.remove(extensionPath + '/core/panel/panel.css');
  await assert.rejects(build.run('firefox'), { stderr: /panel\.html references \.\.\/core\/panel\/panel\.css/ });
  assert.deepEqual(await readdir(build.dist), []);
});

test('the unpacked build checks static imports and re-exports in packaged modules', async (t) => {
  const build = await fixture(t);
  const module = extensionPath + '/core/import-fixture.js';
  await build.put(module, "import\n './missing.js';");
  await assert.rejects(build.run(), { stderr: /import-fixture\.js references \.\/missing\.js/ });
  await build.put(module, "export * from '../../../package.json';");
  await assert.rejects(build.run(), { stderr: /does not resolve inside the package/ });
  await build.put(module, "/* import './missing.js'; */\nexport * from '../protocol/tools.js';");
  await build.run();
});

test('the unpacked build rejects drift in every checked version mirror', async (t) => {
  const build = await fixture(t);
  const jsonFiles = [
    extensionPath + '/package.json',
    'agent-plugin/ainsep-browser/plugin.json',
    'agent-plugin/ainsep-browser/.claude-plugin/plugin.json',
  ];
  for (const file of jsonFiles) {
    const source = await readJson(new URL(file, checkout));
    await build.put(file, JSON.stringify({ ...source, version: '1.0.0' }));
    await assert.rejects(build.run(), { stderr: /version.*(?:must match|must come from)/ });
    await assert.rejects(readBuildMetadata(build.root), /version.*(?:must match|must come from)/);
    await build.put(file, JSON.stringify(source));
  }
  await build.put(extensionPath + '/protocol/tools.js', "export const ainsepVersion = '1.0.0';");
  await assert.rejects(build.run(), { stderr: /companion version must match/ });
  await build.remove(extensionPath + '/protocol/tools.js');
  await assert.rejects(build.run(), { stderr: /ENOENT.*protocol\/tools\.js/ });
});

async function waitFor(condition, description) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, description);
    await delay(25);
  }
}

test('watch rebuilds after version drift is fixed and preserves the previous package on failure', async (t) => {
  const build = await fixture(t);
  const tools = extensionPath + '/protocol/tools.js';
  const source = await readFile(new URL(tools, checkout));
  const watcher = build.watch();
  let stdout = '';
  let stderr = '';
  watcher.stdout.on('data', (chunk) => (stdout += chunk));
  watcher.stderr.on('data', (chunk) => (stderr += chunk));
  try {
    await waitFor(() => stdout.includes(join(build.dist, 'chrome')), 'initial watch build');
    const manifest = join(build.dist, 'chrome/manifest.json');
    const first = await readFile(manifest, 'utf8');
    await build.put(tools, "export const ainsepVersion = '1.0.0';");
    await waitFor(() => stderr.includes('companion version must match'), 'watch reports the mismatch');
    assert.equal(await readFile(manifest, 'utf8'), first);
    stdout = '';
    await build.put(tools, source);
    await waitFor(() => stdout.includes(join(build.dist, 'chrome')), 'watch recovers');
    assert.equal(await readFile(manifest, 'utf8'), first);
  } finally {
    if (watcher.exitCode === null && watcher.signalCode === null) {
      const exited = once(watcher, 'exit');
      watcher.kill();
      await exited;
    }
  }
});
