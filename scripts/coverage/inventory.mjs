import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export const releaseSources = ['scripts/release.mjs', 'scripts/build-files.mjs', 'scripts/build-imports.mjs', 'scripts/build-manifest.mjs'];

export function runtimeFiles(root) {
  const files = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.m?js$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name))
    .map(({ parentPath, name }) => join(parentPath, name));
  return [...files, join(root, 'apps/chrome-native-host/ainsep.mjs')].sort();
}
