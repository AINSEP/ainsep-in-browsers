import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectTestChromium } from '../apps/chrome-extension/test-browser.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const extension = join(root, 'apps/chrome-extension');
const companion = join(root, 'apps/chrome-native-host');
const agentPlugin = join(root, 'agent-plugin', 'ainsep-browser');
const dist = join(root, 'dist');
const smoke = process.argv.includes('--smoke');
const smokeFirefox = process.argv.includes('--smoke-firefox');
const testChromium = smoke ? await selectTestChromium() : undefined;
const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
const firefoxManifest = JSON.parse(await readFile(join(extension, 'manifest.firefox.json'), 'utf8'));
const version = manifest.version;
const extensionPackage = JSON.parse(await readFile(join(extension, 'package.json'), 'utf8'));

if (manifest.manifest_version !== 3 || typeof version !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(version)) {
  throw new Error('Ainsep needs a versioned Manifest V3 manifest.');
}
if (extensionPackage.version !== version || extensionPackage.type !== 'module') {
  throw new Error('The extension package version and module settings must match the release.');
}
// Each browser build carries its own name (AINSEP in Chrome, AINSEP in Firefox).
if (firefoxManifest.manifest_version !== 3 || firefoxManifest.version !== version || typeof firefoxManifest.name !== 'string'
  || !firefoxManifest.name.trim() || !firefoxManifest.browser_specific_settings?.gecko?.id) {
  throw new Error('The Firefox manifest must have a name, the same version as Chrome and a stable add-on ID.');
}

const assets = new Set(['.js', '.mjs', '.html', '.css', '.json', '.png', '.jpg', '.jpeg', '.svg', '.webp', '.woff2', '.wasm']);
const excluded = new Set(['smoke.mjs', 'headed-demo.mjs', 'firefox-smoke.mjs', 'test-browser.mjs', 'manifest.firefox.json', 'package.json', 'package-lock.json']);
const epoch = new Date('2000-01-01T00:00:00Z');

async function runtimePaths(directory, extensions, omissions = new Set(), prefix = '') {
  const entries = await readdir(join(directory, prefix), { withFileTypes: true });
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || omissions.has(entry.name)) continue;
    const relative = join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Resolve the symbolic link before packaging ${relative}.`);
    if (entry.isDirectory()) {
      files.push(...await runtimePaths(directory, extensions, omissions, relative));
    } else if (entry.isFile() && extensions.has(extname(entry.name)) && !/\.(?:test|spec)\./.test(entry.name)) {
      files.push(relative);
    }
  }
  return files;
}

async function copy(destination, source, entries) {
  for (const entry of entries) {
    const file = join(destination, entry);
    await mkdir(dirname(file), { recursive: true });
    await copyFile(join(source, entry), file);
    await utimes(file, epoch, epoch);
  }
}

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
  await copyFile(join(extension, 'test-browser.mjs'), join(dirname(test), 'test-browser.mjs'));
  run(process.execPath, [test], portable, { AINSEP_EXTENSION_DIR: installed, AINSEP_CHROME: testChromium });
}

const extensionFiles = await runtimePaths(extension, assets, excluded);
const actionIcons = manifest.action?.default_icon;
const manifestFiles = [manifest.background?.service_worker, manifest.side_panel?.default_path,
  ...Object.values(manifest.icons ?? {}), ...(typeof actionIcons === 'string' ? [actionIcons] : Object.values(actionIcons ?? {}))];
if (manifestFiles.some((file) => typeof file !== 'string'
  || !resolve(extension, file).startsWith(extension + sep) || !extensionFiles.includes(file))) {
  throw new Error('A Chrome manifest entry points to a file missing from the release.');
}
for (const file of [firefoxManifest.background.page, firefoxManifest.sidebar_action.default_panel, firefoxManifest.sidebar_action.default_icon]) {
  if (!extensionFiles.includes(file)) throw new Error('A Firefox manifest entry points to a file missing from the release.');
}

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

async function copyFirefox(destination) {
  await copy(destination, extension, extensionFiles.filter((file) => file !== 'manifest.json'));
  const file = join(destination, 'manifest.json');
  await writeFile(file, JSON.stringify(firefoxManifest, null, 2) + '\n');
  await utimes(file, epoch, epoch);
}

try {
  const store = join(staging, 'store');
  const firefox = join(staging, 'firefox');
  const agent = join(staging, 'agent');
  const local = join(staging, 'local');
  await copy(store, extension, extensionFiles);
  await copyFirefox(firefox);
  await copy(agent, agentPlugin, agentPluginFiles);
  const portableExtension = join(local, 'apps/chrome-extension');
  await copy(portableExtension, extension, [...extensionFiles, 'README.md']);
  await copyFirefox(join(local, 'apps/firefox-extension'));
  await copy(join(local, 'apps/firefox-extension'), extension, ['README.md']);
  const packageFile = join(portableExtension, 'package.json');
  await writeFile(packageFile, JSON.stringify({ name: extensionPackage.name, version, private: true, type: 'module' }, null, 2) + '\n');
  await utimes(packageFile, epoch, epoch);
  await copy(join(local, 'apps/chrome-native-host'), companion, [...companionFiles, 'README.md']);
  await copy(local, root, ['README.md', 'docs/parity.md', ...portablePluginFiles]);
  if (extensionFiles.includes('lib/tools.js')) {
    const { ainsepVersion } = await import(new URL('../apps/chrome-extension/lib/tools.js', import.meta.url));
    if (ainsepVersion !== version) throw new Error('The companion version must match the extension manifests.');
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
