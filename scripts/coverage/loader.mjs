import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseSources, runtimeFiles } from './inventory.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const loadedRoot = process.env.AINSEP_COVERAGE_SOURCE ?? root;
const scriptsDirectory = join(loadedRoot, 'scripts') + sep;
const mainCheckout = resolve(loadedRoot) === resolve(root);
// Alternate release checkouts may substitute fixture scripts. Measure runtime scripts in the main checkout only.
const runtime = runtimeFiles(loadedRoot).filter((file) => mainCheckout || !file.startsWith(scriptsDirectory));
const projectFiles = new Set([...runtime, ...releaseSources.map((file) => join(loadedRoot, file))]);

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.startsWith('file:') || result.format !== 'module') return result;
  const file = fileURLToPath(url);
  if (!projectFiles.has(file)) return result;
  const source = await readFile(join(process.env.AINSEP_COVERAGE_INSTRUMENTED, relative(loadedRoot, file)), 'utf8');
  return { ...result, source };
}
