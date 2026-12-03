import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const extensionPath = 'apps/chrome-extension';
const pluginPath = 'agent-plugin/ainsep-browser';
const firefoxId = 'ainsep-in-firefox@ainsep.local';

export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function readBuildMetadata(root) {
  const { version } = await readJson(join(root, 'package.json'));
  if (typeof version !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(version)) {
    throw new Error('Ainsep needs a versioned Manifest V3 manifest.');
  }
  const extensionPackage = await readJson(join(root, extensionPath, 'package.json'));
  if (extensionPackage.version !== version || extensionPackage.type !== 'module') {
    throw new Error('The extension package version and module settings must match the release.');
  }
  for (const file of ['plugin.json', '.claude-plugin/plugin.json']) {
    const path = join(pluginPath, file);
    if ((await readJson(join(root, path))).version !== version) {
      throw new Error(`${path} version must match the root package version (${version}).`);
    }
  }
  return { version, extensionPackage };
}

export async function verifyToolsVersion(extension, version) {
  const file = pathToFileURL(join(extension, 'protocol/tools.js'));
  // A watcher must recheck the version after tools.js changes.
  file.search = createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
  const { ainsepVersion } = await import(file);
  if (ainsepVersion !== version) {
    throw new Error('The companion version must match the extension manifests.');
  }
}

function verifyManifestIdentity(browser, manifest, overlay) {
  const versionMatches = overlay.version === undefined || overlay.version === manifest.version;
  if (browser === 'chrome') {
    if (manifest.manifest_version !== 3 || !versionMatches) {
      throw new Error('Ainsep needs a versioned Manifest V3 manifest.');
    }
  } else if (
    manifest.manifest_version !== 3 ||
    !versionMatches ||
    typeof manifest.name !== 'string' ||
    !manifest.name.trim() ||
    manifest.browser_specific_settings?.gecko?.id !== firefoxId
  ) {
    throw new Error('The Firefox manifest must have a name, the same version as Chrome and a stable add-on ID.');
  }
}

export async function generateManifest(extension, browser, version, mode = 'release') {
  const [base, overlay] = await Promise.all([
    readJson(join(extension, 'manifest.base.json')),
    readJson(join(extension, browser, 'manifest.json')),
  ]);
  const manifest = { ...base, ...overlay, version };
  // Chrome's overlay lists the existing permission order. Append any shared permissions it omits.
  if (base.permissions || overlay.permissions) {
    manifest.permissions = [...new Set([...(overlay.permissions ?? []), ...(base.permissions ?? [])])];
  }
  verifyManifestIdentity(browser, manifest, overlay);
  delete manifest.key;
  if (browser === 'chrome' && mode === 'dev') {
    manifest.key = await readJson(new URL('./chrome-dev-key.json', import.meta.url));
  }
  return manifest;
}
