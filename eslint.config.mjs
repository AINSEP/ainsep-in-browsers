import js from '@eslint/js';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';
import architecture from './scripts/eslint/architecture.mjs';

// Functions that Chrome or Firefox serialise into a page with scripting.executeScript.
// They must stay self-contained, so the size rule does not apply to them.
const injectedPageFunctions = [
  'src/core/page/page.js',
  'src/core/page/frame-geometry.js',
  'src/chrome/visual/visual-pointer.js',
];
const tests = ['**/*.test.{js,mjs}', 'test/unit/**', 'test/contract/**', 'test/fixtures/**', 'test/*.mjs'];

export default [
  { ignores: ['dist/', 'node_modules/', '**/coverage/', 'AI-Dev-Shop/'] },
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
      'max-lines-per-function': ['warn', { max: 50, skipBlankLines: true, skipComments: true, IIFEs: true }],
      // Gated on new code: existing violations are recorded in eslint-suppressions.json.
      'sonarjs/cognitive-complexity': ['error', 15],
      'max-depth': ['error', 4],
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
    files: [
      'src/{chrome,firefox}/{background,panel}.js',
      'src/chrome/offscreen/*.js',
      'src/companion/ainsep.mjs',
      ...injectedPageFunctions,
    ],
    rules: { 'architecture/no-browser-globals': 'off' },
  },
  { files: [...injectedPageFunctions, ...tests], rules: { 'max-lines-per-function': 'off' } },
];
