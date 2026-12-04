import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const expectedBrowser = 'Use Playwright’s bundled Chromium or a separate Chrome for Testing executable in AINSEP_CHROME.';

async function validate(configuredPath) {
  const binary = await realpath(configuredPath);
  await access(binary, constants.X_OK);
  if (!(await stat(binary)).isFile()) throw new Error(expectedBrowser);
  if (process.platform === 'darwin') {
    const contents = dirname(dirname(binary));
    const bundle = basename(dirname(contents));
    if (!['Google Chrome for Testing.app', 'Chromium.app'].includes(bundle)
      || binary !== join(contents, 'MacOS', bundle.slice(0, -4))) throw new Error(expectedBrowser);
    const { stdout } = await runFile('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(contents, 'Info.plist')]);
    if (!['com.google.chrome.for.testing', 'org.chromium.Chromium'].includes(stdout.trim())) throw new Error(expectedBrowser);
  } else if (process.platform !== 'linux' || !(basename(binary) === 'chromium'
    || (basename(binary) === 'chrome' && /^chrome-linux(?:64|-arm64)?$/.test(basename(dirname(binary)))))) {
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

export async function selectTestChromium(configuredPath = process.env.AINSEP_CHROME) {
  if (configuredPath) {
    try { return await validate(configuredPath); }
    catch (error) { throw new Error(`AINSEP_CHROME cannot be used for browser tests. ${expectedBrowser}`, { cause: error }); }
  }

  const mac = process.platform === 'darwin';
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || (mac
    ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
    : join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright'));
  const revisions = (await readdir(cache, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
    .map(({ name }) => Number(name.slice('chromium-'.length)))
    .sort((a, b) => b - a);
  const directories = mac ? [`chrome-mac-${process.arch}`, 'chrome-mac'] : ['chrome-linux64', 'chrome-linux-arm64', 'chrome-linux'];
  const executables = mac ? ['Google Chrome for Testing', 'Chromium'].map((name) => `${name}.app${sep}Contents${sep}MacOS${sep}${name}`) : ['chrome'];
  for (const candidate of chromiumCandidates(cache, { revisions, directories, executables })) {
    const binary = await validate(candidate).catch(() => undefined);
    if (binary) return binary;
  }
  throw new Error(`No Playwright Chromium browser was found. ${expectedBrowser}`);
}
