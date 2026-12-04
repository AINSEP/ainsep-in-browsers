import assert from 'node:assert/strict';
import test from 'node:test';
import { baselineGuardFailures } from '../../../scripts/coverage/baseline-guard.mjs';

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
