import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import coverage from 'istanbul-lib-coverage';
import {
  measuredPercentages,
  perFileCoverageLine,
  perFileFailures,
  perFilePercentages,
  raisedBaseline,
  raisedPerFile,
  ratchetFailures,
} from '../../../scripts/coverage/ratchet.mjs';

const summary = (counts) => ({ getCoverageSummary: () => counts });
const counts = (covered, total) => ({ covered, total });
const fullCoverage = { lines: 100, branches: 100, functions: 100, statements: 100 };

test('coverage percentages are floored so a drop never rounds up to the baseline', () => {
  assert.deepEqual(
    measuredPercentages(
      summary({
        lines: counts(2935, 3945),
        branches: counts(2, 3),
        functions: counts(0, 0),
        statements: counts(7, 7),
      }),
    ),
    { lines: 74.39, branches: 66.66, functions: 100, statements: 100 },
  );
});

test('the ratchet reports each metric below its baseline and each report without one', () => {
  const baseline = { node: { lines: 74.39, branches: 66.92, functions: 73.51, statements: 71.18 } };
  assert.deepEqual(
    ratchetFailures({ node: { lines: 74.39, branches: 67, functions: 73.51, statements: 71.18 } }, baseline),
    [],
  );
  assert.deepEqual(
    ratchetFailures({ node: { lines: 74.38, branches: 66.92, functions: 73.5, statements: 71.18 } }, baseline),
    ['node: lines fell to 74.38% from the 74.39% baseline.', 'node: functions fell to 73.5% from the 73.51% baseline.'],
  );
  assert.match(ratchetFailures({ chrome: baseline.node }, baseline)[0], /^chrome: no baseline recorded/);
});

test('updating the baseline only raises it and adds new reports', () => {
  const baseline = { node: { lines: 70, branches: 60, functions: 80, statements: 50 } };
  const measured = {
    node: { lines: 71, branches: 59, functions: 80, statements: 50 },
    chrome: { lines: 1, branches: 2, functions: 3, statements: 4 },
  };
  assert.deepEqual(raisedBaseline(measured, baseline), {
    node: { lines: 71, branches: 60, functions: 80, statements: 50 },
    chrome: { lines: 1, branches: 2, functions: 3, statements: 4 },
  });
  assert.equal(baseline.node.lines, 70);
});

test('the recorded baseline covers the Node runtime and release builder reports', async () => {
  const baseline = JSON.parse(
    await readFile(new URL('../../../scripts/coverage/baseline.json', import.meta.url), 'utf8'),
  );
  for (const report of ['node-runtime', 'release-build']) {
    assert.deepEqual(Object.keys(baseline[report]).sort(), ['branches', 'functions', 'lines', 'statements']);
  }
});

test('per-file percentages use repo-relative paths and preserve all four metrics', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const map = coverage.createCoverageMap();
  const path = join(root, 'src', 'sample.js');
  const location = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };
  map.addFileCoverage({
    path,
    statementMap: { 0: location, 1: location },
    fnMap: { 0: { name: 'uncovered', decl: location, loc: location, line: 1 } },
    branchMap: { 0: { type: 'switch', loc: location, locations: [location, location, location], line: 1 } },
    s: { 0: 1, 1: 0 },
    f: { 0: 0 },
    b: { 0: [1, 1, 0] },
  });
  map.addFileCoverage(join(root, 'scripts', 'empty.mjs'));

  assert.deepEqual(
    perFilePercentages(map, root),
    {
      'src/sample.js': { lines: 100, branches: 66.66, functions: 0, statements: 50 },
      'scripts/empty.mjs': fullCoverage,
    },
    'branch percentages floor, uncovered statements on covered lines still count, and empty totals are 100%',
  );
});

test('per-file checks require full coverage unless a file has a recorded floor', () => {
  const floor = { ...fullCoverage, lines: 90, functions: 85 };
  const measured = {
    'src/complete.js': fullCoverage,
    'src/legacy.js': { ...floor, branches: 99.99, functions: 84 },
    'src/new.js': { ...fullCoverage, statements: 99.99 },
    'scripts/release.mjs': { ...fullCoverage, branches: 98 },
  };
  const floors = { 'src/legacy.js': floor, 'scripts/release.mjs': { ...fullCoverage, branches: 97 } };

  assert.deepEqual(
    perFileFailures(measured, floors),
    [
      'src/legacy.js: branches coverage is 99.99%, below the 100% per-file floor.',
      'src/legacy.js: functions coverage is 84%, below the 85% per-file floor.',
      'src/new.js: statements coverage is 99.99%, below the 100% per-file floor.',
    ],
    'both inventories use the same floors and each failing metric is reported',
  );
  const { 'src/complete.js': complete, ...incomplete } = measured;
  assert.equal(
    perFileCoverageLine(measured),
    `PER-FILE-COVERAGE-JSON ${JSON.stringify(incomplete)}`,
    'the CI line includes every file below 100% in a single JSON object',
  );
  assert.equal(
    perFileCoverageLine({ 'src/complete.js': complete }),
    'PER-FILE-COVERAGE-JSON {}',
    'fully covered inventories emit an empty map',
  );
});

test('per-file checks reject fully covered and stale entries', () => {
  const floor = { ...fullCoverage, branches: 80 };
  const failures = perFileFailures(
    { 'src/complete.js': fullCoverage, 'src/unchanged.js': floor },
    { 'src/complete.js': floor, 'src/missing.js': floor, 'src/unchanged.js': floor },
  );
  assert.deepEqual(
    failures,
    [
      'src/complete.js: reached 100% on all metrics. Remove its entry from the per-file baseline.',
      'src/missing.js: stale per-file baseline entry. The file is no longer measured.',
    ],
    'only still-measured files below full coverage can keep a floor',
  );
});

test('updating per-file floors only raises listed metrics and drops fully covered files', () => {
  const floor = { lines: 90, branches: 80, functions: 70, statements: 95 };
  const floors = { 'src/legacy.js': floor, 'src/complete.js': floor, 'src/missing.js': floor };
  const measured = {
    'src/legacy.js': { lines: 100, branches: 75, functions: 70, statements: 96 },
    'src/complete.js': fullCoverage,
    'src/new.js': floor,
  };
  assert.deepEqual(
    raisedPerFile(measured, floors),
    { 'src/legacy.js': { lines: 100, branches: 80, functions: 70, statements: 96 }, 'src/missing.js': floor },
    'regressions keep their floors, new files gain no entry, and missing files remain for the stale-entry check',
  );
  assert.deepEqual(
    floors,
    { 'src/legacy.js': floor, 'src/complete.js': floor, 'src/missing.js': floor },
    'updates leave the input floors intact',
  );
});
