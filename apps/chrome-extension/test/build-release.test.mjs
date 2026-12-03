import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const runFile = promisify(execFile);
const releaseScript = 'scripts/build-release.mjs';
const extension = 'apps/chrome-extension';
const companion = 'apps/chrome-native-host';
const release = 'ainsep-in-browsers-1.2.3';
const version = '1.2.3';
const chromeManifest = {
  manifest_version: 3, name: 'Release fixture', version,
  background: { service_worker: 'background.js' }, side_panel: { default_path: 'panel.html' },
};
const firefoxManifest = {
  manifest_version: 3, name: 'Release fixture in Firefox', version,
  background: { page: 'background.html' },
  sidebar_action: { default_panel: 'panel.html', default_icon: 'icons/panel.svg' },
  browser_specific_settings: { gecko: { id: 'fixture@ainsep.invalid' } },
};
const packageMetadata = { name: 'release-fixture', version, private: true, type: 'module' };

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
  const expectedArchiveFiles = {
    'README.md': 'Release fixture',
    'docs/parity.md': 'Parity fixture',
    'agent-plugin/README.md': 'Plugin fixture',
    'agent-plugin/.agents/plugins/marketplace.json': '{}',
    'agent-plugin/ainsep-browser/.claude-plugin/plugin.json': '{}',
    'agent-plugin/ainsep-browser/plugin.json': '{}',
    'agent-plugin/ainsep-browser/skills/ainsep-browser/SKILL.md': 'Skill fixture',
    [extension + '/README.md']: 'Extension fixture',
    [extension + '/background.js']: '// extension worker',
    [extension + '/background.html']: '<title>Background</title>',
    [extension + '/panel.html']: '<title>Panel</title>',
    [extension + '/icons/panel.svg']: '<svg></svg>',
    [companion + '/ainsep.mjs']: '// companion entry',
    [companion + '/README.md']: 'Companion fixture',
  };
  const ignoredFiles = ['node_modules/dependency.js', '.secret.js', 'test/no.test.mjs', 'test/no.spec.mjs', 'notes.txt'];
  const files = { ...expectedArchiveFiles, ...Object.fromEntries(ignoredFiles.map((file) => [extension + '/' + file, 'excluded'])) };
  const tools = extension + '/lib/tools.js';
  if (toolsVersion !== null) files[tools] = `export const ainsepVersion = ${JSON.stringify(toolsVersion)};`;
  const put = (path, content, options) => write(join(root, path), content, options);
  const json = (path, value) => put(path, JSON.stringify(value));
  await Promise.all([
    mkdir(staging, { recursive: true }),
    mkdir(join(root, 'scripts'), { recursive: true }),
    ...Object.entries(files).map(([path, content]) => put(path, content)),
    json(extension + '/manifest.json', chromeManifest),
    json(extension + '/manifest.firefox.json', firefoxManifest),
    json(extension + '/package.json', packageMetadata),
  ]);
  await Promise.all([
    copyFile(new URL('../../../' + releaseScript, import.meta.url), join(root, releaseScript)),
    copyFile(new URL('../test-browser.mjs', import.meta.url), join(root, extension, 'test-browser.mjs')),
  ]);
  // Measure the real builder and keep the fixture tool version intact.
  if (env.AINSEP_COVERAGE_INSTRUMENTED) {
    const prepared = join(temp, 'instrumented');
    await mkdir(join(prepared, 'scripts'), { recursive: true });
    await copyFile(join(env.AINSEP_COVERAGE_INSTRUMENTED, releaseScript), join(prepared, releaseScript));
    if (toolsVersion !== null) await write(join(prepared, tools), files[tools]);
    env.AINSEP_COVERAGE_INSTRUMENTED = prepared;
  }
  return {
    root, temp, staging, put, json,
    dist: join(root, 'dist'),
    run: (args = [], extraEnv = {}) => runFile(process.execPath, [releaseScript, ...args], { cwd: root, env: { ...env, ...extraEnv } }),
    remove: (path) => rm(join(root, path)),
  };
}

async function unpackFile(archive, name) {
  const { stdout } = await runFile('unzip', ['-p', archive, name]);
  return stdout;
}

test('release archives are reproducible, contain the right manifests, and exclude local files', async (t) => {
  const build = await fixture(t);
  const chromeWithIcons = { ...chromeManifest, action: { default_icon: 'icons/panel.svg' }, icons: { 16: 'icons/panel.svg' } };
  await build.json(extension + '/manifest.json', chromeWithIcons);
  await build.put(extension + '/icons/Z.svg', '<svg></svg>');
  await runFile('mkfifo', [join(build.root, extension, 'ignored.js')]);
  await build.run();
  const names = ['chrome.zip', 'firefox.xpi', 'agent-plugin.zip', 'portable.zip'];
  const artifacts = names.map((suffix) => `${release}-${suffix}`);
  const checksumFile = join(build.dist, release + '.sha256');
  const checksums = await readFile(checksumFile, 'utf8');
  assert.deepEqual(await readdir(build.dist), [...artifacts, release + '.sha256'].sort());
  for (const name of artifacts) {
    const bytes = await readFile(join(build.dist, name));
    assert.ok(checksums.split('\n').includes(createHash('sha256').update(bytes).digest('hex') + '  ' + name));
  }
  const [chrome, firefox, agent, portable] = artifacts.map((name) => join(build.dist, name));
  assert.deepEqual(JSON.parse(await unpackFile(chrome, 'manifest.json')), chromeWithIcons);
  assert.deepEqual(JSON.parse(await unpackFile(firefox, 'manifest.json')), firefoxManifest);
  assert.deepEqual(JSON.parse(await unpackFile(portable, extension + '/package.json')), packageMetadata);
  assert.equal(await unpackFile(agent, 'skills/ainsep-browser/SKILL.md'), 'Skill fixture');
  const { stdout: entries } = await runFile('unzip', ['-Z1', chrome]);
  assert.match(entries, /^icons\/Z\.svg$/m);
  assert.doesNotMatch(entries, /node_modules|\.secret|\.test\.|\.spec\.|notes\.txt|ignored\.js|test-browser\.mjs|manifest\.firefox\.json|package\.json/);
  await build.run();
  assert.equal(await readFile(checksumFile, 'utf8'), checksums);
  assert.deepEqual(await readdir(build.staging), []);
});

