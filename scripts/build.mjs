import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { extensionPaths, writeExtension } from './build-files.mjs';
import { verifyPackageImports } from './build-imports.mjs';
import { extensionPath, generateManifest, readBuildMetadata, verifyToolsVersion } from './build-manifest.mjs';
import { runAsEntryPoint } from './cli-entry.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

async function build({ browsers, mode, extension, dist }, io) {
  const { version } = await io.readBuildMetadata(root);
  await io.verifyToolsVersion(extension, version);
  const inputs = await io.extensionPaths(extension);
  await io.mkdir(dist, { recursive: true });
  const staging = await io.mkdtemp(join(dist, '.build-'));
  try {
    for (const browser of browsers) {
      const directory = join(staging, browser);
      const manifest = await io.generateManifest(extension, browser, { version, mode });
      const files = await io.writeExtension(directory, extension, { inputs, manifest, browser });
      await io.verifyPackageImports(directory, files);
    }
    for (const browser of browsers) {
      const destination = join(dist, browser);
      await io.rm(destination, { recursive: true, force: true });
      await io.rename(join(staging, browser), destination);
      io.log(destination);
    }
  } finally {
    await io.rm(staging, { recursive: true, force: true });
  }
}

async function fileStamp(file, statFile) {
  try {
    const { ino, mtimeMs, ctimeMs, size } = await statFile(file);
    return [file, ino, mtimeMs, ctimeMs, size];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [file];
  }
}

async function buildSnapshot({ browsers, extension }, io) {
  const extensionInputs = [
    ...(await io.extensionPaths(extension)),
    'core/manifest.base.json',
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
  return JSON.stringify(await Promise.all(files.map((file) => fileStamp(file, io.stat))));
}

async function watchBuild(config, run, io) {
  let previous;
  while (true) {
    const snapshot = await buildSnapshot(config, io).catch((error) => error.message);
    if (snapshot !== previous) {
      previous = snapshot;
      await run().catch((error) => io.error(error.message));
    }
    await io.delay(250);
  }
}

export async function main(args, options) {
  const { values } = parseArgs({
    args,
    options: { browser: { type: 'string' }, mode: { type: 'string' }, watch: { type: 'boolean' } },
  });
  const browsers = values.browser === 'all' ? ['chrome', 'firefox'] : [values.browser];
  if (
    !browsers.every((browser) => ['chrome', 'firefox'].includes(browser)) ||
    !['dev', 'release'].includes(values.mode)
  ) {
    throw new Error('Usage: node scripts/build.mjs --browser chrome|firefox|all --mode dev|release [--watch]');
  }
  const io = {
    mkdir,
    mkdtemp,
    rename,
    rm,
    stat,
    delay,
    readBuildMetadata,
    verifyToolsVersion,
    extensionPaths,
    generateManifest,
    writeExtension,
    verifyPackageImports,
    log: console.log,
    error: console.error,
    ...options,
  };
  const config = { browsers, mode: values.mode, extension: join(root, extensionPath), dist: join(root, 'dist') };
  const run = () => build(config, io);
  if (values.watch) await watchBuild(config, run, io);
  else await run();
}

await runAsEntryPoint(import.meta.url, main);
