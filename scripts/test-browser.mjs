import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const expectedBrowser =
  'Use Playwright’s bundled Chromium or a separate Chrome for Testing executable in AINSEP_CHROME.';

async function validateMac(binary, readBundle) {
  const contents = dirname(dirname(binary));
  const bundle = basename(dirname(contents));
  if (
    !['Google Chrome for Testing.app', 'Chromium.app'].includes(bundle) ||
    binary !== join(contents, 'MacOS', bundle.slice(0, -4))
  ) {
    throw new Error(expectedBrowser);
  }
  const { stdout } = await readBundle('/usr/bin/plutil', [
    '-extract',
    'CFBundleIdentifier',
    'raw',
    '-o',
    '-',
    join(contents, 'Info.plist'),
  ]);
  if (!['com.google.chrome.for.testing', 'org.chromium.Chromium'].includes(stdout.trim())) {
    throw new Error(expectedBrowser);
  }
}

function isLinuxChromium(binary) {
  const name = basename(binary);
  return name === 'chromium' || (name === 'chrome' && /^chrome-linux(?:64|-arm64)?$/.test(basename(dirname(binary))));
}

async function validate(configuredPath, io) {
  const binary = await io.realpath(configuredPath);
  await io.access(binary, constants.X_OK);
  if (!(await io.stat(binary)).isFile()) throw new Error(expectedBrowser);
  if (io.process.platform === 'darwin') {
    await validateMac(binary, io.runFile);
  } else if (io.process.platform !== 'linux' || !isLinuxChromium(binary)) {
    throw new Error(expectedBrowser);
  }
  return binary;
}

function* chromiumCandidates(cache, { revisions, directories, executables }) {
  for (const revision of revisions) {
    for (const directory of directories) {
      for (const executable of executables) {
        yield join(cache, `chromium-${revision}`, directory, executable);
      }
    }
  }
}

export function appendProbeSource(scripts, probe, source) {
  if (source?.scriptSource) scripts.push({ ...probe, source: source.scriptSource });
}

function cachePath(io, mac) {
  const { env } = io.process;
  return (
    env.PLAYWRIGHT_BROWSERS_PATH ||
    (mac
      ? join(io.homedir(), 'Library', 'Caches', 'ms-playwright')
      : join(env.XDG_CACHE_HOME || join(io.homedir(), '.cache'), 'ms-playwright'))
  );
}

async function chromiumRevisions(cache, readDirectory) {
  return (await readDirectory(cache, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
    .map(({ name }) => Number(name.slice('chromium-'.length)))
    .sort((a, b) => b - a);
}

async function discoverChromium(io) {
  const mac = io.process.platform === 'darwin';
  const cache = cachePath(io, mac);
  const revisions = await chromiumRevisions(cache, io.readdir);
  const directories = mac
    ? [`chrome-mac-${io.process.arch}`, 'chrome-mac']
    : ['chrome-linux64', 'chrome-linux-arm64', 'chrome-linux'];
  const executables = mac
    ? ['Google Chrome for Testing', 'Chromium'].map((name) => `${name}.app${sep}Contents${sep}MacOS${sep}${name}`)
    : ['chrome'];
  for (const candidate of chromiumCandidates(cache, { revisions, directories, executables })) {
    const binary = await validate(candidate, io).catch(() => undefined);
    if (binary) return binary;
  }
  throw new Error(`No Playwright Chromium browser was found. ${expectedBrowser}`);
}

export async function selectTestChromium(configuredPath, options) {
  const io = { access, readdir, realpath, stat, homedir, runFile, process, ...options };
  const path = configuredPath === undefined ? io.process.env.AINSEP_CHROME : configuredPath;
  if (!path) return discoverChromium(io);
  try {
    return await validate(path, io);
  } catch (error) {
    throw new Error(`AINSEP_CHROME cannot be used for browser tests. ${expectedBrowser}`, { cause: error });
  }
}
