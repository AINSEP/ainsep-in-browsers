import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { expectedArchiveFiles as applyArchiveChanges } from '../../archive-baseline.mjs';
import { assertBrowserPackage } from '../../browser-package.mjs';

const runFile = promisify(execFile);
const releaseScript = 'scripts/release.mjs';
const browserHelper = 'scripts/test-browser.mjs';
const extension = 'src';
const companion = 'src/companion';
const shim = 'apps/chrome-native-host/ainsep.mjs';
const chromeOverlay = extension + '/chrome/manifest.json';
const firefoxOverlay = extension + '/firefox/manifest.json';
const releaseScripts = [releaseScript, 'scripts/build-files.mjs', 'scripts/build-imports.mjs', 'scripts/build-manifest.mjs'];
const release = 'ainsep-in-browsers-1.2.3';
const shared = 'ainsep-shared-installer.tar.gz';
const version = '1.2.3';
const chromeManifest = {
  manifest_version: 3, name: 'Release fixture', version,
  background: { service_worker: 'platform/background.js' }, side_panel: { default_path: 'platform/panel.html' },
};
const firefoxManifest = {
  manifest_version: 3, name: 'Release fixture in Firefox', version,
  background: { page: 'platform/background.html' },
  sidebar_action: { default_panel: 'platform/panel.html', default_icon: 'core/icons/panel.svg' },
  browser_specific_settings: { gecko: { id: 'ainsep-in-firefox@ainsep.local' } },
};
const packageMetadata = { type: 'module' };

const expectedArchiveFiles = {
  'README.md': 'Release fixture',
  'docs/parity.md': 'Parity fixture',
  'agent-plugin/README.md': 'Plugin fixture',
  'agent-plugin/.agents/plugins/marketplace.json': '{}',
  'agent-plugin/ainsep-browser/.claude-plugin/plugin.json': JSON.stringify({ version }),
  'agent-plugin/ainsep-browser/plugin.json': JSON.stringify({ version }),
  'agent-plugin/ainsep-browser/mcp.json': '{}',
  'agent-plugin/ainsep-browser/.mcp.json': '{}',
  'agent-plugin/ainsep-browser/launch-mcp.mjs': 'Launcher fixture',
  'agent-plugin/ainsep-browser/skills/ainsep-browser/SKILL.md': 'Skill fixture',
  'docs/extension.md': 'Extension fixture',
  'docs/companion.md': 'Companion fixture',
  [extension + '/chrome/background.js']: '// extension worker',
  [extension + '/chrome/panel.html']: '<title>Panel</title>',
  [extension + '/firefox/background.html']: '<title>Background</title>',
  [extension + '/firefox/panel.html']: '<title>Panel</title>',
  [extension + '/core/icons/panel.svg']: '<svg></svg>',
  [companion + '/ainsep.mjs']: '// companion entry',
  'apps/chrome-native-host/README.md': 'Compatibility guide fixture',
  [shim]: '// compatibility entry',
};

async function write(path, content, options) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, options);
}

