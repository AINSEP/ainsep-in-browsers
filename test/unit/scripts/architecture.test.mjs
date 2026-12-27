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

const sizeOptions = [{ max: 3, skipBlankLines: true, skipComments: true, IIFEs: true, exempt: ['wrapper', 'default'] }];
const longBody = '{\n  work();\n  work();\n}';

tester.run('max-lines-per-function', architecture.rules['max-lines-per-function'], {
  valid: [
    { code: `function wrapper() ${longBody}`, options: sizeOptions },
    { code: `export function wrapper() ${longBody}`, options: sizeOptions },
    { code: `const wrapper = () => ${longBody};`, options: sizeOptions },
    { code: `let wrapper = function () ${longBody};`, options: sizeOptions },
    { code: `export const wrapper = () => ${longBody};`, options: sizeOptions },
    { code: `const probe = function wrapper() ${longBody};`, options: sizeOptions },
    { code: `export default function () ${longBody}`, options: sizeOptions },
    { code: `export default function wrapper() ${longBody}`, options: [{ max: 3, exempt: ['wrapper'] }] },
    { code: 'function small() {}', options: sizeOptions },
    { code: 'function smallWithoutOptions() {}' },
    { code: 'function short() {\n  // Comment\n\n  work();\n}', options: sizeOptions },
    { code: `(() => ${longBody})();`, options: [{ max: 3 }] },
  ],
  invalid: [
    {
      code: 'function wrapper() {\n  function inner() {\n    work();\n    work();\n  }\n}',
      options: sizeOptions,
      errors: [{ messageId: 'exceed', line: 2, data: { name: "Function 'inner'", lineCount: 4, maxLines: 3 } }],
    },
    {
      code: 'function wrapper() {\n  function wrapper() {\n    work();\n    work();\n  }\n}',
      options: sizeOptions,
      errors: [{ messageId: 'exceed', line: 2, data: { name: "Function 'wrapper'", lineCount: 4, maxLines: 3 } }],
    },
    {
      code: `function wrapper() {\n  const wrapper = () => ${longBody};\n}`,
      options: sizeOptions,
      errors: [{ messageId: 'exceed', line: 2 }],
    },
    {
      code: `{\n  function wrapper() ${longBody}\n}`,
      options: sizeOptions,
      errors: [{ messageId: 'exceed', line: 2 }],
    },
    { code: `var wrapper = () => ${longBody};`, options: sizeOptions, errors: [{ messageId: 'exceed' }] },
    {
      code: `let wrapper; wrapper = function () ${longBody};`,
      options: sizeOptions,
      errors: [{ messageId: 'exceed' }],
    },
    { code: `function ordinary() ${longBody}`, options: sizeOptions, errors: [{ messageId: 'exceed' }] },
    { code: `const ordinary = () => ${longBody};`, options: sizeOptions, errors: [{ messageId: 'exceed' }] },
    { code: `let ordinary; ordinary = () => ${longBody};`, options: sizeOptions, errors: [{ messageId: 'exceed' }] },
    { code: `(() => ${longBody})();`, options: sizeOptions, errors: [{ messageId: 'exceed' }] },
    { code: `export default () => ${longBody};`, options: [3], errors: [{ messageId: 'exceed' }] },
    {
      code: `export default () => ${longBody};`,
      options: [{ max: 3, exempt: ['wrapper'] }],
      errors: [{ messageId: 'exceed' }],
    },
  ],
});

it('enforces the function-size rule in e2e scripts', async () => {
  const eslint = new ESLint({ cwd: root });
  const severities = {
    'test/e2e/firefox-smoke.mjs': 2,
    'test/e2e/headed-demo.mjs': 2,
    'test/e2e/smoke.mjs': 2,
    'test/browser-package.mjs': 0,
    'test/unit/helper.mjs': 0,
    'test/contract/helper.mjs': 0,
    'test/fixtures/helper.mjs': 0,
    'src/core/ports.test.js': 0,
  };
  for (const [file, severity] of Object.entries(severities)) {
    const { rules } = await eslint.calculateConfigForFile(file);
    assert.equal(rules['max-lines-per-function'][0], severity, file);
  }
});

it('lints the coverage scripts and ignores the root coverage output', async () => {
  const eslint = new ESLint({ cwd: root });
  const { rules } = await eslint.calculateConfigForFile('scripts/coverage/coverage.mjs');
  assert.deepEqual(rules.complexity, [2, 11], 'coverage scripts have the repository complexity limit');
  assert.equal(rules['max-lines-per-function'][0], 2, 'coverage scripts have the repository function-size limit');
  assert.equal(await eslint.isPathIgnored('coverage/generated.mjs'), true, 'root coverage output is ignored');
});

