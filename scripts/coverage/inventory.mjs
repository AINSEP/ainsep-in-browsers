import { readdirSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

export const releaseSources = ['scripts/release.mjs', 'scripts/build-files.mjs', 'scripts/build-imports.mjs', 'scripts/build-manifest.mjs'];

export const coverageExclusions = [
  'scripts/coverage/coverage.mjs', // Prepares instrumentation and collects reports in the parent process.
  'scripts/coverage/loader.mjs', // Loads instrumented sources from the loader thread.
  'scripts/coverage/register.mjs', // Registers the loader and collects counters outside the instrumented modules.
];

function javaScriptFiles(directory, extension = /\.m?js$/u) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : javaScriptFiles(file, extension);
    return entry.isFile() && extension.test(entry.name) ? [file] : [];
  });
}

export function runtimeFiles(root) {
  const sources = javaScriptFiles(join(root, 'src')).filter((file) => !/\.(?:test|spec)\./u.test(basename(file)));
  const excluded = new Set([...releaseSources, ...coverageExclusions]);
  const scripts = javaScriptFiles(join(root, 'scripts'), /\.[cm]?js$/u).filter(
    (file) => !excluded.has(relative(root, file).split(sep).join('/')),
  );
  return [...sources, ...javaScriptFiles(join(root, 'apps')), ...scripts].sort();
}
