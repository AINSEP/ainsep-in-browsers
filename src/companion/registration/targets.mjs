import path from 'node:path';

// Each install target is one browser build with its own Native Messaging directory.
// Launchers and sockets are named per target and profile alias, so registrations never collide.
// `chrome` and `firefox` keep the names that earlier releases wrote.
const targets = {
  chrome: { platform: 'chrome', label: 'Google Chrome', darwin: 'Google/Chrome', linux: 'google-chrome' },
  chromium: { platform: 'chrome', label: 'Chromium', darwin: 'Chromium', linux: 'chromium' },
  'chrome-for-testing': {
    platform: 'chrome',
    label: 'Chrome for Testing',
    darwin: 'Google/Chrome for Testing',
    linux: 'google-chrome-for-testing',
  },
  firefox: { platform: 'firefox', label: 'Firefox' },
};

export const browserTargetNames = Object.keys(targets);

export function browserTarget(value = 'chrome') {
  if (!Object.hasOwn(targets, value)) throw new Error(`Choose ${browserTargetNames.join(', ')}.`);
  return { name: value, ...targets[value] };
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