it('rejects raw errors and stacks in console arguments while allowing messages', async () => {
  const eslint = new ESLint({ cwd: root });
  const blocked = [
    'console.error(err);',
    'console.warn("Failed", error);',
    'console["warn"](e);',
    'console?.warn(reason);',
    'console.log(cause);',
    'console.info(exception);',
    'console.error(fault.stack);',
    'console.error(`Failed ${fault?.["stack"]}`);',
    'console.error(`Failed ${error}`);',
    'console.error("Failed " + ("because " + reason));',
    'console.error(JSON.stringify(exception));',
    'console.error([cause]);',
    'console.error(...error);',
    'console.error({ cause });',
    'console.error(fault ? error : "Failed");',
    'console.error(err ?? "Failed");',
    'Promise.reject(error).catch(console.error);',
  ];
  const allowed = [
    'console.error(error.message);',
    'console.error(`Failed ${err?.message}`);',
    'console.error("Failed " + reason.message);',
    'console.error(error.code ? error.message : "Failed");',
    'console.error({ reason: "Failed" });',
    'console.error(error ? "Failed" : "Unknown failure");',
    'console.error("Failed");',
    'report(error.stack);',
  ];
  const source = [...blocked, ...allowed].join('\n');
  const [result] = await eslint.lintText(source, { filePath: 'src/core/log-safety.js' });
  const reports = result.messages.filter(({ ruleId }) => ruleId === 'no-restricted-syntax');
  assert.deepEqual(
    reports.map(({ line, severity }) => [line, severity]),
    blocked.map((_, index) => [index + 1, 2]),
    'report each unsafe example as an error and accept all safe examples',
  );
});

it('enforces log safety in application and script code, with tests excluded', async () => {
  const eslint = new ESLint({ cwd: root });
  const scopes = {
    'apps/example/log.cjs': 1,
    'scripts/log.mjs': 1,
    'scripts/log.test.mjs': 0,
    'test/unit/core/log.test.mjs': 0,
  };
  for (const [filePath, count] of Object.entries(scopes)) {
    const [result] = await eslint.lintText('console.error(error);', { filePath });
    const reports = result.messages.filter(({ ruleId }) => ruleId === 'no-restricted-syntax');
    assert.equal(reports.length, count, `apply log safety rule according to the scope of ${filePath}`);
  }
});

function invalidImport(file, code, { layer, specifier }) {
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
    fixture('src/core/loader.js', 'export const load = () => import(`./local.js`);'),
    fixture('scripts/build.mjs', 'import "node:path"; import "eslint";'),
  ],
  invalid: [
    ...['import(path)', 'import(`../${name}.js`)'].map((code) => ({
      ...fixture('src/core/loader.js', 'export const load = () => ' + code),
      errors: [{ messageId: 'computed' }],
    })),
    invalidImport('src/protocol/tools.js', 'import "../core/ports.js";', {
      layer: 'protocol',
      specifier: '../core/ports.js',
    }),
    invalidImport('src/core/ports.js', 'import "../webext/ports.js";', {
      layer: 'core',
      specifier: '../webext/ports.js',
    }),
    invalidImport('src/webext/ports.js', 'export * from "../firefox/ports.js";', {
      layer: 'webext',
      specifier: '../firefox/ports.js',
    }),
    invalidImport('src/chrome/visual/panel.js', 'export * as ports from "../../firefox/ports.js";', {
      layer: 'chrome',
      specifier: '../../firefox/ports.js',
    }),
    invalidImport('src/firefox/panel.js', 'import("../core/../chrome/ports.js");', {
      layer: 'firefox',
      specifier: '../core/../chrome/ports.js',
    }),
    invalidImport('src/core/ports.js', 'import(`../chrome/ports.js`);', {
      layer: 'core',
      specifier: '../chrome/ports.js',
    }),
    invalidImport('src/core/panel/panel.js', 'import("./%2e%2e/%2e%2e/chrome/panel.js");', {
      layer: 'core',
      specifier: './%2e%2e/%2e%2e/chrome/panel.js',
    }),
    invalidImport('src/companion/install.mjs', 'export { ports } from "../core/ports.js";', {
      layer: 'companion',
      specifier: '../core/ports.js',
    }),
    invalidImport('src/core/panel/panel.js', 'import "../../../scripts/build.mjs";', {
      layer: 'core',
      specifier: '../../../scripts/build.mjs',
    }),
    invalidImport('src/chrome/panel.js', 'import "node:path";', { layer: 'chrome', specifier: 'node:path' }),
    invalidImport('src/firefox/panel.js', 'import("pkg/subpath");', { layer: 'firefox', specifier: 'pkg/subpath' }),
    invalidImport('src/companion/install.mjs', 'import "https://example.test/module.js";', {
      layer: 'companion',
      specifier: 'https://example.test/module.js',
    }),
    invalidImport('src/core/ports.js', 'import "./encoded%2Fseparator.js";', {
      layer: 'core',
      specifier: './encoded%2Fseparator.js',
    }),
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
    { code: 'var document = {}; document.title;', languageOptions: { sourceType: 'script' } },
    fixture('src/core/download.js', 'export const copy = () => Array.from([]);'),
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
    'src/core/page/page-request.js',
    'src/core/page/synthetic-input.js',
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
