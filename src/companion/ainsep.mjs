import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateProfileAlias } from '../protocol/profile.js';
import { firefoxAddonId } from '../protocol/targets.js';
import { startCompanion } from './companion.mjs';
import { installPlan, registerBrowsers, registrationPlan, unregisterBrowser } from './install.mjs';
import { serveMcp } from './mcp.mjs';
import { companionDiscoveryPath, readCompanionDiscovery } from './registration/discovery.mjs';
import { browserTarget, browserTargetNames } from './registration/targets.mjs';
import { selfInstall } from './self-install.mjs';

const profileOption = /** @type {const} */ ({ profile: { type: 'string' } });
const browserOptions = /** @type {const} */ ({ ...profileOption, browser: { type: 'string' } });
const registrationFlags = /** @type {const} */ ({ ...browserOptions, 'user-data-dir': { type: 'string' } });
let profile = '';

function namedProfile(value) {
  if (value === '') throw new Error('Pass a nonempty alias with --profile.');
  return validateProfileAlias(value);
}

function configuredSocketDirectory() {
  return process.env.AINSEP_SOCKET_DIR || undefined;
}

async function launchNative(platform, options) {
  const { values } = parseArgs({ args: options,
    options: /** @type {Partial<typeof browserOptions>} */ (platform === 'chrome' ? browserOptions : profileOption) });
  profile = namedProfile(values.profile);
  const browser = values.browser ?? platform;
  if (browserTarget(browser).platform !== platform) throw new Error(`The ${platform} host cannot serve ${browser}.`);
  const companion = await startCompanion({ profile, browser, socketDirectory: configuredSocketDirectory(),
    onClose: () => process.stdin.pause() });
  process.once('SIGINT', companion.close);
  process.once('SIGTERM', companion.close);
}

/** @param {string[]} args */
function launchChrome([expected, caller, ...options]) {
  if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(expected ?? '') || caller !== expected) {
    throw new Error('Chrome did not identify the registered Ainsep extension.');
  }
  return launchNative('chrome', options);
}

/** @param {string[]} args */
function launchFirefox([expectedId, expectedManifest, manifest, caller, ...options]) {
  if (!/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(expectedId ?? '') || caller !== expectedId
    || !expectedManifest?.startsWith('/') || manifest !== expectedManifest) {
    throw new Error('Firefox did not identify the registered Ainsep add-on and host manifest.');
  }
  return launchNative('firefox', options);
}

function registrationOptions(values) {
  profile = namedProfile(values.profile);
  return { profile, browser: /** @type {string | undefined} */ (values.browser),
    userDataDir: /** @type {string | undefined} */ (values['user-data-dir']), configHome: process.env.XDG_CONFIG_HOME };
}

const installFlags = /** @type {const} */ ({
  ...registrationFlags,
  browser: { type: 'string', multiple: true },
  'chrome-id': { type: 'string' },
  'dry-run': { type: 'boolean' },
  silent: { type: 'boolean' },
  json: { type: 'boolean' },
});

function selectedBrowsers(values, extensionId) {
  const names = values.browser ?? [];
  if (names.includes('all')) {
    if (names.length !== 1) throw new Error('Use --browser all without other browser targets.');
    return browserTargetNames;
  }
  if (names.length) return [...new Set(names)];
  return values.silent && !extensionId && !values['chrome-id'] ? [] : ['chrome'];
}

function browserPlans(values, extensionId) {
  const browsers = selectedBrowsers(values, extensionId);
  if (browsers.length > 1 && (extensionId !== undefined || values['user-data-dir'] !== undefined)) {
    throw new Error('Use --chrome-id with multiple browsers and --user-data-dir with only one browser.');
  }
  const options = registrationOptions({ ...values, browser: undefined });
  return browsers.map((browser) => {
    const id = browserTarget(browser).platform === 'firefox' ? firefoxAddonId : values['chrome-id'];
    return installPlan({ ...options, browser, extensionId: extensionId ?? id, entry: fileURLToPath(import.meta.url) });
  });
}

function preview(plans) {
  const entries = plans.map(({ manifest, launcher, config }) => ({ manifest, launcher, config }));
  console.log(JSON.stringify(entries.length === 1 ? entries[0] : entries, null, 2));
}

function reportInstall(result, plans, values) {
  if (values.json || values.silent) {
    console.log(JSON.stringify(result));
    return;
  }
  if (result.status === 'newer-present') console.log(`AINSEP is already newer (${result.version}, bridge ${result.bridgeVersion}).`);
  for (const plan of plans) {
    console.log(`Registered AINSEP in Browsers for ${plan.label}. The extension connects automatically unless you disconnected it.
${plan.manifest}`);
  }
}

async function install(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: installFlags });
  if (positionals.length > 1) throw new Error('Pass one Ainsep extension ID.');
  if (values['dry-run'] && (values.silent || values.json)) throw new Error('Use --dry-run separately from --silent and --json.');
  const plans = browserPlans(values, positionals[0]);
  if (values['dry-run']) return preview(plans);
  const discovery = companionDiscoveryPath({ localAppData: process.env.LOCALAPPDATA });
  reportInstall(await registerBrowsers(plans, { discovery }), plans, values);
}

async function installArchive(args) {
  process.stdout.write(await selfInstall(args));
}

async function uninstall(args) {
  const { values } = parseArgs({ args, options: registrationFlags });
  const plan = registrationPlan(registrationOptions(values));
  await unregisterBrowser(plan);
  console.log(`Unregistered AINSEP in Browsers for ${plan.label}.\n${plan.manifest}`);
}

async function locate(args) {
  parseArgs({ args });
  const file = companionDiscoveryPath({ localAppData: process.env.LOCALAPPDATA });
  const discovery = await readCompanionDiscovery(file);
  if (!discovery) {
    throw new Error('No AINSEP companion is registered. From the AINSEP installation, run node src/companion/ainsep.mjs install <extension-id>.');
  }
  console.log(JSON.stringify(discovery, null, 2));
}

function launchMcp(args) {
  const { values } = parseArgs({ args, options: browserOptions });
  profile = namedProfile(values.profile);
  const mcp = serveMcp({ profile, browser: browserTarget(/** @type {string | undefined} */ (values.browser)).name, socketDirectory: configuredSocketDirectory() });
  process.once('SIGINT', mcp.close);
  process.once('SIGTERM', mcp.close);
}

function usage() {
  const browsers = browserTargetNames.join('|');
  const endpoint = `[--browser ${browsers}] [--profile <alias>]`;
  const registration = `${endpoint} [--user-data-dir <dir>]`;
  console.error(`Usage: node ainsep.mjs mcp ${endpoint} | install <extension-id> ${registration} [--dry-run] | uninstall ${registration} | locate | self-install [--archive <path-or-URL>] [-- <install-options>]`);
  process.exitCode = 1;
}

function runMode(mode, args) {
  switch (mode) {
    case 'mcp': return launchMcp(args);
    case 'native': return launchChrome(args);
    case 'native-firefox': return launchFirefox(args);
    case 'install': return install(args);
    case 'self-install': return installArchive(args);
    case 'uninstall': return uninstall(args);
    case 'locate': return locate(args);
    default: return usage();
  }
}

export function isMain(url) {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(url);
  } catch {
    return false;
  }
}

export async function main([mode, ...args] = process.argv.slice(2)) {
  profile = '';
  try {
    await runMode(mode, args);
  } catch (error) {
    const endpoint = profile ? ` for profile “${profile}”` : '';
    console.error(error.companionListening ? `An Ainsep companion is already listening${endpoint}. Disconnect that companion or choose a different alias.` : error.message);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) await main();
