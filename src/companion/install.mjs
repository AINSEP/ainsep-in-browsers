import * as nodeFs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { profileNativeHostName, validateProfileAlias } from '../protocol/profile.js';
import { bridgeVersion } from '../protocol/tools.js';
import {
  companionDiscoveryPath,
  publishDiscovery,
  readCompanionDiscovery,
  readIfPresent,
  removeDiscoveryEntry,
  writeFileSafely,
} from './registration/discovery.mjs';
import { installStatus, runtimeExists, sharedEntry, stageRuntime, withInstallLock } from './registration/runtime.mjs';
import { browserTarget, launcherName, nativeHostDirectory } from './registration/targets.mjs';

// Browsers execute the launcher, but the manifest is only data for this user.
const launcherMode = 0o700;
const manifestMode = 0o600;
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));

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
    script: launcherScript(plan, runtime, { extensionId, origin, args, firefox }),
    config: {
      name: plan.name,
      description: 'AINSEP in Browsers companion',
      path: plan.launcher,
      type: 'stdio',
      ...(firefox ? { allowed_extensions: [extensionId] } : { allowed_origins: [origin] }),
    },
  };
}

function launcherScript(plan, runtime, { extensionId, origin, args, firefox }) {
  const identity = firefox ? `native-firefox ${quote(extensionId)} ${quote(plan.manifest)}` : `native ${quote(origin)}`;
  return `#!/bin/sh
${manifestMarker}${plan.manifest}
exec ${quote(runtime.node)} ${quote(runtime.entry)} ${identity} "$@"${args}
`;
}

async function readRegistration(plan, fs) {
  const manifest = await readIfPresent(plan.manifest, fs);
  const config = manifest === undefined ? undefined : JSON.parse(manifest);
  if (manifest !== undefined && (config?.path !== plan.launcher || config?.name !== plan.name)) {
    throw new Error(`Another application owns ${plan.manifest}.`);
  }
  const script = await readIfPresent(plan.launcher, fs);
  const served = script?.split('\n').find((line) => line.startsWith(manifestMarker))?.slice(manifestMarker.length);
  verifyLauncherManifest(plan, served);
  return { config, script, manifest };
}

function verifyLauncherManifest(plan, served) {
  if (served && served !== plan.manifest) {
    throw new Error(`${plan.launcher} already serves ${served}. Choose a different --profile alias for this browser.`);
  }
}

function scriptFor(plan, runtime, config) {
  const firefox = browserTarget(plan.browser).platform === 'firefox';
  const extension = firefox ? config.allowed_extensions : config.allowed_origins;
  if (!Array.isArray(extension) || extension.length !== 1) throw new Error(`Invalid native host identity in ${plan.manifest}.`);
  // Parse the entire allowed origin so a retained registration cannot broaden its original identity.
  const origin = firefox ? '' : /^chrome-extension:\/\/[a-p]{32}\/$/.exec(extension[0])?.[0];
  const extensionId = firefox ? extension[0] : origin?.slice('chrome-extension://'.length, -1);
  verifyInstallTarget(extensionId, firefox);
  const args = launcherArguments(plan.browser, plan.alias, firefox);
  return launcherScript(plan, runtime, { args, extensionId, origin, firefox });
}

async function registrationChanges(plan, runtime, fs) {
  const { config, script, manifest } = await readRegistration(plan, fs);
  const next = scriptFor(plan, runtime, plan.config);
  const changes = [];
  if (next !== script) changes.push({ file: plan.launcher, before: script, after: next, mode: launcherMode });
  if (JSON.stringify(config) !== JSON.stringify(plan.config)) {
    const after = JSON.stringify(plan.config, null, 2) + '\n';
    changes.push({ file: plan.manifest, before: manifest, after, mode: manifestMode });
  }
  return changes;
}

async function retargetChanges({ name: browser, alias, manifest }, runtime, { fs, discovery }) {
  const { platform } = browserTarget(browser);
  const name = profileNativeHostName(validateProfileAlias(alias), platform);
  const launcher = path.join(path.dirname(discovery), launcherName(browser, alias));
  const plan = { browser, alias, manifest, name, launcher };
  const { config, script } = await readRegistration(plan, fs);
  if (!config) return [];
  const next = scriptFor(plan, runtime, config);
  return next === script ? [] : [{ file: launcher, before: script, after: next, mode: launcherMode }];
}

function browserRecord({ browser, alias, manifest }) {
  return { name: browser, alias, manifest };
}

function isRequested(entry, plans) {
  return plans.some((plan) => entry.name === plan.browser && entry.alias === plan.alias);
}

function result(status, { version, bridgeVersion, entry }) {
  return { status, version, bridgeVersion, entry };
}

function activeMetadata(current, candidate, discovery) {
  if (!current) return { ...candidate, entry: sharedEntry(discovery, candidate) };
  const { node, entry, version, bridgeVersion } = current;
  return { node, entry, version, bridgeVersion };
}

function hasNewRegistration(previous, plans) {
  return plans.some((plan) => !previous.some((entry) =>
    entry.name === plan.browser && entry.alias === plan.alias && entry.manifest === plan.manifest));
}

