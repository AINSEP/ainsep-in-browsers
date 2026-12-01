import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateProfileAlias } from '../chrome-extension/lib/profile.js';
import { browserPlatform } from '../chrome-extension/lib/tool-platform.js';
import { startCompanion } from './companion.mjs';
import { installPlan, registerBrowser } from './install.mjs';
import { serveMcp } from './mcp.mjs';

const [mode, ...args] = process.argv.slice(2);
const profileOption = { profile: { type: 'string' } };
const browserOptions = { ...profileOption, browser: { type: 'string' } };
let profile = '';

function namedProfile(value) {
  if (value === '') throw new Error('Pass a nonempty alias with --profile.');
  return validateProfileAlias(value);
}

async function launchNative(browser, options) {
  const { values } = parseArgs({ args: options, options: profileOption });
  profile = namedProfile(values.profile);
  const companion = await startCompanion({ profile, browser, onClose: () => process.stdin.pause() });
  process.once('SIGINT', companion.close);
  process.once('SIGTERM', companion.close);
}

try {
  if (mode === 'mcp') {
    const { values } = parseArgs({ args, options: browserOptions });
    profile = namedProfile(values.profile);
    serveMcp({ profile, browser: browserPlatform(values.browser) });
  } else if (mode === 'native') {
    const [expected, caller, ...options] = args;
    if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(expected ?? '') || caller !== expected) {
      throw new Error('Chrome did not identify the registered Ainsep extension.');
    }
    await launchNative('chrome', options);
  } else if (mode === 'native-firefox') {
    const [expectedId, expectedManifest, manifest, caller, ...options] = args;
    if (!/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(expectedId ?? '') || caller !== expectedId
      || !expectedManifest?.startsWith('/') || manifest !== expectedManifest) {
      throw new Error('Firefox did not identify the registered Ainsep add-on and host manifest.');
    }
    await launchNative('firefox', options);
  } else if (mode === 'install') {
    const { values, positionals } = parseArgs({ args, options: { ...browserOptions, 'dry-run': { type: 'boolean' } }, allowPositionals: true });
    if (positionals.length > 1) throw new Error('Pass one Ainsep extension ID.');
    profile = namedProfile(values.profile);
    const browser = browserPlatform(values.browser);
    const plan = installPlan({ extensionId: positionals[0], profile, browser, entry: fileURLToPath(import.meta.url) });
    if (values['dry-run']) console.log(JSON.stringify({ manifest: plan.manifest, launcher: plan.launcher, config: plan.config }, null, 2));
    else {
      await registerBrowser(plan);
      console.log(`Registered AINSEP on Browsers for ${browser === 'firefox' ? 'Firefox' : 'Chrome'}. Open the sidebar and choose Connect companion.\n${plan.manifest}`);
    }
  } else {
    console.error('Usage: node ainsep.mjs mcp [--browser chrome|firefox] [--profile <alias>] | install <extension-id> [--browser chrome|firefox] [--profile <alias>] [--dry-run]');
    process.exitCode = 1;
  }
} catch (error) {
  const endpoint = profile ? ` for profile “${profile}”` : '';
  console.error(error.code === 'EADDRINUSE' ? `An Ainsep companion is already listening${endpoint}. Disconnect that companion or choose a different alias.` : error.message);
  process.exitCode = 1;
}
