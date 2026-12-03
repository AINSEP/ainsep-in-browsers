import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const harnesses = new Set(['firefox-smoke.mjs', 'headed-demo.mjs', 'smoke.mjs', 'test-browser.mjs']);

export const releaseSources = ['scripts/build-release.mjs', 'scripts/build-files.mjs', 'scripts/build-manifest.mjs'];

export function runtimeFiles(root) {
  return ['apps/chrome-extension', 'apps/chrome-native-host'].flatMap((directory) =>
    readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.m?js$/.test(entry.name)
        && !/\.(?:test|spec)\./.test(entry.name) && !harnesses.has(entry.name))
      .map(({ parentPath, name }) => join(parentPath, name))
  ).sort();
}
