import js from '@eslint/js';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';
import architecture from './scripts/eslint/architecture.mjs';

// Files whose exported function Chrome or Firefox serialises into a page with
// scripting.executeScript. That outer wrapper must stay self-contained, so it alone
// may exceed the function-size limit; its inner functions obey every rule.
const injectedPageFunctions = [
  'src/core/page/page.js',
  'src/core/page/file-pieces.js',
  'src/core/page/page-metrics.js',
  'src/core/page/frame-geometry.js',
  'src/core/page/performance.js',
  'src/core/page/site-storage.js',
  'src/core/page/service-worker.js',
  'src/core/page/page-request.js',
  'src/core/page/tab-file.js',
  'src/core/page/evaluate.js',
  'src/core/page/console-hook.js',
  'src/core/page/synthetic-input.js',
  'src/core/page/agent-glow.js',
  'src/core/page/context-pointer.js',
  'src/core/page/visibility.js',
  'src/core/page/user-activation.js',
  'src/chrome/visual/visual-pointer.js',
];
// The outer wrappers exempt from the size limit, by name. Keep in step with AGENTS.md.
const injectedWrappers = [
  'operateOnDocument',
  'pageMetricsEntry',
  'frameGeometry',
  'observeVisualPointer',
  'evaluateRequestedPageScript',
  'hookPageConsole',
  'syntheticInput',
];
const functionSize = { max: 50, skipBlankLines: true, skipComments: true, IIFEs: true };
const tests = ['**/*.test.{js,mjs}', 'test/unit/**', 'test/contract/**', 'test/fixtures/**', 'test/*.mjs'];
const consoleArgument = 'CallExpression[callee.type="MemberExpression"][callee.object.name="console"] > .arguments';
const errorIdentifier = 'Identifier[name=/^(err|error|e|reason|cause|exception)$/]';
const stackAccess =
  'MemberExpression:matches([computed=false][property.name=/^(stack|cause)$/], [computed=true][property.value=/^(stack|cause)$/])';
const embeddedErrors = [
  `:matches(TemplateLiteral, BinaryExpression[operator="+"]) > ${errorIdentifier}`,
  `:matches(CallExpression, NewExpression) > ${errorIdentifier}.arguments`,
  `:matches(SpreadElement, ArrayExpression, LogicalExpression) > ${errorIdentifier}`,
  `ConditionalExpression > ${errorIdentifier}:matches(.consequent, .alternate)`,
  `Property > ${errorIdentifier}.value`,
].join(', ');
const rawConsoleArguments = [
  `${consoleArgument}:matches(${errorIdentifier}, ${stackAccess})`,
  `${consoleArgument} :matches(${stackAccess}, ${embeddedErrors})`,
].join(', ');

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
    ignores: ['src/companion/ainsep.mjs'],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: 'Read environment variables in the companion CLI.' },
      ],
    },
  },
  {
    files: ['{src,apps,scripts}/**/*.{js,mjs,cjs}'],
    ignores: tests,
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: rawConsoleArguments,
          message:
            'Log a plain error message or a fixed sentence. Raw errors and stack traces can contain private details.',
        },
        {
          selector: 'CallExpression[callee.property.name="catch"] > MemberExpression.arguments[object.name="console"]',
          message: 'Handle the rejection and log a plain error message or a fixed sentence.',
        },
      ],
    },
  },
  {
    files: [
      'src/{chrome,firefox}/{background,panel}.js',
      'src/chrome/offscreen/downloads.js',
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
