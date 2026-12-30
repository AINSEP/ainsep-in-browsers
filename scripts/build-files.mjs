import { copyFile, mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { dirname, extname, join, posix } from 'node:path';

const assets = new Set([
  '.js',
  '.mjs',
  '.html',
  '.css',
  '.json',
  '.png',
  '.jpg',
  '.jpeg',
  '.svg',
  '.webp',
  '.woff2',
  '.wasm',
]);
const sharedLayers = ['core', 'protocol', 'webext'];
// Only the Firefox adapters import these page functions. Chrome uses its debugger for input and console logs.
const unusedShared = {
  chrome: new Set(['core/page/console-hook.js', 'core/page/synthetic-input.js']),
  firefox: new Set(),
};
const extensionOmissions = new Set([
  'companion',
  'manifest.json',
  'manifest.base.json',
  'manifest.firefox.json',
  'package.json',
  'package-lock.json',
  'test-browser.mjs',
]);

export function packageFile(file, browser) {
  const [layer, ...path] = file.split('/');
  if (layer === browser) return ['platform', ...path].join('/');
  return file;
}

function browserFiles(files, browser) {
  const layers = [...sharedLayers, browser];
  return files.filter((file) => layers.includes(file.split('/', 1)[0]) && !unusedShared[browser].has(file));
}

export const epoch = new Date('2000-01-01T00:00:00Z');

function isRuntimeFile(entry, extensions) {
  return entry.isFile() && extensions.has(extname(entry.name)) && !/\.(?:test|spec)\./.test(entry.name);
}

function isOmitted(name, omissions) {
  return name.startsWith('.') || name === 'node_modules' || omissions.has(name);
}

export async function runtimePaths(
  directory,
  extensions,
  { omissions = new Set(), prefix = '', readDirectory = readdir } = {},
) {
  const entries = await readDirectory(join(directory, prefix), { withFileTypes: true });
  entries.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
  const files = [];
  for (const entry of entries) {
    if (isOmitted(entry.name, omissions)) continue;
    const relative = join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Resolve the symbolic link before packaging ${relative}.`);
    if (entry.isDirectory()) {
      files.push(...(await runtimePaths(directory, extensions, { omissions, prefix: relative, readDirectory })));
    } else if (isRuntimeFile(entry, extensions)) {
      files.push(relative);
    }
  }
  return files;
}

export function extensionPaths(extension) {
  return runtimePaths(extension, assets, { omissions: extensionOmissions });
}

export async function copyFiles(destination, source, { entries, destinationPath = (entry) => entry }) {
  for (const entry of entries) {
    const file = join(destination, destinationPath(entry));
    await mkdir(dirname(file), { recursive: true });
    await copyFile(join(source, entry), file);
    await utimes(file, epoch, epoch);
  }
}

export async function writeExtension(destination, extension, { inputs, manifest, browser }) {
  const files = browserFiles(inputs, browser);
  const entries = files.map((file) => packageFile(file, browser));
  verifyManifestFiles(manifest, browser, entries);
  await mkdir(destination, { recursive: true });
  await copyFiles(destination, extension, { entries: files, destinationPath: (file) => packageFile(file, browser) });
  const file = join(destination, 'manifest.json');
  await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
  await utimes(file, epoch, epoch);
  return entries;
}

export function resolvePackagePath(reference, importer = '') {
  if (typeof reference !== 'string' || !reference) return undefined;
  let path;
  try {
    path = decodeURIComponent(reference.split(/[?#]/, 1)[0]);
  } catch {
    return undefined;
  }
  if (!path || path.includes('\\') || path.startsWith('//')) return undefined;
  const resolved = path.startsWith('/') ? posix.normalize(path.slice(1)) : posix.join(posix.dirname(importer), path);
  if (resolved === '..' || resolved.startsWith('../')) return undefined;
  return resolved;
}

function iconPaths(icon) {
  return typeof icon === 'string' ? [icon] : Object.values(icon ?? {});
}

function requiredManifestPaths(manifest, browser) {
  const sidebarIcons = iconPaths(manifest.sidebar_action?.default_icon);
  return browser === 'chrome'
    ? [manifest.background?.service_worker, manifest.side_panel?.default_path]
    : [manifest.background?.page, manifest.sidebar_action?.default_panel, sidebarIcons[0]];
}

function manifestPaths(manifest, browser) {
  const actions = [manifest.action, manifest.browser_action, manifest.page_action, manifest.sidebar_action];
  return [
    ...requiredManifestPaths(manifest, browser),
    ...iconPaths(manifest.icons),
    ...actions.flatMap((action) => [...iconPaths(action?.default_icon), ...[action?.default_popup].filter(Boolean)]),
    ...Object.values(manifest.chrome_url_overrides ?? {}),
    ...(manifest.background?.scripts ?? []),
    ...(manifest.content_scripts ?? []).flatMap(({ js = [], css = [] }) => [...js, ...css]),
    ...[manifest.options_page, manifest.options_ui?.page, manifest.devtools_page].filter(Boolean),
  ];
}

function resourceExists(reference, files) {
  const path = resolvePackagePath(reference);
  if (!path?.includes('*')) return files.has(path);
  const escaped = path.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`^${escaped.join('.*')}$`);
  return [...files].some((file) => pattern.test(file));
}

export function verifyManifestFiles(manifest, browser, entries) {
  const files = new Set([...entries, 'manifest.json']);
  const paths = manifestPaths(manifest, browser);
  const resources = (manifest.web_accessible_resources ?? []).flatMap(({ resources }) => resources);
  const missing = paths.findIndex((file) => !files.has(resolvePackagePath(file)));
  const missingResource = resources.findIndex((file) => !resourceExists(file, files));
  if (missing >= 0 || missingResource >= 0) {
    const name = browser === 'chrome' ? 'Chrome' : 'Firefox';
    const file = missing >= 0 ? paths[missing] : resources[missingResource];
    throw new Error(`A ${name} manifest entry points to a file missing from the release (${file ?? 'path missing'}).`);
  }
}
