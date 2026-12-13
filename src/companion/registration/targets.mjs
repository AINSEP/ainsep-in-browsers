import path from 'node:path';

import { browserTargets, browserTargetNames } from '../../protocol/targets.js';

export { browserTargetNames };

// Native Messaging directories are local installation details.
const directories = {
  chrome: { darwin: 'Google/Chrome', linux: 'google-chrome' },
  chromium: { darwin: 'Chromium', linux: 'chromium' },
  'chrome-for-testing': { darwin: 'Google/Chrome for Testing', linux: 'google-chrome-for-testing' },
};

export function browserTarget(value = 'chrome') {
  if (!Object.hasOwn(browserTargets, value)) throw new Error(`Choose ${browserTargetNames.join(', ')}.`);
  return { name: value, ...browserTargets[value], ...directories[value] };
}

// The tool set and extension host name follow the browser engine, not the build.
export const targetPlatform = (value) => browserTarget(value).platform;

export function launcherName(target, alias) {
  return `${browserTarget(target).name}-native-host${alias ? '-' + alias : ''}`;
}

export function socketName(target, alias) {
  const { name } = browserTarget(target);
  return `${name === 'chrome' ? '' : name + '-'}bridge${alias ? '-' + alias : ''}.sock`;
}

// Chromium-family browsers read user-level hosts from <user data dir>/NativeMessagingHosts.
// Firefox has one per-user directory, whatever profile is running.
export function nativeHostDirectory(target, { home, platform, configHome, userDataDir }) {
  const { name, darwin, linux } = browserTarget(target);
  if (name === 'firefox') {
    if (userDataDir) throw new Error('Firefox has no per-profile Native Messaging directory. Use --profile instead.');
    return platform === 'darwin'
      ? path.join(home, 'Library/Application Support/Mozilla/NativeMessagingHosts')
      : path.join(home, '.mozilla/native-messaging-hosts');
  }
  if (userDataDir !== undefined) {
    if (!path.isAbsolute(userDataDir ?? '')) throw new Error('Pass an absolute --user-data-dir.');
    return path.join(path.resolve(userDataDir), 'NativeMessagingHosts');
  }
  const data =
    platform === 'darwin'
      ? path.join(home, 'Library/Application Support', darwin)
      : path.join(configHome || path.join(home, '.config'), linux);
  return path.join(data, 'NativeMessagingHosts');
}
