import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../../../scripts/capture-baseline.mjs';
import { platformTools } from '../../../src/protocol/capabilities.js';
import { ainsepVersion } from '../../../src/protocol/tools.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixtureDir = join(root, 'test/fixtures/phase-1-baseline');
const prefix = `ainsep-in-browsers-${ainsepVersion}`;
const tap = [
  '1..2',
  '# tests 4',
  '# suites 1',
  '# pass 3',
  '# fail 0',
  '# cancelled 0',
  '# skipped 1',
  '# todo 0',
].join('\n');
const location = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };
const measuredFile = join(root, 'src/example.js');
const coverageData = {
  [measuredFile]: {
    path: measuredFile,
    statementMap: { 0: location, 1: location },
    fnMap: {},
    branchMap: {},
    s: { 0: 1, 1: 0 },
    f: {},
    b: {},
  },
};

function warning(line, column, message = "Function 'run' has too many lines (51). Maximum allowed is 50.") {
  return { ruleId: 'max-lines-per-function', line, column, message };
}

function fixture(outputs) {
  const logs = [];
  const commands = [];
  const writes = new Map();
  const stderr = [];
  const io = {
    log: (line) => logs.push(line),
    process: {
      execPath: 'node-fixture',
      env: { NODE_OPTIONS: '--enable-source-maps' },
      stderr: { write: (s) => stderr.push(s) },
    },
    spawnSync(command, args, options) {
      commands.push([command, args, options.env]);
      assert.equal(options.cwd, root, 'each command runs from the checkout root');
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'inherit'], 'each command captures stdout');
      assert.equal(options.encoding, 'utf8', 'each command supplies text output');
      assert.equal(options.maxBuffer, 8 * 1024 * 1024, 'capture keeps its stdout buffer limit');
      return outputs.shift();
    },
    mkdir: async (directory, options) => {
      assert.deepEqual(
        [directory, options],
        [fixtureDir, { recursive: true }],
        'capture prepares its fixture directory',
      );
    },
    readFile: async (file, encoding) => {
      const reports = ['node-runtime', 'release-build'].map((report) =>
        join(root, 'dist/coverage', report, 'coverage-final.json'),
      );
      assert.ok(reports.includes(file), 'capture reads one of the two coverage reports');
      assert.equal(encoding, 'utf8', 'coverage reports are read as JSON text');
      return JSON.stringify(coverageData);
    },
    prettier: {
      resolveConfig: async () => ({ singleQuote: true }),
      format: async (source, { filepath, singleQuote }) => {
        assert.equal(filepath, join(fixtureDir, basename(filepath)), 'formatting uses the fixture path');
        assert.equal(singleQuote, true, 'formatting uses the resolved repository options');
        return source + '\n';
      },
    },
    writeFile: async (file, source) => writes.set(basename(file), source),
  };
  return { io, logs, commands, writes, stderr };
}

