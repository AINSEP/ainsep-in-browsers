import { createBrowser } from '../lib/browser.js';
import { createFirefoxExports } from '../lib/firefox-exports.js';

function firefoxFrames(frames) {
  return frames
    ?.filter((entry) => typeof entry.documentId === 'string')
    .map((entry) => ({ ...entry, documentLifecycle: entry.documentLifecycle ?? 'active' }));
}

export function createFirefoxBrowser(api) {
  const browser = createBrowser(api, { mapFrames: firefoxFrames });
  return { ...browser, ...createFirefoxExports(api, { getFrames: browser.frames }) };
}
