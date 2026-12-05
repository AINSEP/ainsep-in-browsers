import * as nodeFs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { profileNativeHostName, validateProfileAlias } from '../protocol/profile.js';
import { bridgeVersion } from '../protocol/tools.js';
import {
  companionDiscoveryPath,
  publishDiscovery,
  readIfPresent,
  removeDiscoveryEntry,
  writeFileSafely,
} from './registration/discovery.mjs';
import { browserTarget, launcherName, nativeHostDirectory } from './registration/targets.mjs';

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
// The launcher records the host manifest it serves, so a second registration of the
// same browser and alias in another user data directory cannot silently replace it.
const manifestMarker = '# ainsep-host-manifest: ';

function verifyInstallTarget(extensionId, firefox) {
  // Native Messaging requires the registered Gecko add-on ID or Chromium's a–p extension ID.
  if (firefox ? !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(extensionId ?? '') : !/^[a-p]{32}$/.test(extensionId ?? '')) {
    throw new Error(firefox ? 'Pass the Firefox add-on ID from about:debugging.' : 'Pass the 32-character Ainsep extension ID from chrome://extensions.');
  }
}

function launcherArguments(target, alias, firefox) {
  // Chrome keeps the arguments of earlier releases. Other targets name their socket.
  return (target === 'chrome' || firefox ? '' : ` --browser ${target}`) + (alias ? ` --profile ${quote(alias)}` : '');
}

function containsControlCharacter(value) {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    // ASCII control characters could break the launcher's one-line manifest marker.
    return code < 32 || code === 127;
  });
}

/** @typedef {{ profile?: string, browser?: string, userDataDir?: string, home?: string,
 *   platform?: NodeJS.Platform, configHome?: string }} RegistrationOptions */
/** @param {RegistrationOptions} options */
export function registrationPlan({ profile, browser = 'chrome', userDataDir, home = homedir(), platform = process.platform, configHome }) {
  const target = browserTarget(browser);
  if (!['darwin', 'linux'].includes(platform)) throw new Error('The Ainsep installer currently supports macOS and Linux.');
  const alias = validateProfileAlias(profile);
  const name = profileNativeHostName(alias, target.platform);
  const manifest = path.resolve(nativeHostDirectory(target.name, { home, platform, configHome, userDataDir }), `${name}.json`);
  if (containsControlCharacter(manifest)) throw new Error('The Native Messaging path cannot contain control characters.');
  const discovery = companionDiscoveryPath({ home, platform });
  return {
    browser: target.name,
    label: target.label,
    alias,
    name,
    manifest,
    discovery,
    launcher: path.join(path.dirname(discovery), launcherName(target.name, alias)),
  };
}

/** @param {RegistrationOptions & { extensionId: string, entry: string, node?: string }} options */
export function installPlan({ extensionId, entry, node = process.execPath, ...options }) {
  const firefox = browserTarget(options.browser).platform === 'firefox';
  verifyInstallTarget(extensionId, firefox);
  const plan = registrationPlan(options);
  const origin = `chrome-extension://${extensionId}/`;
  const args = launcherArguments(plan.browser, plan.alias, firefox);
  const runtime = { node: path.resolve(node), entry: path.resolve(entry) };
  return {
    ...plan,
    ...runtime,
    script: `#!/bin/sh\n${manifestMarker}${plan.manifest}\nexec ${quote(runtime.node)} ${quote(runtime.entry)} ${firefox
      ? `native-firefox ${quote(extensionId)} ${quote(plan.manifest)}` : `native ${quote(origin)}`} "$@"${args}\n`,
    config: {
      name: plan.name,
      description: 'AINSEP in Browsers companion',
      path: plan.launcher,
      type: 'stdio',
      ...(firefox ? { allowed_extensions: [extensionId] } : { allowed_origins: [origin] }),
    },
  };
}

async function verifyRegistrationOwner(plan, fs) {
  const previous = await readIfPresent(plan.manifest, fs);
  if (previous !== undefined) {
    const { path: launcher, name } = JSON.parse(previous);
    if (launcher !== plan.launcher || name !== plan.name) {
      throw new Error(`Another application owns ${plan.manifest}.`);
    }
  }
  const script = await readIfPresent(plan.launcher, fs);
  const served = script?.split('\n').find((line) => line.startsWith(manifestMarker))?.slice(manifestMarker.length);
  if (served && served !== plan.manifest) {
    throw new Error(`${plan.launcher} already serves ${served}. Choose a different --profile alias for this browser.`);
  }
}

export async function registerBrowser(plan, { fs = nodeFs } = {}) {
  await fs.access(plan.node);
  await verifyRegistrationOwner(plan, fs);
  // Read the release version from the installed package, not from the invoking directory.
  const { version } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  await writeFileSafely(plan.launcher, plan.script, { fs, mode: 0o700 });
  await writeFileSafely(plan.manifest, JSON.stringify(plan.config, null, 2) + '\n', { fs, mode: 0o600 });
  await publishDiscovery(plan, { node: plan.node, entry: plan.entry, version, bridgeVersion }, fs);
}

export async function unregisterBrowser(plan, { fs = nodeFs } = {}) {
  await verifyRegistrationOwner(plan, fs);
  await fs.rm(plan.manifest, { force: true });
  await fs.rm(plan.launcher, { force: true });
  await removeDiscoveryEntry(plan, fs);
}

export const registerChrome = registerBrowser;
