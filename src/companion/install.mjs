import { access, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { profileNativeHostName, validateProfileAlias } from '../protocol/profile.js';
import { browserTarget, launcherName, nativeHostDirectory } from './registration/targets.mjs';

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
// The launcher records the host manifest it serves, so a second registration of the
// same browser and alias in another user data directory cannot silently replace it.
const manifestMarker = '# ainsep-host-manifest: ';

function verifyInstallTarget(extensionId, firefox, platform) {
  if (firefox ? !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(extensionId ?? '') : !/^[a-p]{32}$/.test(extensionId ?? '')) {
    throw new Error(firefox ? 'Pass the Firefox add-on ID from about:debugging.' : 'Pass the 32-character Ainsep extension ID from chrome://extensions.');
  }
  if (!['darwin', 'linux'].includes(platform)) throw new Error('The Ainsep installer currently supports macOS and Linux.');
}

function launcherArguments(target, alias, firefox) {
  // Chrome keeps the arguments of earlier releases. Other targets name their socket.
  return (target === 'chrome' || firefox ? '' : ` --browser ${target}`) + (alias ? ` --profile ${quote(alias)}` : '');
}

export function installPlan({ extensionId, entry, profile, browser = 'chrome', userDataDir, node = process.execPath, home = homedir(), platform = process.platform, configHome = process.env.XDG_CONFIG_HOME }) {
  const target = browserTarget(browser);
  const firefox = target.platform === 'firefox';
  verifyInstallTarget(extensionId, firefox, platform);
  const alias = validateProfileAlias(profile);
  const name = profileNativeHostName(alias, target.platform);
  const manifest = path.join(nativeHostDirectory(target.name, { home, platform, configHome, userDataDir }), `${name}.json`);
  // eslint-disable-next-line no-control-regex -- the path is written into a shell script line.
  if (/[\x00-\x1f\x7f]/.test(manifest)) throw new Error('The Native Messaging path cannot contain control characters.');
  const origin = `chrome-extension://${extensionId}/`;
  const launcher = path.join(home, '.local/share/ainsep', launcherName(target.name, alias));
  const args = launcherArguments(target.name, alias, firefox);
  return {
    browser: target.name,
    label: target.label,
    launcher,
    manifest,
    script: `#!/bin/sh\n${manifestMarker}${manifest}\nexec ${quote(node)} ${quote(entry)} ${firefox
      ? `native-firefox ${quote(extensionId)} ${quote(manifest)}` : `native ${quote(origin)}`} "$@"${args}\n`,
    config: {
      name,
      description: 'AINSEP in Browsers companion',
      path: launcher,
      type: 'stdio',
      ...(firefox ? { allowed_extensions: [extensionId] } : { allowed_origins: [origin] }),
    },
  };
}

async function writeFileSafely(file, content, mode) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', mode);
    try { await handle.writeFile(content); } finally { await handle.close(); }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function registerBrowser(plan) {
  await access(process.execPath);
  try {
    const previous = JSON.parse(await readFile(plan.manifest, 'utf8'));
    if (previous.path !== plan.launcher || previous.name !== plan.config.name) {
      throw new Error(`Another application owns ${plan.manifest}.`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const served = await readFile(plan.launcher, 'utf8').then(
    (script) => script.split('\n').find((line) => line.startsWith(manifestMarker))?.slice(manifestMarker.length),
    (error) => { if (error.code !== 'ENOENT') throw error; },
  );
  if (served && served !== plan.manifest) {
    throw new Error(`${plan.launcher} already serves ${served}. Choose a different --profile alias for this browser.`);
  }
  await writeFileSafely(plan.launcher, plan.script, 0o700);
  await writeFileSafely(plan.manifest, JSON.stringify(plan.config, null, 2) + '\n', 0o600);
}

export const registerChrome = registerBrowser;
