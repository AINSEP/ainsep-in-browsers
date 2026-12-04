import js from '@eslint/js';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';
import architecture from './scripts/eslint/architecture.mjs';

// Files whose exported function Chrome or Firefox serialises into a page with
// scripting.executeScript. That outer wrapper must stay self-contained, so it alone
// may exceed the function-size limit; its inner functions obey every rule.
const injectedPageFunctions = [
  'src/core/page/page.js',
  'src/core/page/frame-geometry.js',
  'src/chrome/visual/visual-pointer.js',
];
// The outer wrappers exempt from the size limit, by name. Keep in step with AGENTS.md.
const injectedWrappers = ['operateOnDocument', 'frameGeometry', 'observeVisualPointer'];
const functionSize = { max: 50, skipBlankLines: true, skipComments: true, IIFEs: true };
const tests = ['**/*.test.{js,mjs}', 'test/unit/**', 'test/contract/**', 'test/fixtures/**', 'test/*.mjs'];

export default [
  { ignores: ['dist/', 'node_modules/', 'coverage/', 'AI-Dev-Shop/', '.semgrep/'] },
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.webextensions, ...globals.node },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { sonarjs },
    rules: {
      // Function shape. Violations still listed in eslint-suppressions.json are being
      // refactored away; the list must end up empty.
      'max-lines-per-function': ['error', functionSize],
      complexity: ['error', 11],
      'sonarjs/cognitive-complexity': ['error', 11],
      'max-depth': ['error', 3],
      'max-params': ['error', 3],
      'max-lines': ['warn', { max: 500, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ['src/**/*.{js,mjs}'],
    plugins: { architecture },
    rules: {
      'architecture/layer-imports': 'error',
      'architecture/no-browser-globals': 'error',
    },
  },
  {
    files: ['{src,apps}/**/*.{js,mjs,cjs}'],
    ignores: [
      'src/companion/ainsep.mjs',
      // Preserve the existing defaults for AINSEP_SOCKET_DIR and XDG_CONFIG_HOME.
      'src/companion/companion.mjs',
      'src/companion/install.mjs',
    ],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: 'Read environment variables in the companion CLI.' },
      ],
    },
  },
  {
    files: [
      'src/{chrome,firefox}/{background,panel}.js',
      'src/chrome/offscreen/*.js',
      'src/companion/ainsep.mjs',
      ...injectedPageFunctions,
    ],
    rules: { 'architecture/no-browser-globals': 'off' },
  },
  {
    files: injectedPageFunctions,
    rules: {
      'max-lines-per-function': 'off',
      'architecture/max-lines-per-function': ['error', { ...functionSize, exempt: injectedWrappers }],
    },
  },
  { files: tests, rules: { 'max-lines-per-function': 'off' } },
];
