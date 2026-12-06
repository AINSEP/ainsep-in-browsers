import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { selectTestChromium } from './test-browser.mjs';
import { copyFiles, epoch, extensionPaths, runtimePaths, writeExtension } from './build-files.mjs';
import { verifyPackageImports } from './build-imports.mjs';
import { extensionPath, generateManifest, readBuildMetadata, verifyToolsVersion } from './build-manifest.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const extension = join(root, extensionPath);
const companion = join(extension, 'companion');
const agentPlugin = join(root, 'agent-plugin', 'ainsep-browser');
const dist = join(root, 'dist/release');
const smoke = process.argv.includes('--smoke');
const smokeFirefox = process.argv.includes('--smoke-firefox');
const testChromium = smoke ? await selectTestChromium() : undefined;
const { version } = await readBuildMetadata(root);
const [manifest, firefoxManifest] = await Promise.all([
  generateManifest(extension, 'chrome', { version }),
  generateManifest(extension, 'firefox', { version }),
]);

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
  run('tar', ['--format=ustar', '-cf', tar, ...files], { cwd: directory });
  const bytes = gzipSync(await readFile(tar));
  await writeFile(archive, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(staging, sharedChecksum), `${digest}  ${sharedName}\n`);
}

async function smokeArchives(staging, storeName, localName) {
  const installed = join(staging, 'Unpacked Chrome extension');
  const portable = join(staging, 'Unpacked portable companion');
  run('unzip', ['-q', join(staging, storeName), '-d', installed], { cwd: staging });
  run('unzip', ['-q', join(staging, localName), '-d', portable], { cwd: staging });
  const test = join(portable, 'test/e2e/smoke.mjs');
  await copyFiles(portable, root, { entries: ['test/e2e/smoke.mjs', 'scripts/test-browser.mjs'] });
  run(process.execPath, [test], {
    cwd: portable,
    extraEnv: { AINSEP_EXTENSION_DIR: installed, AINSEP_CHROME: testChromium },
  });
}

const extensionFiles = await extensionPaths(extension);
const companionFiles = await runtimePaths(companion, new Set(['.mjs', '.js', '.json']));
if (!companionFiles.includes('ainsep.mjs')) {
  throw new Error('The portable companion is missing its entry point.');
}
const agentPluginFiles = ['plugin.json', 'mcp.json', 'launch-mcp.mjs', 'skills/ainsep-browser/SKILL.md'];
const portablePluginFiles = [
  'agent-plugin/README.md',
  'agent-plugin/.agents/plugins/marketplace.json',
  'agent-plugin/ainsep-browser/.claude-plugin/plugin.json',
  'agent-plugin/ainsep-browser/.mcp.json',
  ...agentPluginFiles.map((file) => `agent-plugin/ainsep-browser/${file}`),
];

const staging = await mkdtemp(join(tmpdir(), 'ainsep-release-'));
const storeName = `ainsep-in-browsers-${version}-chrome.zip`;
const firefoxName = `ainsep-in-browsers-${version}-firefox.xpi`;
const agentPluginName = `ainsep-in-browsers-${version}-agent-plugin.zip`;
const localName = `ainsep-in-browsers-${version}-portable.zip`;
const checksumName = `ainsep-in-browsers-${version}.sha256`;
const sharedName = 'ainsep-shared-installer.tar.gz';
const sharedChecksum = sharedName + '.sha256';

try {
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
  if (extensionFiles.includes('protocol/tools.js')) {
    await verifyToolsVersion(extension, version);
  }
  const packages = [[store, storeName], [firefox, firefoxName], [agent, agentPluginName], [local, localName]];
  const checksums = await Promise.all(packages.map(([directory, name]) => archive(staging, directory, name)));
  await writeFile(join(staging, checksumName), checksums.join('\n') + '\n');
  await sharedArchive(staging, {
    portable: local,
    chromeZip: storeName,
    firefoxZip: firefoxName,
    entries: [
      'package.json',
      'src/package.json',
      ...companionFiles.map((file) => `src/companion/${file}`),
      ...extensionFiles.filter((file) => file.startsWith('protocol/')).map((file) => `src/${file}`),
    ],
  });
  if (smoke) await smokeArchives(staging, storeName, localName);
  if (smokeFirefox) {
    run(process.execPath, [join(root, 'test/e2e/firefox-smoke.mjs'), join(staging, localName)], { cwd: root });
  }
  await mkdir(dist, { recursive: true });
  for (const file of [...packages.map(([, name]) => name), checksumName, sharedName, sharedChecksum]) {
    const temporary = join(dist, '.' + file + '.' + process.pid + '.tmp');
    try {
      await copyFile(join(staging, file), temporary);
      await rename(temporary, join(dist, file));
    } finally {
      await rm(temporary, { force: true });
    }
    console.log(join(dist, file));
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