async function fixture(t, { toolsVersion = version } = {}) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'ainsep-release-test-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'checkout');
  const staging = join(temp, 'staging');
  const env = { ...process.env, TMPDIR: staging, AINSEP_COVERAGE_SOURCE: root };
  const ignoredFiles = ['node_modules/dependency.js', '.secret.js', 'test/no.test.mjs', 'test/no.spec.mjs', 'notes.txt', 'test-browser.mjs'];
  const files = { ...expectedArchiveFiles, ...Object.fromEntries(ignoredFiles.map((file) => [extension + '/core/' + file, 'excluded'])) };
  const tools = extension + '/protocol/tools.js';
  if (toolsVersion !== null) files[tools] = `export const ainsepVersion = ${JSON.stringify(toolsVersion)};`;
  const put = (path, content, options) => write(join(root, path), content, options);
  const json = (path, value) => put(path, JSON.stringify(value));
  await Promise.all([
    mkdir(staging, { recursive: true }),
    mkdir(join(root, 'scripts'), { recursive: true }),
    mkdir(join(root, extension, 'protocol'), { recursive: true }),
    mkdir(join(root, extension, 'webext'), { recursive: true }),
    ...Object.entries(files).map(([path, content]) => put(path, content)),
    json('package.json', { version }),
    json(extension + '/core/manifest.base.json', { manifest_version: 3 }),
    json(chromeOverlay, { ...chromeManifest, version: undefined }),
    json(firefoxOverlay, { ...firefoxManifest, version: undefined }),
    json(extension + '/manifest.json', { ...chromeManifest, name: 'Stale Chrome manifest' }),
    json(extension + '/manifest.firefox.json', { ...firefoxManifest, name: 'Stale Firefox manifest' }),
    json(extension + '/package.json', packageMetadata),
  ]);
  await Promise.all([
    ...[...releaseScripts, 'scripts/cli-entry.mjs'].map((file) => copyFile(new URL('../../../' + file, import.meta.url), join(root, file))),
    copyFile(new URL('../../../' + browserHelper, import.meta.url), join(root, browserHelper)),
    symlink(fileURLToPath(new URL('../../../node_modules', import.meta.url)), join(root, 'node_modules'), 'dir'),
    put('scripts/lint-firefox.mjs', `
      import assert from 'node:assert/strict';
      import { readFile } from 'node:fs/promises';
      import { join } from 'node:path';
      assert.equal(JSON.parse(await readFile(join(process.argv[2], 'manifest.json'))).name, 'Release fixture in Firefox');
    `),
  ]);
  // Measure the real builder and keep the fixture tool version intact.
  if (env.AINSEP_COVERAGE_INSTRUMENTED) {
    const prepared = join(temp, 'instrumented');
    await mkdir(join(prepared, 'scripts'), { recursive: true });
    await Promise.all(releaseScripts.map((file) => copyFile(join(env.AINSEP_COVERAGE_INSTRUMENTED, file), join(prepared, file))));
    if (toolsVersion !== null) await write(join(prepared, tools), files[tools]);
    env.AINSEP_COVERAGE_INSTRUMENTED = prepared;
  }
  return {
    root, temp, staging, put, json,
    dist: join(root, 'dist/release'),
    run: (args = [], extraEnv = {}) => runFile(process.execPath, [releaseScript, ...args], { cwd: root, env: { ...env, ...extraEnv } }),
    remove: (path) => rm(join(root, path)),
  };
}

async function unpackFile(archive, name) {
  const { stdout } = await runFile('unzip', ['-p', archive, name]);
  return stdout;
}

test('importing the release command leaves staging and published archives untouched', async (t) => {
  const build = await fixture(t);
  await runFile(process.execPath, ['--input-type=module', '--eval', `await import('./${releaseScript}');`], {
    cwd: build.root,
  });
  assert.deepEqual(await readdir(build.staging), []);
  await assert.rejects(readdir(build.dist), { code: 'ENOENT' });
});

