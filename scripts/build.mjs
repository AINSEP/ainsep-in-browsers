import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { browserFiles, extensionPaths, verifyManifestFiles, writeExtension } from './build-files.mjs';
import { verifyPackageImports } from './build-imports.mjs';
import { extensionPath, generateManifest, readBuildMetadata, verifyToolsVersion } from './build-manifest.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const extension = join(root, extensionPath);
const dist = join(root, 'dist');

async function build(browsers, mode) {
  const { version } = await readBuildMetadata(root);
  await verifyToolsVersion(extension, version);
  const inputs = await extensionPaths(extension);
  await mkdir(dist, { recursive: true });
  const staging = await mkdtemp(join(dist, '.build-'));
  try {
    for (const browser of browsers) {
      const directory = join(staging, browser);
      const manifest = await generateManifest(extension, browser, version, mode);
      const files = browserFiles(inputs, browser);
      verifyManifestFiles(manifest, browser, files);
      await writeExtension(directory, extension, files, manifest);
      await verifyPackageImports(directory, files);
    }
    for (const browser of browsers) {
      const destination = join(dist, browser);
      await rm(destination, { recursive: true, force: true });
      await rename(join(staging, browser), destination);
      console.log(destination);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function fileStamp(file) {
  try {
    const { ino, mtimeMs, ctimeMs, size } = await stat(file);
    return [file, ino, mtimeMs, ctimeMs, size];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [file];
  }
}

async function buildSnapshot(browsers) {
  const extensionInputs = [
    ...(await extensionPaths(extension)),
    'manifest.base.json',
    'package.json',
    ...browsers.map((browser) => `${browser}/manifest.json`),
  ];
  const files = [
    ...extensionInputs.map((file) => join(extension, file)),
    join(root, 'package.json'),
    join(root, 'agent-plugin/ainsep-browser/plugin.json'),
    join(root, 'agent-plugin/ainsep-browser/.claude-plugin/plugin.json'),
    join(root, 'scripts/chrome-dev-key.json'),
  ];
  return JSON.stringify(await Promise.all(files.map(fileStamp)));
}

async function watchBuild(browsers, run) {
  let previous;
  while (true) {
    const snapshot = await buildSnapshot(browsers).catch((error) => error.message);
    if (snapshot !== previous) {
      previous = snapshot;
      await run().catch((error) => console.error(error.message));
    }
    await delay(250);
  }
}

const { values } = parseArgs({
  options: { browser: { type: 'string' }, mode: { type: 'string' }, watch: { type: 'boolean' } },
});
const browsers = values.browser === 'all' ? ['chrome', 'firefox'] : [values.browser];
if (
  !browsers.every((browser) => ['chrome', 'firefox'].includes(browser)) ||
  !['dev', 'release'].includes(values.mode)
) {
  throw new Error('Usage: node scripts/build.mjs --browser chrome|firefox|all --mode dev|release [--watch]');
}
const run = () => build(browsers, values.mode);
if (values.watch) await watchBuild(browsers, run);
else await run();
