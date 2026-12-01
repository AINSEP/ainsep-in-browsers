import { access, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { profileNativeHostName, validateProfileAlias } from '../chrome-extension/lib/profile.js';
import { browserPlatform } from '../chrome-extension/lib/tool-platform.js';

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

export function installPlan({ extensionId, entry, profile, browser = 'chrome', node = process.execPath, home = homedir(), platform = process.platform, configHome = process.env.XDG_CONFIG_HOME }) {
  browserPlatform(browser);
  const firefox = browser === 'firefox';
  if (firefox ? !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(extensionId ?? '') : !/^[a-p]{32}$/.test(extensionId ?? '')) {
    throw new Error(firefox ? 'Pass the Firefox add-on ID from about:debugging.' : 'Pass the 32-character Ainsep extension ID from chrome://extensions.');
  }
  if (!['darwin', 'linux'].includes(platform)) throw new Error('The Ainsep installer currently supports macOS and Linux.');
  const alias = validateProfileAlias(profile);
  const name = profileNativeHostName(alias, browser);
  const base = firefox
    ? (platform === 'darwin' ? path.join(home, 'Library/Application Support/Mozilla/NativeMessagingHosts') : path.join(home, '.mozilla/native-messaging-hosts'))
    : path.join(platform === 'darwin' ? path.join(home, 'Library/Application Support/Google/Chrome')
      : path.join(configHome || path.join(home, '.config'), 'google-chrome'), 'NativeMessagingHosts');
  const manifest = path.join(base, `${name}.json`);
  const origin = `chrome-extension://${extensionId}/`;
  const launcher = path.join(home, '.local/share/ainsep', `${browser}-native-host${alias ? '-' + alias : ''}`);
  const args = alias ? ` --profile ${quote(alias)}` : '';
  return {
    launcher,
    manifest,
    script: `#!/bin/sh\nexec ${quote(node)} ${quote(entry)} ${firefox
      ? `native-firefox ${quote(extensionId)} ${quote(manifest)}` : `native ${quote(origin)}`} "$@"${args}\n`,
    config: {
      name,
      description: 'AINSEP on Browsers companion',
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
  await writeFileSafely(plan.launcher, plan.script, 0o700);
  await writeFileSafely(plan.manifest, JSON.stringify(plan.config, null, 2) + '\n', 0o600);
}

export const registerChrome = registerBrowser;