test('release archives are reproducible, contain the right manifests, and exclude local files', async (t) => {
  const build = await fixture(t);
  const chromeWithIcons = { ...chromeManifest, action: { default_icon: 'core/icons/panel.svg' }, icons: { 16: 'core/icons/panel.svg' } };
  await build.json(chromeOverlay, chromeWithIcons);
  await build.put(extension + '/core/icons/Z.svg', '<svg></svg>');
  await runFile('mkfifo', [join(build.root, extension, 'core/ignored.js')]);
  await build.run();
  const names = ['chrome.zip', 'firefox.xpi', 'agent-plugin.zip', 'portable.zip'];
  const artifacts = names.map((suffix) => `${release}-${suffix}`);
  const checksumFile = join(build.dist, release + '.sha256');
  const checksums = await readFile(checksumFile, 'utf8');
  assert.deepEqual(await readdir(build.dist), [...artifacts, release + '.sha256', shared, shared + '.sha256'].sort());
  for (const name of artifacts) {
    const bytes = await readFile(join(build.dist, name));
    assert.ok(checksums.split('\n').includes(createHash('sha256').update(bytes).digest('hex') + '  ' + name));
  }
  const [chrome, firefox, agent, portable] = artifacts.map((name) => join(build.dist, name));
  const checksum = await assertSharedArchive(build.dist, { chrome, firefox });
  assert.deepEqual(JSON.parse(await unpackFile(chrome, 'manifest.json')), chromeWithIcons);
  assert.deepEqual(JSON.parse(await unpackFile(firefox, 'manifest.json')), firefoxManifest);
  assert.deepEqual(JSON.parse(await unpackFile(portable, extension + '/package.json')), packageMetadata);
  assert.deepEqual(JSON.parse(await unpackFile(portable, 'package.json')), { version });
  assert.equal(await unpackFile(agent, 'skills/ainsep-browser/SKILL.md'), 'Skill fixture');
  assert.equal(await unpackFile(agent, 'launch-mcp.mjs'), 'Launcher fixture');
  assert.equal(await unpackFile(agent, 'mcp.json'), '{}');
  const { stdout: pluginEntries } = await runFile('unzip', ['-Z1', agent]);
  assert.doesNotMatch(pluginEntries, /(?:^|\/)src\//m, 'the plugin never packages the companion sources');
  const { stdout: entries } = await runFile('unzip', ['-Z1', chrome]);
  assert.match(entries, /^core\/icons\/Z\.svg$/m);
  assert.doesNotMatch(entries, /node_modules|\.secret|\.test\.|\.spec\.|notes\.txt|ignored\.js|test-browser\.mjs|manifest\.firefox\.json|package\.json/);
  assert.doesNotMatch(entries, /manifest\.base\.json|^platform\/manifest\.json$|^firefox\//m);
  await build.run();
  assert.equal(await readFile(checksumFile, 'utf8'), checksums);
  assert.equal(await readFile(join(build.dist, shared + '.sha256'), 'utf8'), checksum);
  assert.deepEqual(await readdir(build.staging), []);
});

async function assertSharedArchive(dist, { chrome, firefox }) {
  const file = join(dist, shared);
  const checksum = await readFile(file + '.sha256', 'utf8');
  const digest = createHash('sha256').update(await readFile(file)).digest('hex');
  assert.equal(checksum, digest + '  ' + shared + '\n');
  const { stdout } = await runFile('tar', ['-tzf', file]);
  assert.deepEqual(stdout.trim().split('\n'), [
    'extensions/chrome.zip', 'extensions/firefox.xpi', 'package.json',
    'src/companion/ainsep.mjs', 'src/package.json', 'src/protocol/tools.js',
  ]);
  for (const [member, archive] of [['chrome.zip', chrome], ['firefox.xpi', firefox]]) {
    const { stdout: packed } = await runFile('tar', ['-xOzf', file, 'extensions/' + member], { encoding: 'buffer' });
    assert.deepEqual(packed, await readFile(archive));
  }
  return checksum;
}

test('release builder rejects invalid manifest identity, versions, and package settings', { concurrency: 3 }, async (t) => {
  const cases = [
    ['Chrome V2', chromeOverlay, { ...chromeManifest, manifest_version: 2 }, /versioned Manifest V3/],
    ['Chrome version mismatch', chromeOverlay, { ...chromeManifest, version: '2.0.0' }, /versioned Manifest V3/],
    ['missing root version', 'package.json', {}, /versioned Manifest V3/],
    ['invalid root version', 'package.json', { version: 'next' }, /versioned Manifest V3/],
    ['package version mismatch', extension + '/package.json', { ...packageMetadata, version: '2.0.0' }, /source package must use module type/],
    ['CommonJS package', extension + '/package.json', { ...packageMetadata, type: 'commonjs' }, /source package must use module type/],
    ['Firefox V2', firefoxOverlay, { ...firefoxManifest, manifest_version: 2 }, /stable add-on ID/],
    ['Firefox version mismatch', firefoxOverlay, { ...firefoxManifest, version: '2.0.0' }, /stable add-on ID/],
    ['missing Firefox name', firefoxOverlay, { ...firefoxManifest, name: undefined }, /stable add-on ID/],
    ['blank Firefox name', firefoxOverlay, { ...firefoxManifest, name: ' ' }, /stable add-on ID/],
    ['missing Firefox browser settings', firefoxOverlay, { ...firefoxManifest, browser_specific_settings: undefined }, /stable add-on ID/],
    ['missing Firefox Gecko settings', firefoxOverlay, { ...firefoxManifest, browser_specific_settings: {} }, /stable add-on ID/],
    ['missing Firefox add-on ID', firefoxOverlay, { ...firefoxManifest, browser_specific_settings: { gecko: {} } }, /stable add-on ID/],
    ['wrong Firefox add-on ID', firefoxOverlay, { ...firefoxManifest, browser_specific_settings: { gecko: { id: 'wrong@ainsep.local' } } }, /stable add-on ID/],
  ];
  await Promise.all(cases.map(([name, file, data, error]) => t.test(name, async (subtask) => {
    const build = await fixture(subtask);
    await build.json(file, data);
    await assert.rejects(build.run(), { stderr: error });
  })));
});

test('release builder verifies packaged entry points and refuses symbolic links', { concurrency: 3 }, async (t) => {
  const cases = [
    ['missing Chrome background', (build) => build.json(chromeOverlay, { ...chromeManifest, background: undefined }), /Chrome manifest entry/],
    ['missing Chrome panel', (build) => build.json(chromeOverlay, { ...chromeManifest, side_panel: undefined }), /Chrome manifest entry/],
    ['Chrome manifest path escapes the package', (build) => build.json(chromeOverlay, { ...chromeManifest, background: { service_worker: '../private.js' } }), /Chrome manifest entry/],
    ['missing icon in the icon map', (build) => build.json(chromeOverlay, { ...chromeManifest, action: { default_icon: { 16: 'missing.svg' } } }), /Chrome manifest entry/],
    ['missing Firefox icon', (build) => build.remove(extension + '/core/icons/panel.svg'), /Firefox manifest entry/],
    ['missing companion entry point', (build) => build.remove(companion + '/ainsep.mjs'), /portable companion is missing its entry point/],
    ['symbolic link inside the extension', (build) => symlink('../chrome/background.js', join(build.root, extension, 'core/alias.js')), /Resolve the symbolic link before packaging core\/alias\.js/],
  ];
  await Promise.all(cases.map(([name, change, error]) => t.test(name, async (subtask) => {
    const build = await fixture(subtask);
    await change(build);
    await assert.rejects(build.run(), { stderr: error });
  })));
  await t.test('tool version mismatch removes staging without publishing', async (subtask) => {
    const build = await fixture(subtask, { toolsVersion: '2.0.0' });
    await assert.rejects(build.run(), { stderr: /companion version must match/ });
    assert.deepEqual(await readdir(build.staging), []);
    await assert.rejects(readdir(build.dist), { code: 'ENOENT' });
  });
});

test('release verifies staged module syntax and package-local imports before publishing', async (t) => {
  const build = await fixture(t);
  const worker = extension + '/chrome/background.js';
  await build.put(worker, 'export const broken = ;');
  await assert.rejects(build.run(), { stderr: /platform\/background\.js:1.*Unexpected token/ });
  await build.put(worker, "import './missing.js';");
  await assert.rejects(build.run(), { stderr: /platform\/background\.js references \.\/missing\.js/ });
  assert.deepEqual(await readdir(build.staging), []);
  await assert.rejects(readdir(build.dist), { code: 'ENOENT' });
});

test('release refuses a missing tool manifest before publishing', async (t) => {
  const build = await fixture(t, { toolsVersion: null });
  await assert.rejects(build.run(), { stderr: /ENOENT.*protocol\/tools\.js/ });
  assert.deepEqual(await readdir(build.staging), []);
  await assert.rejects(readdir(build.dist), { code: 'ENOENT' });
});

test('release publishes the full archive set with the verified tool manifest', async (t) => {
  const build = await fixture(t);
  await build.run();
  assert.equal((await readdir(build.dist)).length, 7);
});

test('archiving fails clearly with an unavailable or unsuccessful zip command and removes staging', async (t) => {
  const build = await fixture(t);
  const path = join(build.temp, 'bin');
  await mkdir(path);
  await assert.rejects(build.run([], { PATH: path }), { stderr: /spawnSync zip ENOENT/ });
  await write(join(path, 'zip'), '#!/bin/sh\nexit 17\n', { mode: 0o700 });
  await assert.rejects(build.run([], { PATH: path }), { stderr: /zip exited with status 17/ });
  assert.deepEqual(await readdir(build.staging), []);
  await assert.rejects(readdir(build.dist), { code: 'ENOENT' });
});

test('release smoke flags pass the unpacked extension and portable archive to their runners before publishing', async (t) => {
  const build = await fixture(t);
  const mac = process.platform === 'darwin';
  const browser = mac
    ? 'Chromium.app/Contents/MacOS/Chromium'
    : 'bin/chromium';
  await build.put(browser, '#!/bin/sh\nexit 21\n', { mode: 0o700 });
  if (mac) {
    await build.put('Chromium.app/Contents/Info.plist',
      '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict></plist>');
  }
  await build.put('test/e2e/sidebar-preferences.mjs', 'export {}');
  await build.put('test/fixtures/pseudo-language.mjs', 'export {}');
  await build.put('test/e2e/smoke.mjs', `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { join } from 'node:path';
    const { AINSEP_EXTENSION_DIR, AINSEP_CHROME } = process.env;
    assert.equal(JSON.parse(await readFile(join(AINSEP_EXTENSION_DIR, 'manifest.json'))).name, 'Release fixture');
    assert.equal(JSON.parse(await readFile('src/package.json')).type, 'module');
    assert.match(await readFile('scripts/test-browser.mjs', 'utf8'), /selectTestChromium/);
    assert.equal(await readFile('test/e2e/sidebar-preferences.mjs', 'utf8'), 'export {}');
    assert.equal(await readFile('test/fixtures/pseudo-language.mjs', 'utf8'), 'export {}');
    assert.equal(AINSEP_CHROME, ${JSON.stringify(join(build.root, browser))});
    console.log('checked Chrome fixture');
  `);
  await build.put('test/e2e/firefox-smoke.mjs', `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    assert.match(process.argv[2], /portable\\.zip$/);
    assert.equal((await readFile(process.argv[2])).subarray(0, 2).toString(), 'PK');
    console.log('checked Firefox fixture');
  `);
  const { stdout } = await build.run(['--smoke', '--smoke-firefox'], { AINSEP_CHROME: join(build.root, browser) });
  assert.match(stdout, /checked Chrome fixture/);
  assert.match(stdout, /checked Firefox fixture/);
  assert.equal((await readdir(build.dist)).length, 7);
  assert.deepEqual(await readdir(build.staging), []);
});

test('release archive file lists match the Phase 1 baselines', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ainsep-release-baseline-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = new URL('../../../', import.meta.url);
  const paths = ['README.md', 'package.json', 'apps', 'src', 'agent-plugin', 'docs', browserHelper,
    'scripts/lint-firefox.mjs', 'scripts/cli-entry.mjs', ...releaseScripts];
  await Promise.all(paths.map((path) => cp(new URL(path, checkout), join(root, path), { recursive: true })));
  await symlink(fileURLToPath(new URL('node_modules', checkout)), join(root, 'node_modules'), 'dir');
  await runFile(process.execPath, [releaseScript], {
    cwd: root, env: { ...process.env, AINSEP_COVERAGE_SOURCE: root },
  });
  const expected = JSON.parse(await readFile(new URL('test/fixtures/phase-1-baseline/archive-files.json', checkout)));
  for (const [name, files] of Object.entries(expected)) {
    const { stdout } = await runFile('unzip', ['-Z1', join(root, 'dist/release', name)]);
    const actual = stdout.trim().split('\n').filter((file) => !file.endsWith('/')).sort();
    assert.deepEqual(actual, applyArchiveChanges(name, files), name);
    await assertArchivedBrowserPackages(root, name, actual);
  }
  await assertOfflineSharedCli(root);
});

async function assertArchivedBrowserPackages(root, name, files) {
  if (name.endsWith('-agent-plugin.zip')) return;
  const directory = join(root, 'Extracted ' + name);
  await runFile('unzip', ['-q', join(root, 'dist/release', name), '-d', directory]);
  if (name.endsWith('-chrome.zip')) await assertBrowserPackage(directory, files, 'chrome');
  else if (name.endsWith('-firefox.xpi')) await assertBrowserPackage(directory, files, 'firefox');
  else {
    for (const [browser, prefix] of [['chrome', 'apps/chrome-extension/'], ['firefox', 'apps/firefox-extension/']]) {
      const entries = files.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length));
      await assertBrowserPackage(join(directory, prefix), entries, browser);
    }
    await assertPortableCli(directory, root);
  }
}

