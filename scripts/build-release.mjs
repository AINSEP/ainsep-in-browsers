import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectTestChromium } from './test-browser.mjs';
import { browserFiles, copyFiles, epoch, extensionPaths, runtimePaths, verifyManifestFiles, writeExtension } from './build-files.mjs';
import { extensionPath, generateManifest, readBuildMetadata, verifyToolsVersion } from './build-manifest.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const extension = join(root, extensionPath);
const companion = join(root, 'apps/chrome-native-host');
const agentPlugin = join(root, 'agent-plugin', 'ainsep-browser');
const dist = join(root, 'dist');
const smoke = process.argv.includes('--smoke');
const smokeFirefox = process.argv.includes('--smoke-firefox');
const testChromium = smoke ? await selectTestChromium() : undefined;
const { version, extensionPackage } = await readBuildMetadata(root);
const [manifest, firefoxManifest] = await Promise.all([
  generateManifest(extension, 'chrome', version),
  generateManifest(extension, 'firefox', version),
]);

async function normalizeDirectories(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await normalizeDirectories(join(directory, entry.name));
  }
  await utimes(directory, epoch, epoch);
}

function run(command, args, cwd, extraEnv = {}) {
  const child = spawnSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, TZ: 'UTC', ...extraEnv } });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${command} exited with status ${child.status}.`);
}

async function archive(parent, directory, name) {
  await normalizeDirectories(directory);
  const file = join(parent, name);
  run('zip', ['-X', '-q', '-r', file, '.'], directory);
  run('unzip', ['-tq', file], directory);
  return `${createHash('sha256').update(await readFile(file)).digest('hex')}  ${name}`;
}

async function smokeArchives(staging, storeName, localName) {
  const installed = join(staging, 'Unpacked Chrome extension');
  const portable = join(staging, 'Unpacked portable companion');
  run('unzip', ['-q', join(staging, storeName), '-d', installed], staging);
  run('unzip', ['-q', join(staging, localName), '-d', portable], staging);
  const test = join(portable, 'apps/chrome-extension/smoke.mjs');
  await copyFile(join(extension, 'smoke.mjs'), test);
  await copyFiles(portable, root, ['scripts/test-browser.mjs']);
  run(process.execPath, [test], portable, { AINSEP_EXTENSION_DIR: installed, AINSEP_CHROME: testChromium });
}

const extensionFiles = await extensionPaths(extension);
const chromeFiles = browserFiles(extensionFiles, 'chrome');
const firefoxFiles = browserFiles(extensionFiles, 'firefox');
verifyManifestFiles(manifest, 'chrome', chromeFiles);
verifyManifestFiles(firefoxManifest, 'firefox', firefoxFiles);

const companionFiles = await runtimePaths(companion, new Set(['.mjs', '.js', '.json']));
if (!companionFiles.includes('ainsep.mjs')) {
  throw new Error('The portable companion is missing its entry point.');
}
const agentPluginFiles = ['plugin.json', 'skills/ainsep-browser/SKILL.md'];
const portablePluginFiles = [
  'agent-plugin/README.md',
  'agent-plugin/.agents/plugins/marketplace.json',
  'agent-plugin/ainsep-browser/.claude-plugin/plugin.json',
  ...agentPluginFiles.map((file) => `agent-plugin/ainsep-browser/${file}`),
];

const staging = await mkdtemp(join(tmpdir(), 'ainsep-release-'));
const storeName = `ainsep-in-browsers-${version}-chrome.zip`;
const firefoxName = `ainsep-in-browsers-${version}-firefox.xpi`;
const agentPluginName = `ainsep-in-browsers-${version}-agent-plugin.zip`;
const localName = `ainsep-in-browsers-${version}-portable.zip`;
const checksumName = `ainsep-in-browsers-${version}.sha256`;

try {
  const store = join(staging, 'store');
  const firefox = join(staging, 'firefox');
  const agent = join(staging, 'agent');
  const local = join(staging, 'local');
  await writeExtension(store, extension, chromeFiles, manifest);
  await writeExtension(firefox, extension, firefoxFiles, firefoxManifest);
  await copyFiles(agent, agentPlugin, agentPluginFiles);
  const portableExtension = join(local, extensionPath);
  const portableFirefox = join(local, 'apps/firefox-extension');
  await writeExtension(portableExtension, extension, chromeFiles, manifest);
  await copyFiles(portableExtension, extension, ['README.md']);
  await writeExtension(portableFirefox, extension, firefoxFiles, firefoxManifest);
  await copyFiles(portableFirefox, extension, ['README.md']);
  const packageFile = join(portableExtension, 'package.json');
  await writeFile(packageFile, JSON.stringify({ name: extensionPackage.name, version, private: true, type: 'module' }, null, 2) + '\n');
  await utimes(packageFile, epoch, epoch);
  await copyFiles(join(local, 'apps/chrome-native-host'), companion, [...companionFiles, 'README.md']);
  await copyFiles(local, root, ['README.md', 'docs/parity.md', ...portablePluginFiles]);
  if (extensionFiles.includes('protocol/tools.js')) {
    await verifyToolsVersion(extension, version);
  }
  const packages = [[store, storeName], [firefox, firefoxName], [agent, agentPluginName], [local, localName]];
  const checksums = await Promise.all(packages.map(([directory, name]) => archive(staging, directory, name)));
  await writeFile(join(staging, checksumName), checksums.join('\n') + '\n');
  if (smoke) await smokeArchives(staging, storeName, localName);
  if (smokeFirefox) run(process.execPath, [join(extension, 'firefox-smoke.mjs'), join(staging, localName)], root);
  await mkdir(dist, { recursive: true });
  for (const file of [...packages.map(([, name]) => name), checksumName]) {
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
