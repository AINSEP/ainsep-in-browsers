import assert from 'node:assert/strict';
import { verifyPackageImports } from '../scripts/build-imports.mjs';
import { verifyManifestFiles } from '../scripts/build-files.mjs';
import { readJson } from '../scripts/build-manifest.mjs';
import { join } from 'node:path';

const chromeOnly =
  /^platform\/(?:offscreen\/|visual\/|(?:capture|debugger-lease|diagnostics|dialogs|evaluate|interactions|page-log)\.js$)/;
const firefoxOnly = /^platform\/(?:background\.html|page-activity\.js|request-log\.js|run-script\.js)$/;

export async function assertBrowserPackage(directory, files, browser) {
  const forbidden = browser === 'chrome' ? firefoxOnly : chromeOnly;
  assert.ok(files.every((file) => /^(?:(?:platform|core|webext|protocol)\/|manifest\.json$)/.test(file)));
  assert.deepEqual(
    files.filter((file) => forbidden.test(file)),
    [],
    browser,
  );
  verifyManifestFiles(await readJson(join(directory, 'manifest.json')), browser, files);
  await verifyPackageImports(directory, files);
}