async function assertPortableCli(directory, cwd) {
  const args = ['install', 'ainsep-in-firefox@ainsep.local', '--browser', 'firefox'];
  const canonicalEntry = 'src/companion/ainsep.mjs';
  const env = { ...process.env, HOME: join(cwd, 'Fixture home') };
  const invoke = (file, args) => runFile(process.execPath, [join(directory, file), ...args], { cwd, env });
  const dryRun = [...args, '--dry-run'];
  const [canonical, compatibility] = await Promise.all([invoke(canonicalEntry, dryRun), invoke(shim, dryRun)]);
  assert.equal(canonical.stdout, compatibility.stdout);
  assert.deepEqual(JSON.parse(compatibility.stdout).config.allowed_extensions, ['ainsep-in-firefox@ainsep.local']);
  await invoke(shim, args);
  const { stdout } = await invoke(canonicalEntry, ['locate']);
  const discovery = JSON.parse(stdout);
  const rootPackage = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'));
  assert.equal(discovery.version, rootPackage.version, 'the installed package has the root version even when extracted');
  const base = join(env.HOME, '.local/share/ainsep', 'companion', discovery.version, `bridge-${discovery.bridgeVersion}`);
  assert.equal(discovery.entry, join(base, canonicalEntry));
  await runFile(discovery.node, [discovery.entry, 'locate'], { env, cwd });
  assert.equal(discovery.browsers[0].manifest, JSON.parse(canonical.stdout).manifest);
}