test('release builder rejects invalid manifest identity, versions, and package settings', { concurrency: 3 }, async (t) => {
  const cases = [
    ['Chrome V2', 'manifest.json', { ...chromeManifest, manifest_version: 2 }, /versioned Manifest V3/],
    ['missing Chrome version', 'manifest.json', { ...chromeManifest, version: undefined }, /versioned Manifest V3/],
    ['invalid Chrome version', 'manifest.json', { ...chromeManifest, version: 'next' }, /versioned Manifest V3/],
    ['package version mismatch', 'package.json', { ...packageMetadata, version: '2.0.0' }, /package version and module/],
    ['CommonJS package', 'package.json', { ...packageMetadata, type: 'commonjs' }, /package version and module/],
    ['Firefox V2', 'manifest.firefox.json', { ...firefoxManifest, manifest_version: 2 }, /stable add-on ID/],
    ['Firefox version mismatch', 'manifest.firefox.json', { ...firefoxManifest, version: '2.0.0' }, /stable add-on ID/],
    ['missing Firefox name', 'manifest.firefox.json', { ...firefoxManifest, name: undefined }, /stable add-on ID/],
    ['blank Firefox name', 'manifest.firefox.json', { ...firefoxManifest, name: ' ' }, /stable add-on ID/],
    ['missing Firefox browser settings', 'manifest.firefox.json', { ...firefoxManifest, browser_specific_settings: undefined }, /stable add-on ID/],
    ['missing Firefox Gecko settings', 'manifest.firefox.json', { ...firefoxManifest, browser_specific_settings: {} }, /stable add-on ID/],
    ['missing Firefox add-on ID', 'manifest.firefox.json', { ...firefoxManifest, browser_specific_settings: { gecko: {} } }, /stable add-on ID/],
  ];
  await Promise.all(cases.map(([name, file, data, error]) => t.test(name, async (subtask) => {
    const build = await fixture(subtask);
    await build.json(extension + '/' + file, data);
    await assert.rejects(build.run(), { stderr: error });
  })));
});

test('release builder verifies packaged entry points and refuses symbolic links', { concurrency: 3 }, async (t) => {
  const cases = [
    ['missing Chrome background', (build) => build.json(extension + '/manifest.json', { ...chromeManifest, background: undefined }), /Chrome manifest entry/],
    ['missing Chrome panel', (build) => build.json(extension + '/manifest.json', { ...chromeManifest, side_panel: undefined }), /Chrome manifest entry/],
    ['Chrome manifest path escapes the package', (build) => build.json(extension + '/manifest.json', { ...chromeManifest, background: { service_worker: '../private.js' } }), /Chrome manifest entry/],
    ['missing icon in the icon map', (build) => build.json(extension + '/manifest.json', { ...chromeManifest, action: { default_icon: { 16: 'missing.svg' } } }), /Chrome manifest entry/],
    ['missing Firefox icon', (build) => build.remove(extension + '/icons/panel.svg'), /Firefox manifest entry/],
    ['missing companion entry point', (build) => build.remove(companion + '/ainsep.mjs'), /portable companion is missing its entry point/],
    ['symbolic link inside the extension', (build) => symlink('background.js', join(build.root, extension, 'alias.js')), /Resolve the symbolic link before packaging alias\.js/],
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

test('release builder can package without the optional tool manifest', async (t) => {
  const build = await fixture(t, { toolsVersion: null });
  await build.run();
  assert.equal((await readdir(build.dist)).length, 5);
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
  await build.put(extension + '/smoke.mjs', `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { join } from 'node:path';
    const { AINSEP_EXTENSION_DIR, AINSEP_CHROME } = process.env;
    assert.equal(JSON.parse(await readFile(join(AINSEP_EXTENSION_DIR, 'manifest.json'))).name, 'Release fixture');
    assert.equal(JSON.parse(await readFile('apps/chrome-extension/package.json')).type, 'module');
    assert.match(await readFile('apps/chrome-extension/test-browser.mjs', 'utf8'), /selectTestChromium/);
    assert.equal(AINSEP_CHROME, ${JSON.stringify(join(build.root, browser))});
    console.log('checked Chrome fixture');
  `);
  await build.put(extension + '/firefox-smoke.mjs', `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    assert.match(process.argv[2], /portable\\.zip$/);
    assert.equal((await readFile(process.argv[2])).subarray(0, 2).toString(), 'PK');
    console.log('checked Firefox fixture');
  `);
  const { stdout } = await build.run(['--smoke', '--smoke-firefox'], { AINSEP_CHROME: join(build.root, browser) });
  assert.match(stdout, /checked Chrome fixture/);
  assert.match(stdout, /checked Firefox fixture/);
  assert.equal((await readdir(build.dist)).length, 5);
  assert.deepEqual(await readdir(build.staging), []);
});
