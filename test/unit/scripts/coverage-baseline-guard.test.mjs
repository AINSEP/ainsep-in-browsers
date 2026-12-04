import assert from 'node:assert/strict';
import test from 'node:test';
import { baselineGuardFailures, main } from '../../../scripts/coverage/baseline-guard.mjs';

const metrics = { lines: 90, branches: 80, functions: 95, statements: 85 };

test('the baseline guard reports added entries, lowered floors and new ignore directives together', () => {
  const base = { 'node-runtime': metrics, 'per-file': { 'src/legacy.js': metrics }, 'ignore-directives': 2 };
  const current = {
    'node-runtime': { ...metrics, lines: 89 },
    'per-file': { 'src/legacy.js': { ...metrics, branches: 79 }, 'src/new.js': metrics },
    'ignore-directives': 3,
  };

  assert.deepEqual(
    baselineGuardFailures(base, current),
    [
      'src/legacy.js: branches floor fell from 80% to 79%.',
      'src/new.js: added a per-file baseline entry.',
      'node-runtime: lines floor fell from 90% to 89%.',
      'ignore-directives: count increased from 2 to 3.',
    ],
    'each regression names the affected file, report or count and describes the change',
  );
});

test('the baseline guard allows higher floors, removed per-file entries and fewer ignore directives', () => {
  const base = {
    'release-build': metrics,
    'per-file': { 'src/legacy.js': metrics, 'src/complete.js': metrics },
    'ignore-directives': 2,
  };
  const current = {
    'release-build': { ...metrics, lines: 91 },
    'per-file': { 'src/legacy.js': { ...metrics, branches: 81 } },
    'ignore-directives': 1,
  };

  assert.deepEqual(baselineGuardFailures(base, current), [], 'removed per-file entries and stronger floors pass');
  assert.deepEqual(baselineGuardFailures(base, base), [], 'unchanged baseline values pass');
});

test('the baseline guard rejects removal of individual floors', () => {
  const base = {
    'release-build': metrics,
    'per-file': { 'src/legacy.js': metrics },
  };
  const current = {
    'per-file': { 'src/legacy.js': { lines: 90, functions: 95, statements: 85 } },
  };

  assert.deepEqual(
    baselineGuardFailures(base, current),
    [
      'src/legacy.js: branches floor of 80% was removed.',
      'release-build: lines floor of 90% was removed.',
      'release-build: branches floor of 80% was removed.',
      'release-build: functions floor of 95% was removed.',
      'release-build: statements floor of 85% was removed.',
    ],
    'missing metrics and aggregate reports are detected as removed floors',
  );
});

test('the baseline guard lets the first per-file map seed entries but still counts ignore directives', () => {
  const base = { 'release-build': metrics };
  const current = { ...base, 'per-file': { 'src/new.js': metrics }, 'ignore-directives': 1 };

  assert.deepEqual(
    baselineGuardFailures(base, current),
    ['ignore-directives: count increased from 0 to 1.'],
    'a base branch without a per-file map allows the initial seed, and absent directives count as zero',
  );
  assert.deepEqual(baselineGuardFailures(base, base), [], 'absent tracking fields on both sides pass');
});

test('the baseline guard rejects added entries once the base branch has a per-file map', () => {
  const base = { 'release-build': metrics, 'per-file': {} };
  const current = { ...base, 'per-file': { 'src/new.js': metrics } };

  assert.deepEqual(
    baselineGuardFailures(base, current),
    ['src/new.js: added a per-file baseline entry.'],
    'an empty per-file map on the base branch allows no new entries',
  );
});

test('the guard CLI reads the base via git and reports only regressions', () => {
  const refs = [];
  const errors = [];
  const process = {};
  let current = {};
  const io = {
    process,
    execFileSync(command, args, options) {
      assert.equal(command, 'git', 'the base is read using git');
      assert.deepEqual(args.slice(0, 2), ['show', '--end-of-options'], 'ref names cannot act as options');
      assert.equal(options.cwd.href, new URL('../../../', import.meta.url).href, 'git runs in the checkout');
      assert.equal(options.encoding, 'utf8', 'git returns a JSON string');
      refs.push(args[2]);
      return JSON.stringify({ 'per-file': {} });
    },
    readFileSync(file, encoding) {
      assert.equal(
        file.href,
        new URL('../../../scripts/coverage/baseline.json', import.meta.url).href,
        'current baseline',
      );
      assert.equal(encoding, 'utf8', 'the current baseline is read as text');
      return JSON.stringify(current);
    },
    error: (message) => errors.push(message),
  };
  main([], io);
  assert.deepEqual(errors, [], 'a passing comparison is silent');
  assert.equal(process.exitCode, undefined, 'a passing comparison leaves the exit code alone');
  current = { 'per-file': { 'new.mjs': metrics } };
  main(['origin/topic'], io);
  assert.deepEqual(
    refs,
    ['origin/main:scripts/coverage/baseline.json', 'origin/topic:scripts/coverage/baseline.json'],
    'default and explicit base refs',
  );
  assert.equal(process.exitCode, 1, 'regressions fail the CLI');
  assert.deepEqual(
    errors,
    ['Coverage baseline regressed relative to origin/topic.\nnew.mjs: added a per-file baseline entry.'],
    'the diagnostic reports the selected ref and the failing floor',
  );
});
