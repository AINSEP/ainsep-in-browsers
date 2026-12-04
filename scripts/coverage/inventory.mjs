import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

export const releaseSources = ['scripts/release.mjs', 'scripts/build-files.mjs', 'scripts/build-imports.mjs', 'scripts/build-manifest.mjs'];

function javaScriptFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : javaScriptFiles(file);
    return entry.isFile() && /\.m?js$/u.test(entry.name) ? [file] : [];
  });
}

export function runtimeFiles(root) {
  const sources = javaScriptFiles(join(root, 'src')).filter((file) => !/\.(?:test|spec)\./u.test(basename(file)));
  return [...sources, ...javaScriptFiles(join(root, 'apps'))].sort();
}
