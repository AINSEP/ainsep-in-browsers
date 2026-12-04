import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint, RuleTester } from 'eslint';
import architecture from '../../../scripts/eslint/architecture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({ languageOptions: { globals: { browser: 'readonly', document: 'readonly' } } });

function fixture(file, code) {
  return { filename: join(root, file), code };
}

function invalidImport(file, code, layer, specifier) {
  return { ...fixture(file, code), errors: [{ messageId: 'layer', data: { layer, specifier } }] };
}

tester.run('layer-imports', architecture.rules['layer-imports'], {
  valid: [
    fixture('src/protocol/profile.js', 'import "./capabilities.js";'),
    fixture('src/core/panel/panel.js', 'export { limit } from "../../protocol/limits.js";'),
    fixture('src/core/panel/panel.js', 'import "../files.js";'),
    fixture('src/webext/ports.js', 'import "./tabs.js"; import "../core/ports.js"; import "../protocol/tools.js";'),
    fixture('src/chrome/panel.js', 'import "./ports.js"; import "../webext/ports.js"; import "../protocol/tools.js";'),
    fixture(
      'src/firefox/panel.js',
      'import "./ports.js"; import "../webext/ports.js"; import "../core/panel/panel.js";',
    ),
    fixture('src/chrome/visual/panel.js', 'import("../../core/panel/panel.js");'),
    fixture(
      'src/companion/install.mjs',
      'import "node:path"; import "pkg/subpath"; import "./registration/targets.mjs";',
    ),
    fixture('src/companion/registration/targets.mjs', 'export * from "../../protocol/profile.js";'),
    fixture('src/core/loader.js', 'export const load = (path) => import(path);'),
    fixture('scripts/build.mjs', 'import "node:path"; import "eslint";'),
  ],
  invalid: [
    invalidImport('src/protocol/tools.js', 'import "../core/ports.js";', 'protocol', '../core/ports.js'),
    invalidImport('src/core/ports.js', 'import "../webext/ports.js";', 'core', '../webext/ports.js'),
    invalidImport('src/webext/ports.js', 'export * from "../firefox/ports.js";', 'webext', '../firefox/ports.js'),
    invalidImport(
      'src/chrome/visual/panel.js',
      'export * as ports from "../../firefox/ports.js";',
      'chrome',
      '../../firefox/ports.js',
    ),
    invalidImport(
      'src/firefox/panel.js',
      'import("../core/../chrome/ports.js");',
      'firefox',
      '../core/../chrome/ports.js',
    ),
    invalidImport('src/core/ports.js', 'import(`../chrome/ports.js`);', 'core', '../chrome/ports.js'),
    invalidImport(
      'src/core/panel/panel.js',
      'import("./%2e%2e/%2e%2e/chrome/panel.js");',
      'core',
      './%2e%2e/%2e%2e/chrome/panel.js',
    ),
    invalidImport(
      'src/companion/install.mjs',
      'export { ports } from "../core/ports.js";',
      'companion',
      '../core/ports.js',
    ),
    invalidImport(
      'src/core/panel/panel.js',
      'import "../../../scripts/build.mjs";',
      'core',
      '../../../scripts/build.mjs',
    ),
    invalidImport('src/chrome/panel.js', 'import "node:path";', 'chrome', 'node:path'),
    invalidImport('src/firefox/panel.js', 'import("pkg/subpath");', 'firefox', 'pkg/subpath'),
  ],
});

function invalidGlobal(file, code, name) {
  return { ...fixture(file, code), errors: [{ messageId: 'global', data: { name } }] };
}

tester.run('no-browser-globals', architecture.rules['no-browser-globals'], {
  valid: [
    fixture('src/core/panel/panel.js', 'export const render = ({ document }) => document.createElement("div");'),
    fixture(
      'src/core/panel/panel.js',
      'let document; export const start = (window) => { document = window.document; };',
    ),
    fixture(
      'src/webext/tabs.js',
      'export const adapter = (api) => ({ browser: api, query: () => api.tabs.query({}) });',
    ),
    fixture('src/protocol/tools.js', 'export const tools = { chrome: [], firefox: [] };'),
    fixture('src/core/ports.js', 'export const route = (ports) => ports.browser.activeTab();'),
    fixture('src/core/download.js', 'export const download = (url) => fetch(new URL(url));'),
  ],
  invalid: [
    invalidGlobal('src/core/ports.js', 'export const tabs = chrome.tabs;', 'chrome'),
    invalidGlobal('src/webext/tabs.js', 'export const tabs = browser.tabs;', 'browser'),
    invalidGlobal('src/core/panel/panel.js', 'export const heading = document.createElement("h1");', 'document'),
    invalidGlobal(
      'src/core/ports.js',
      'const host = globalThis; export const tabs = host["chrome"].tabs;',
      'globalThis',
    ),
    invalidGlobal('src/webext/tabs.js', 'export const tabs = globalThis?.browser?.tabs;', 'globalThis'),
    invalidGlobal('src/protocol/profile.js', 'export const origin = window.location.origin;', 'window'),
    invalidGlobal('src/protocol/profile.js', 'export const { browser: api } = self;', 'self'),
    invalidGlobal('src/core/ports.js', 'export const language = navigator.language;', 'navigator'),
    invalidGlobal('src/core/ports.js', 'export const url = location.href;', 'location'),
    invalidGlobal('src/core/ports.js', 'export const available = typeof localStorage !== "undefined";', 'localStorage'),
  ],
});

it('exempts composition roots and injected functions from the global rule only', async () => {
  const eslint = new ESLint({ cwd: root });
  const exempt = [
    'src/chrome/background.js',
    'src/chrome/panel.js',
    'src/chrome/offscreen/downloads.js',
    'src/firefox/background.js',
    'src/firefox/panel.js',
    'src/companion/ainsep.mjs',
    'src/core/page/page.js',
    'src/chrome/visual/visual-pointer.js',
  ];
  const checked = [
    'src/core/panel/panel-core.js',
    'src/core/page/nested/page.js',
    'src/protocol/tools.js',
    'src/webext/ports.js',
    'src/chrome/visual/visual-panel.js',
    'src/firefox/ports.js',
    'src/companion/install.mjs',
  ];
  for (const file of [...exempt, ...checked]) {
    const { rules } = await eslint.calculateConfigForFile(file);
    assert.ok(rules['architecture/layer-imports'][0] > 0, file);
    assert.equal(rules['architecture/no-browser-globals'][0] === 0, exempt.includes(file), file);
  }
});
