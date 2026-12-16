// Routing and registration must agree on the browser builds that can own an MCP session.
export const browserTargets = {
  chrome: { platform: 'chrome', label: 'Google Chrome' },
  chromium: { platform: 'chrome', label: 'Chromium' },
  'chrome-for-testing': { platform: 'chrome', label: 'Chrome for Testing' },
  firefox: { platform: 'firefox', label: 'Firefox' },
};

export const browserTargetNames = Object.keys(browserTargets);

// The Firefox add-on ID is part of the registered native host identity, so code copies must agree with the manifest.
export const firefoxAddonId = 'ainsep-in-firefox@ainsep.local';

export function validateProfileAlias(value = '') {
  if (value === '') return value;
  if (value === 'default')
    throw new Error('The profile alias “default” is reserved. Leave it blank for the default connection.');
  // Aliases are embedded in native host names and socket paths, so both must accept the same characters.
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(value)) {
    throw new Error(
      'Use a profile alias of 1–24 lowercase letters, numbers or underscores, starting with a letter. Leave it blank for the default connection.',
    );
  }
  return value;
}