async function prepareBrowserChanges(plans, metadata, { fs, retained, discovery }) {
  const manifests = new Map();
  const changes = [];
  for (const plan of plans) {
    verifyLauncherManifest(plan, manifests.get(plan.launcher));
    manifests.set(plan.launcher, plan.manifest);
    changes.push(...await registrationChanges(plan, metadata, fs));
  }
  for (const entry of retained) {
    changes.push(...await retargetChanges(entry, metadata, { fs, discovery }));
  }
  return changes;
}

async function restoreBrowserChanges(applied, fs) {
  const failures = [];
  for (const { file, before, mode } of applied.reverse()) {
    try {
      if (before === undefined) await fs.rm(file, { force: true });
      else await writeFileSafely(file, before, { fs, mode });
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

async function applyBrowserChange({ file, after, mode }, fs) {
  if (after === undefined) await fs.rm(file, { force: true });
  else await writeFileSafely(file, after, { fs, mode });
}

async function updateBrowsers(changes, publish, fs) {
  const applied = [];
  try {
    for (const change of changes) {
      await applyBrowserChange(change, fs);
      applied.push(change);
    }
    await publish();
  } catch (error) {
    const failures = await restoreBrowserChanges(applied, fs);
    if (failures.length) {
      throw new AggregateError([error, ...failures], `${error.message} Browser registration rollback failed.`);
    }
    throw error;
  }
}

async function runtimeAvailable({ entry, node }, fs) {
  return (await runtimeExists(entry, fs)) && (await runtimeExists(node, fs));
}

async function resolveInstallStatus(current, candidate, fs) {
  const status = installStatus(current, candidate);
  if (status === 'unchanged' && !(await runtimeAvailable(current, fs))) return 'repaired';
  return status;
}

async function validateRuntime(metadata, { fs, reuseRuntime, requested, status }) {
  if (!reuseRuntime) await fs.access(metadata.node);
  if (status === 'newer-present' && requested && !(await runtimeAvailable(metadata, fs))) {
    throw new Error('Browser registration was not made because the newer runtime or its Node executable is missing.');
  }
}

async function applyInstall(plans, candidate, { fs, discovery, source }) {
  const current = await readCompanionDiscovery(discovery, { fs });
  const status = await resolveInstallStatus(current, candidate, fs);
  const reuseRuntime = status === 'unchanged' || status === 'newer-present';
  const metadata = activeMetadata(reuseRuntime ? current : undefined, candidate, discovery);
  const previous = current?.browsers ?? [];
  const retained = previous.filter((entry) => !isRequested(entry, plans));
  await validateRuntime(metadata, { fs, reuseRuntime, requested: plans.length > 0, status });
  // Prepare every change before staging the runtime or touching any browser registration.
  const changes = await prepareBrowserChanges(plans, metadata, { fs, retained: reuseRuntime ? [] : retained, discovery });
  if (!reuseRuntime) await stageRuntime(source, metadata.entry, { fs, version: metadata.version });
  await updateBrowsers(changes, async () => {
    if (!reuseRuntime || hasNewRegistration(previous, plans)) {
      await publishDiscovery(discovery, { metadata, browsers: [...retained, ...plans.map(browserRecord)] }, fs);
    }
  }, fs);
  return result(status, metadata);
}

/** @typedef {{ discovery: string, node?: string, fs?: typeof nodeFs, source?: string, bridge?: number,
 * clock?: { now: () => number, sleep: (ms: number) => Promise<void> } }} InstallOptions */
/** @param {ReturnType<typeof installPlan>[]} plans @param {InstallOptions} options */
export async function registerBrowsers(plans, { discovery, node = process.execPath, fs = nodeFs, source = sourceRoot,
  bridge = bridgeVersion, clock }) {
  // Read the release version from the package, not from the invoking directory.
  const { version } = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
  return withInstallLock(discovery, () => applyInstall(plans, { version, bridgeVersion: bridge, node },
    { fs, discovery, source }), { fs, clock });
}

/** @param {ReturnType<typeof installPlan>} plan @param {Omit<InstallOptions, 'discovery' | 'node'>} [options] */
export function registerBrowser(plan, options = {}) {
  return registerBrowsers([plan], { ...options, discovery: plan.discovery, node: plan.node });
}

function keepSharedRuntime(discovery) {
  return (previous) => previous.entry === sharedEntry(discovery, previous);
}

export async function unregisterBrowser(plan, { fs = nodeFs } = {}) {
  await withInstallLock(plan.discovery, async () => {
    const { manifest, script } = await readRegistration(plan, fs);
    const changes = [
      { file: plan.manifest, before: manifest, mode: manifestMode },
      { file: plan.launcher, before: script, mode: launcherMode },
    ];
    const publish = () => removeDiscoveryEntry(plan, { fs, keepRuntime: keepSharedRuntime(plan.discovery) });
    await updateBrowsers(changes, publish, fs);
  }, { fs });
}

export const registerChrome = registerBrowser;