test('baseline capture prepares all six formatted fixtures from command output and coverage maps', async () => {
  const lint = [
    { filePath: join(root, 'src/b.js'), warningCount: 2, messages: [warning(1, 2), { ruleId: 'max-lines' }] },
    { filePath: join(root, 'src/a.js'), warningCount: 3, messages: [warning(7, 3), warning(4, 7), warning(4, 1)] },
  ];
  const outputs = ['', tap, JSON.stringify(lint), '{"name":"Chrome"}', '{"name":"Firefox"}'];
  outputs.push(...Array(4).fill('dir/\ndir/b.js\n\ndir/a.js\n'));
  const { io, logs, commands, writes } = fixture(outputs.map((stdout) => ({ stdout, status: 0 })));
  await main([], io);

  assert.deepEqual(
    logs,
    [
      'Building the four release archives',
      'Running the test suite with coverage',
      'Collecting ESLint warnings',
      'Wrote test/fixtures/phase-1-baseline',
    ],
    'capture prints progress in the same order',
  );
  const archive = (suffix) => join('dist/release', `${prefix}-${suffix}`);
  const suffixes = ['agent-plugin.zip', 'chrome.zip', 'firefox.xpi', 'portable.zip'];
  assert.deepEqual(
    commands,
    [
      ['node-fixture', ['scripts/release.mjs'], io.process.env],
      ['npm', ['run', 'test:coverage:check'], { NODE_OPTIONS: '--enable-source-maps --test-reporter=tap' }],
      ['npm', ['run', 'lint', '--silent', '--', '--format', 'json'], io.process.env],
      ['unzip', ['-p', archive('chrome.zip'), 'manifest.json'], io.process.env],
      ['unzip', ['-p', archive('firefox.xpi'), 'manifest.json'], io.process.env],
      ...suffixes.map((suffix) => ['unzip', ['-Z1', archive(suffix)], io.process.env]),
    ],
    'the capture reads the release data with the same commands and options',
  );
  assert.deepEqual(
    [...writes.keys()].sort(),
    [
      'README.md',
      'archive-files.json',
      'checks.json',
      'chrome-manifest.json',
      'firefox-manifest.json',
      'tool-catalogues.json',
    ],
    'all requested fixtures were written',
  );
  assert.match(writes.get('README.md'), /^# Phase 1 baseline/, 'the captured fixtures include the existing README');
  assert.deepEqual(JSON.parse(writes.get('chrome-manifest.json')), { name: 'Chrome' }, 'the Chrome manifest is saved');
  assert.deepEqual(
    JSON.parse(writes.get('firefox-manifest.json')),
    { name: 'Firefox' },
    'the Firefox manifest is saved',
  );
  assert.deepEqual(
    JSON.parse(writes.get('archive-files.json')),
    Object.fromEntries(suffixes.map((suffix) => [`${prefix}-${suffix}`, ['dir/a.js', 'dir/b.js']])),
    'archive contents omit directory entries and sort the remaining paths',
  );
  assert.deepEqual(
    JSON.parse(writes.get('tool-catalogues.json')),
    { chrome: platformTools('chrome'), firefox: platformTools('firefox') },
    'the tool catalogues match the platform lists',
  );
  assertChecks(writes.get('checks.json'));
});

function assertChecks(source) {
  const checks = JSON.parse(source);
  assert.deepEqual(
    checks.tests,
    { total: 4, topLevel: 2, nested: 2, suites: 1, pass: 3, fail: 0, cancelled: 0, skipped: 1, todo: 0 },
    'the TAP plan and summary give top-level, nested and total counts',
  );
  const empty = { covered: 0, total: 0, percent: 100 };
  const report = {
    lines: { covered: 1, total: 1, percent: 100 },
    branches: empty,
    functions: empty,
    statements: { covered: 1, total: 2, percent: 50 },
    modules: ['src/example.js'],
  };
  assert.deepEqual(
    checks.coverage,
    { 'node-runtime': report, 'release-build': report },
    'both reports keep every metric',
  );
  assert.deepEqual(
    checks.lint,
    {
      warnings: 5,
      maxLinesPerFunction: [
        { file: 'src/a.js', line: 4, column: 1, function: "Function 'run'", lines: 51 },
        { file: 'src/a.js', line: 4, column: 7, function: "Function 'run'", lines: 51 },
        { file: 'src/a.js', line: 7, column: 3, function: "Function 'run'", lines: 51 },
        { file: 'src/b.js', line: 1, column: 2, function: "Function 'run'", lines: 51 },
      ],
    },
    'size warnings are ordered by file, line and column',
  );
}

test('baseline capture keeps spawn errors, exit diagnostics and child stdout', async () => {
  const error = new Error('cannot spawn');
  const spawnFailure = fixture([{ error }]);
  await assert.rejects(main([], spawnFailure.io), (cause) => cause === error, 'spawn errors are passed through');
  for (const [status, signal] of [
    [2, undefined],
    [null, 'SIGTERM'],
  ]) {
    const { io, stderr, writes } = fixture([{ status, signal, stdout: 'partial release output\n' }]);
    await assert.rejects(
      main([], io),
      { message: `node-fixture scripts/release.mjs failed (${status ?? signal}).` },
      'failed commands identify the exit status or termination signal',
    );
    assert.deepEqual(stderr, ['partial release output\n'], 'captured child stdout goes to stderr on failure');
    assert.equal(writes.size, 0, 'failed capture produces no fixtures');
  }
});

test('baseline capture rejects incomplete TAP and malformed lint warnings', async () => {
  for (const stdout of [tap.slice(tap.indexOf('\n') + 1), '1..0\n# tests 0']) {
    const { io } = fixture([{ status: 0 }, { status: 0, stdout }]);
    await assert.rejects(
      main([], io),
      /Expected a Node test TAP plan and summary/,
      'a plan and all counters are required',
    );
  }
  const lint = [{ filePath: measuredFile, warningCount: 1, messages: [warning(1, 1, 'changed warning wording')] }];
  const { io } = fixture([{ status: 0 }, { status: 0, stdout: tap }, { status: 0, stdout: JSON.stringify(lint) }]);
  await assert.rejects(
    main([], io),
    /Unexpected max-lines-per-function warning: changed warning wording/,
    'capture rejects an unrecognizable size warning',
  );
});
