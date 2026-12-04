import assert from 'node:assert/strict';
import test from 'node:test';
import { baselineGuardFailures, main } from '../../../scripts/coverage/baseline-guard.mjs';

const metrics = { lines: 90, branches: 80, functions: 95, statements: 85 };

test('the baseline guard reports a forbidden key, lowered aggregate floors and new ignore directives together', () => {
  const base = { 'node-runtime': metrics, 'ignore-directives': 2 };
  const current = {
    'node-runtime': { ...metrics, lines: 89 },
    'per-file': { 'src/new.js': metrics },
    'ignore-directives': 3,
  };

  assert.deepEqual(
    baselineGuardFailures(base, current),
    [
      'per-file floors are no longer allowed; every file must reach 100%',
      'node-runtime: lines floor fell from 90% to 89%.',
      'ignore-directives: count increased from 2 to 3.',
    ],
    'each regression names the forbidden key, aggregate report or ignore count',
  );
});

test('the baseline guard allows higher floors, removal of the legacy per-file map and fewer ignore directives', () => {
  const base = {
    'release-build': metrics,
    'per-file': { 'src/legacy.js': metrics },
    'ignore-directives': 2,
  };
  const current = {
    'release-build': { ...metrics, lines: 91 },
    'ignore-directives': 1,
  };

  assert.deepEqual(baselineGuardFailures(base, current), [], 'removing the legacy key and raising floors pass');
  assert.deepEqual(baselineGuardFailures(current, current), [], 'an unchanged valid baseline passes');
});

test('the baseline guard rejects removal of aggregate metrics and reports', () => {
  const base = {
    'node-runtime': metrics,
    'release-build': metrics,
  };
  const current = {
    'node-runtime': { lines: 90, functions: 95, statements: 85 },
  };

  assert.deepEqual(
    baselineGuardFailures(base, current),
    [
      'node-runtime: branches floor of 80% was removed.',
      'release-build: lines floor of 90% was removed.',
      'release-build: branches floor of 80% was removed.',
      'release-build: functions floor of 95% was removed.',
      'release-build: statements floor of 85% was removed.',
    ],
    'missing metrics and aggregate reports are detected as removed floors',
  );
});

test('the baseline guard treats absent ignore counts as zero', () => {
  const base = { 'release-build': metrics };
  const current = { ...base, 'ignore-directives': 1 };

  assert.deepEqual(
    baselineGuardFailures(base, current),
    ['ignore-directives: count increased from 0 to 1.'],
    'a missing base count leaves no allowance for additional directives',
  );
  assert.deepEqual(baselineGuardFailures(base, base), [], 'absent tracking fields on both sides pass');
});

test('the baseline guard rejects an empty per-file map with or without a legacy map on the base branch', () => {
  const base = { 'release-build': metrics };
  const current = { ...base, 'per-file': {} };
  for (const previous of [base, current]) {
    assert.deepEqual(
      baselineGuardFailures(previous, current),
      ['per-file floors are no longer allowed; every file must reach 100%'],
      'the current baseline must omit the key regardless of the base branch',
    );
  }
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
    [
      'Coverage baseline regressed relative to origin/topic.\nper-file floors are no longer allowed; every file must reach 100%',
    ],
    'the diagnostic reports the selected ref and the forbidden key',
  );
});
