import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateProfileAlias } from '../protocol/profile.js';
import { startCompanion } from './companion.mjs';
import { installPlan, registerBrowser } from './install.mjs';
import { serveMcp } from './mcp.mjs';
import { browserTarget, browserTargetNames } from './registration/targets.mjs';

const profileOption = /** @type {const} */ ({ profile: { type: 'string' } });
const browserOptions = /** @type {const} */ ({ ...profileOption, browser: { type: 'string' } });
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

async function install(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true,
    options: { ...browserOptions, 'user-data-dir': { type: 'string' }, 'dry-run': { type: 'boolean' } } });
  if (positionals.length > 1) throw new Error('Pass one Ainsep extension ID.');
  profile = namedProfile(values.profile);
  const plan = installPlan({ extensionId: positionals[0], profile, browser: /** @type {string | undefined} */ (values.browser), userDataDir: /** @type {string | undefined} */ (values['user-data-dir']),
    entry: fileURLToPath(import.meta.url), configHome: process.env.XDG_CONFIG_HOME });
  if (values['dry-run']) console.log(JSON.stringify({ manifest: plan.manifest, launcher: plan.launcher, config: plan.config }, null, 2));
  else {
    await registerBrowser(plan);
    console.log(`Registered AINSEP in Browsers for ${plan.label}. The extension connects automatically unless you disconnected it.\n${plan.manifest}`);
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
  try {
    if (mode === 'mcp') {
      const { values } = parseArgs({ args, options: browserOptions });
      profile = namedProfile(values.profile);
      serveMcp({ profile, browser: browserTarget(/** @type {string | undefined} */ (values.browser)).name, socketDirectory: configuredSocketDirectory() });
    } else if (mode === 'native') {
      await launchChrome(args);
    } else if (mode === 'native-firefox') {
      await launchFirefox(args);
    } else if (mode === 'install') {
      await install(args);
    } else {
      const browsers = browserTargetNames.join('|');
      console.error(`Usage: node ainsep.mjs mcp [--browser ${browsers}] [--profile <alias>] | install <extension-id> [--browser ${browsers}] [--profile <alias>] [--user-data-dir <dir>] [--dry-run]`);
      process.exitCode = 1;
    }
  } catch (error) {
    const endpoint = profile ? ` for profile “${profile}”` : '';
    console.error(error.code === 'EADDRINUSE' ? `An Ainsep companion is already listening${endpoint}. Disconnect that companion or choose a different alias.` : error.message);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) await main();
