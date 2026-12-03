import assert from 'node:assert/strict';
import { verifyPackageImports } from '../scripts/build-imports.mjs';
import { verifyManifestFiles } from '../scripts/build-files.mjs';
import { readJson } from '../scripts/build-manifest.mjs';
import { join } from 'node:path';

const chromeOnly =
  /^(?:chrome\/|lib\/(?:chrome-[^/]+\.js|capture\.js|debugger-lease\.js|diagnostics\.js|dialogs\.js|downloads\.(?:html|js)|gif\.js|interactions\.js|visual-[^/]+\.js)$)/;
const firefoxOnly = /^(?:firefox\/|lib\/firefox-exports\.js$)/;

export async function assertBrowserPackage(directory, files, browser) {
  const forbidden = browser === 'chrome' ? firefoxOnly : chromeOnly;
  assert.deepEqual(
    files.filter((file) => forbidden.test(file)),
    [],
    browser,
  );
  verifyManifestFiles(await readJson(join(directory, 'manifest.json')), browser, files);
  await verifyPackageImports(directory, files);
}