async function assertOfflineSharedCli(root) {
  const backup = join(root, 'dist/release', shared);
  const env = { ...process.env, HOME: join(root, 'Offline fixture home') };
  const bootstrap = join(root, 'src/companion/self-install.mjs');
  const invoke = () => runFile(process.execPath, [bootstrap, '--archive', backup, '--', '--browser', 'firefox'], { env, cwd: root });
  const installed = JSON.parse((await invoke()).stdout);
  assert.equal(installed.status, 'installed');
  assert.equal(JSON.parse((await invoke()).stdout).status, 'unchanged');
  const file = join(env.HOME, '.local/share/ainsep/companion.json');
  const newer = { ...JSON.parse(await readFile(file, 'utf8')), version: '999.0.0' };
  const original = JSON.stringify(newer);
  await writeFile(file, original);
  assert.deepEqual(JSON.parse((await invoke()).stdout), { ...installed, status: 'newer-present', version: newer.version });
  assert.equal(await readFile(file, 'utf8'), original);
}

test('the shared archive keeps protocol runtime sources and leaves browser assets in their packages', async (t) => {
  const build = await fixture(t);
  const stylesheet = 'protocol/theme.css';
  const css = ':root { color: black; }';
  await build.put(extension + '/' + stylesheet, css);
  await build.put(extension + '/protocol/data/defaults.json', '{}');
  await build.put(extension + '/protocol/runtime.mjs', 'export {};');
  await build.run();
  const { stdout } = await runFile('tar', ['-tzf', join(build.dist, shared)]);
  const members = stdout.trim().split('\n');
  assert.ok(members.includes('src/protocol/tools.js'));
  assert.ok(members.includes('src/protocol/runtime.mjs'));
  assert.ok(members.includes('src/protocol/data/defaults.json'));
  assert.ok(!members.includes('src/' + stylesheet), 'bootstrap rejects protocol stylesheets');
  assert.equal(await unpackFile(join(build.dist, release + '-chrome.zip'), stylesheet), css);
  assert.equal(await unpackFile(join(build.dist, release + '-portable.zip'), 'src/' + stylesheet), css);
});
