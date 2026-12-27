import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { selectTestChromium } from './test-browser.mjs';
import { copyFiles, epoch, extensionPaths, runtimePaths, writeExtension } from './build-files.mjs';
import { verifyPackageImports } from './build-imports.mjs';
import { extensionPath, generateManifest, readBuildMetadata, verifyToolsVersion } from './build-manifest.mjs';

import { runAsEntryPoint } from './cli-entry.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const extension = join(root, extensionPath);
const companion = join(extension, 'companion');
const agentPlugin = join(root, 'agent-plugin', 'ainsep-browser');
const dist = join(root, 'dist/release');
const sharedName = 'ainsep-shared-installer.tar.gz';
const sharedChecksum = sharedName + '.sha256';
// The standalone bootstrap accepts only these runtime source extensions.
const runtimeExtensions = new Set(['.mjs', '.js', '.json']);
async function normalizeDirectories(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await normalizeDirectories(join(directory, entry.name));
  }
  await utimes(directory, epoch, epoch);
}

function run(command, args, { cwd, extraEnv = {} }) {
  const child = spawnSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, TZ: 'UTC', ...extraEnv } });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${command} exited with status ${child.status}.`);
}

async function archive(parent, directory, name) {
  await normalizeDirectories(directory);
  const file = join(parent, name);
  run('zip', ['-X', '-q', '-r', file, '.'], { cwd: directory });
  run('unzip', ['-tq', file], { cwd: directory });
  return `${createHash('sha256').update(await readFile(file)).digest('hex')}  ${name}`;
}

async function sharedArchive(staging, { portable, chromeZip, firefoxZip, entries }) {
  const directory = join(staging, 'shared');
  const extensions = join(directory, 'extensions');
  const archive = join(staging, sharedName);
  const tar = join(staging, 'shared.tar');
  await copyFiles(directory, portable, { entries });
  // XPI is Firefox's ZIP package. Keep that file extension so the offline package remains usable.
  await mkdir(extensions, { recursive: true });
  await copyFile(join(staging, chromeZip), join(extensions, 'chrome.zip'));
  await copyFile(join(staging, firefoxZip), join(extensions, 'firefox.xpi'));
  const files = [...entries, 'extensions/chrome.zip', 'extensions/firefox.xpi'].sort();
  for (const file of files) await utimes(join(directory, file), epoch, epoch);
  // Use only regular ustar files so the standalone Node bootstrap can read it without system tools.
  // BSD tar otherwise inserts AppleDouble metadata records that the standalone installer cannot read.
  run('tar', ['--format=ustar', '-cf', tar, ...files], { cwd: directory, extraEnv: { COPYFILE_DISABLE: '1' } });
  const bytes = gzipSync(await readFile(tar));
  await writeFile(archive, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(staging, sharedChecksum), `${digest}  ${sharedName}\n`);
}

async function smokeArchives(staging, { storeName, localName, testChromium }) {
  const installed = join(staging, 'Unpacked Chrome extension');
  const portable = join(staging, 'Unpacked portable companion');
  run('unzip', ['-q', join(staging, storeName), '-d', installed], { cwd: staging });
  run('unzip', ['-q', join(staging, localName), '-d', portable], { cwd: staging });
  const test = join(portable, 'test/e2e/smoke.mjs');
  await copyFiles(portable, root, { entries: ['test/e2e/smoke.mjs', 'test/e2e/sidebar-preferences.mjs', 'test/fixtures/pseudo-language.mjs', 'scripts/test-browser.mjs'] });
  run(process.execPath, [test], {
    cwd: portable,
    extraEnv: { AINSEP_EXTENSION_DIR: installed, AINSEP_CHROME: testChromium },
  });
}

const agentPluginFiles = ['plugin.json', 'mcp.json', 'launch-mcp.mjs', 'skills/ainsep-browser/SKILL.md'];
const portablePluginFiles = [
  'agent-plugin/README.md',
  'agent-plugin/.agents/plugins/marketplace.json',
  'agent-plugin/ainsep-browser/.claude-plugin/plugin.json',
  'agent-plugin/ainsep-browser/.mcp.json',
  ...agentPluginFiles.map((file) => `agent-plugin/ainsep-browser/${file}`),
];

async function packageInputs() {
  const { version } = await readBuildMetadata(root);
  const [manifest, firefoxManifest, extensionFiles, companionFiles] = await Promise.all([
    generateManifest(extension, 'chrome', { version }),
    generateManifest(extension, 'firefox', { version }),
    extensionPaths(extension),
    runtimePaths(companion, runtimeExtensions),
  ]);
  if (!companionFiles.includes('ainsep.mjs')) {
    throw new Error('The portable companion is missing its entry point.');
  }
  return { version, manifest, firefoxManifest, extensionFiles, companionFiles };
}

async function stagePackages(staging, { version, extensionFiles, companionFiles, manifest, firefoxManifest }) {
  const store = join(staging, 'store');
  const firefox = join(staging, 'firefox');
  const agent = join(staging, 'agent');
  const local = join(staging, 'local');
  const chromeFiles = await writeExtension(store, extension, { inputs: extensionFiles, manifest, browser: 'chrome' });
  const firefoxFiles = await writeExtension(firefox, extension, {
    inputs: extensionFiles,
    manifest: firefoxManifest,
    browser: 'firefox',
  });
  await verifyPackageImports(store, chromeFiles);
  await verifyPackageImports(firefox, firefoxFiles);
  run(process.execPath, [join(root, 'scripts/lint-firefox.mjs'), firefox], { cwd: root });
  await copyFiles(agent, agentPlugin, { entries: agentPluginFiles });
  await copyFiles(join(local, 'apps/chrome-extension'), store, { entries: [...chromeFiles, 'manifest.json'] });
  await copyFiles(join(local, 'apps/firefox-extension'), firefox, { entries: [...firefoxFiles, 'manifest.json'] });
  await copyFiles(join(local, 'src/companion'), companion, { entries: companionFiles });
  await copyFiles(join(local, 'src'), extension, {
    entries: ['package.json', ...extensionFiles.filter((file) => file.startsWith('protocol/'))],
  });
  await copyFiles(local, root, {
    entries: [
      'README.md',
      'package.json',
      'docs/companion.md',
      'docs/extension.md',
      'docs/parity.md',
      'apps/chrome-native-host/ainsep.mjs',
      'apps/chrome-native-host/README.md',
      ...portablePluginFiles,
    ],
  });
  await verifyToolsVersion(extension, version);
  return { store, firefox, agent, local };
}

async function publish(staging, files) {
  await mkdir(dist, { recursive: true });
  for (const file of files) {
    const temporary = join(dist, '.' + file + '.' + process.pid + '.tmp');
    try {
      await copyFile(join(staging, file), temporary);
      await rename(temporary, join(dist, file));
    } finally {
      await rm(temporary, { force: true });
    }
    console.log(join(dist, file));
  }
}

async function main(args) {
  const smoke = args.includes('--smoke');
  const testChromium = smoke ? await selectTestChromium() : undefined;
  const inputs = await packageInputs();
  const prefix = `ainsep-in-browsers-${inputs.version}`;
  const storeName = `${prefix}-chrome.zip`;
  const firefoxName = `${prefix}-firefox.xpi`;
  const localName = `${prefix}-portable.zip`;
  const checksumName = `${prefix}.sha256`;
  const staging = await mkdtemp(join(tmpdir(), 'ainsep-release-'));
  try {
    const { store, firefox, agent, local } = await stagePackages(staging, inputs);
    const packages = [[store, storeName], [firefox, firefoxName], [agent, `${prefix}-agent-plugin.zip`], [local, localName]];
    const checksums = await Promise.all(packages.map(([directory, name]) => archive(staging, directory, name)));
    await writeFile(join(staging, checksumName), checksums.join('\n') + '\n');
    await sharedArchive(staging, {
      portable: local,
      chromeZip: storeName,
      firefoxZip: firefoxName,
      entries: [
        'package.json',
        'src/package.json',
        ...inputs.companionFiles.map((file) => `src/companion/${file}`),
        ...inputs.extensionFiles
          .filter((file) => file.startsWith('protocol/') && runtimeExtensions.has(extname(file)))
          .map((file) => `src/${file}`),
      ],
    });
    if (smoke) await smokeArchives(staging, { storeName, localName, testChromium });
    if (args.includes('--smoke-firefox')) {
      run(process.execPath, [join(root, 'test/e2e/firefox-smoke.mjs'), join(staging, localName)], { cwd: root });
    }
    await publish(staging, [...packages.map(([, name]) => name), checksumName, sharedName, sharedChecksum]);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

await runAsEntryPoint(import.meta.url, main);
