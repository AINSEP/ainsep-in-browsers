import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import coverage from 'istanbul-lib-coverage';
import {
  combinedPerFilePercentages,
  measuredPercentages,
  parseBaseline,
  partitionTestCoverage,
  perFileCoverageLine,
  perFileFailures,
  perFilePercentages,
  raisedBaseline,
  ratchetFailures,
} from '../../../scripts/coverage/ratchet.mjs';

const summary = (counts) => ({ getCoverageSummary: () => counts });
const counts = (covered, total) => ({ covered, total });
const fullCoverage = { lines: 100, branches: 100, functions: 100, statements: 100 };
const fullBaseline = { 'node-runtime': fullCoverage, 'release-build': fullCoverage, 'ignore-directives': 0 };

function statementCoverage(path, hits) {
  const location = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };
  return {
    path,
    statementMap: { 0: location },
    fnMap: {},
    branchMap: {},
    s: { 0: hits },
    f: {},
    b: {},
  };
}

test('test coverage fills unloaded runtime files and separates release sources', () => {
  const loaded = 'src/loaded.js';
  const missing = 'src/missing.js';
  const release = 'scripts/release.mjs';
  const raw = coverage.createCoverageMap({
    [loaded]: statementCoverage(loaded, 2),
    [release]: statementCoverage(release, 1),
  });
  const inventory = coverage.createCoverageMap({ [missing]: statementCoverage(missing, 0) });

  const { tests, releaseTests } = partitionTestCoverage(raw, [loaded, missing], {
    buildFiles: new Set([release]),
    fileCoverageFor: (file) => {
      assert.equal(file, missing, 'only the unloaded runtime file needs inventory coverage');
      return inventory.fileCoverageFor(file);
    },
  });

  assert.deepEqual(tests.files(), [loaded, missing], 'runtime coverage includes loaded and unloaded runtime files');
  assert.deepEqual(tests.fileCoverageFor(loaded).s, { 0: 2 }, 'loaded runtime coverage keeps its hits');
  assert.deepEqual(tests.fileCoverageFor(missing).s, { 0: 0 }, 'unloaded runtime coverage starts at zero hits');
  assert.deepEqual(releaseTests.files(), [release], 'release test coverage contains only build files');
  assert.deepEqual(releaseTests.fileCoverageFor(release).s, { 0: 1 }, 'release test coverage keeps its hits');
  assert.deepEqual(raw.files(), [loaded, release], 'partitioning leaves the input map intact');
});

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
    'rounding down preserves actual coverage drops and gives empty or fully covered metrics 100%',
  );
});

test('aggregate and per-file percentages preserve exact hundredths', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const file = join(root, 'src', 'sample.js');
  const totals = { lines: counts(57, 100), branches: counts(2, 3), functions: counts(0, 0), statements: counts(7, 7) };
  const expected = { lines: 57, branches: 66.66, functions: 100, statements: 100 };
  const map = { files: () => [file], fileCoverageFor: () => ({ toSummary: () => totals }) };

  assert.deepEqual(measuredPercentages(summary(totals)), expected, 'the aggregate report preserves exactly 57%');
  assert.deepEqual(
    perFilePercentages(map, root),
    { 'src/sample.js': expected },
    'the file report preserves exactly 57%',
  );
});

test('the coverage baseline forbids any per-file key', () => {
  assert.deepEqual(parseBaseline(JSON.stringify(fullBaseline)), fullBaseline, '100% aggregate floors are valid');

  const maps = [{}, null, { 'src/legacy.js': { ...fullCoverage, branches: 97.5 } }];
  for (const map of maps) {
    assert.throws(
      () => parseBaseline(JSON.stringify({ ...fullBaseline, 'per-file': map })),
      { message: 'per-file floors are no longer allowed; every file must reach 100%' },
      `the per-file key is rejected with value ${JSON.stringify(map)}`,
    );
  }
});

test('both required aggregate reports must record every floor at 100%', () => {
  for (const report of ['node-runtime', 'release-build']) {
    for (const metric of Object.keys(fullCoverage)) {
      const baseline = { ...fullBaseline, [report]: { ...fullCoverage, [metric]: 99.99 } };
      assert.throws(
        () => parseBaseline(JSON.stringify(baseline)),
        { message: `${report}: ${metric} baseline floor must be 100%.` },
        `a sub-100% ${metric} floor for ${report} is rejected`,
      );
    }
  }
});

test('required aggregate floors must be present and numeric', () => {
  const invalid = [
    null,
    {},
    { ...fullBaseline, 'node-runtime': { branches: 100, functions: 100, statements: 100 } },
    { ...fullBaseline, 'node-runtime': { ...fullCoverage, lines: '100' } },
  ];
  for (const baseline of invalid) {
    assert.throws(
      () => parseBaseline(JSON.stringify(baseline)),
      { message: 'node-runtime: lines baseline floor must be 100%.' },
      `the baseline must specify a numeric floor for each metric: ${JSON.stringify(baseline)}`,
    );
  }
});

test('the ratchet reports each metric below its baseline and each report without one', () => {
  const baseline = { node: { lines: 74.39, branches: 66.92, functions: 73.51, statements: 71.18 } };
  assert.deepEqual(
    ratchetFailures({ node: { lines: 74.39, branches: 67, functions: 73.51, statements: 71.18 } }, baseline),
    [],
    'coverage at or above each aggregate floor passes',
  );
  assert.deepEqual(
    ratchetFailures({ node: { lines: 74.38, branches: 66.92, functions: 73.5, statements: 71.18 } }, baseline),
    ['node: lines fell to 74.38% from the 74.39% baseline.', 'node: functions fell to 73.5% from the 73.51% baseline.'],
    'each regressed aggregate metric reports its actual value and floor',
  );
  assert.match(
    ratchetFailures({ chrome: baseline.node }, baseline)[0],
    /^chrome: no baseline recorded/,
    'a report needs an aggregate baseline',
  );
});

test('updating the baseline only raises it and adds new reports', () => {
  const baseline = { node: { lines: 70, branches: 60, functions: 80, statements: 50 } };
  const measured = {
    node: { lines: 71, branches: 59, functions: 80, statements: 50 },
    chrome: { lines: 1, branches: 2, functions: 3, statements: 4 },
  };
  assert.deepEqual(
    raisedBaseline(measured, baseline),
    {
      node: { lines: 71, branches: 60, functions: 80, statements: 50 },
      chrome: { lines: 1, branches: 2, functions: 3, statements: 4 },
    },
    'aggregate updates raise floors where possible and record new reports',
  );
  assert.equal(baseline.node.lines, 70, 'aggregate updates leave the original baseline intact');
});

test('updating the aggregate baseline fills missing metrics in a recorded report', () => {
  const baseline = { node: { lines: 93 } };
  const measured = { node: { lines: 90, branches: 88, functions: 91, statements: 86 } };
  assert.deepEqual(
    raisedBaseline(measured, baseline),
    { node: { lines: 93, branches: 88, functions: 91, statements: 86 } },
    'existing floors remain while missing metrics use their measured values',
  );
});

test('the recorded baseline covers the Node runtime and release builder reports', async () => {
  const baseline = parseBaseline(
    await readFile(new URL('../../../scripts/coverage/baseline.json', import.meta.url), 'utf8'),
  );
  for (const report of ['node-runtime', 'release-build']) {
    assert.deepEqual(baseline[report], fullCoverage, `${report} records exactly the four required floors at 100%`);
  }
  assert.equal(baseline['ignore-directives'], 0, 'the tracked ignore count is zero');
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

test('combined per-file percentages keep both reports and use release results for shared paths', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const runtime = join(root, 'src', 'runtime.js');
  const release = join(root, 'scripts', 'release.mjs');
  const shared = join(root, 'scripts', 'shared.mjs');
  const tests = coverage.createCoverageMap({
    [runtime]: statementCoverage(runtime, 1),
    [shared]: statementCoverage(shared, 1),
  });
  const build = coverage.createCoverageMap({
    [release]: statementCoverage(release, 1),
    [shared]: statementCoverage(shared, 0),
  });

  assert.deepEqual(
    combinedPerFilePercentages(tests, build, root),
    {
      'src/runtime.js': fullCoverage,
      'scripts/release.mjs': fullCoverage,
      'scripts/shared.mjs': { ...fullCoverage, lines: 0, statements: 0 },
    },
    'release percentages take precedence for a file present in both reports',
  );
});

test('every file must reach 100% on every metric', () => {
  const measured = {
    'src/complete.js': fullCoverage,
    'src/legacy.js': { ...fullCoverage, branches: 97.5, functions: 84 },
    'src/new.js': { ...fullCoverage, statements: 99.99 },
    'scripts/release.mjs': { ...fullCoverage, lines: 98 },
  };

  assert.deepEqual(
    perFileFailures(measured),
    [
      'src/legacy.js: branches coverage is 97.5%; every file must reach 100%.',
      'src/legacy.js: functions coverage is 84%; every file must reach 100%.',
      'src/new.js: statements coverage is 99.99%; every file must reach 100%.',
      'scripts/release.mjs: lines coverage is 98%; every file must reach 100%.',
    ],
    'the failures identify each incomplete file, metric, and percentage',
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

test('per-file checks pass for files with full coverage and reports with no files', () => {
  assert.deepEqual(
    perFileFailures({ 'src/complete.js': fullCoverage }),
    [],
    'a fully covered file has no per-file failures',
  );
  assert.deepEqual(perFileFailures({}), [], 'an empty report has no per-file failures');
});

test('per-file floors are forbidden regardless of their shape or coverage', () => {
  const floor = { lines: 90, branches: 80, functions: 70, statements: 95 };
  const invalidEntries = {
    null: null,
    scalar: 80,
    array: [90, 80, 70, 95],
    missing: { lines: 90, branches: 80, functions: 70 },
    extra: { ...floor, other: 20 },
    misspelled: { lines: 90, branches: 80, functions: 70, statement: 95 },
    string: { ...floor, lines: '90' },
    negative: { ...floor, branches: -1 },
    full: fullCoverage,
    aboveFull: { ...floor, statements: 101 },
    nonFinite: { ...floor, statements: NaN },
  };
  for (const [kind, entry] of Object.entries(invalidEntries)) {
    const baseline = { ...fullBaseline, 'per-file': { [`src/${kind}.js`]: entry } };
    assert.throws(
      () => parseBaseline(JSON.stringify(baseline)),
      { message: 'per-file floors are no longer allowed; every file must reach 100%' },
      `rejects the map with a ${kind} entry`,
    );
  }
});

test('updating the aggregate baseline preserves the 100% floors and ignore count', () => {
  const baseline = { ...fullBaseline, 'ignore-directives': 2 };
  const measured = {
    'node-runtime': { ...fullCoverage, branches: 99.99 },
    'release-build': { ...fullCoverage, functions: 95 },
  };
  const next = raisedBaseline(measured, baseline);
  assert.deepEqual(
    next,
    baseline,
    'updating with regressed measurements keeps all floors, leaves the ignore count intact, and creates no file floors',
  );
  assert.notEqual(next, baseline, 'aggregate updates leave the input baseline intact');
});

test('filtering a coverage partition after it is returned leaves the input and its peer intact', () => {
  const release = 'scripts/release.mjs';
  const runtime = 'src/loaded.js';
  const raw = coverage.createCoverageMap({
    [release]: statementCoverage(release, 1),
    [runtime]: statementCoverage(runtime, 2),
  });
  const { tests, releaseTests } = partitionTestCoverage(raw, [runtime], {
    buildFiles: new Set([release]),
    fileCoverageFor: () => assert.fail('The runtime file already has coverage.'),
  });
  releaseTests.filter(() => false);
  assert.deepEqual(releaseTests.files(), []);
  assert.deepEqual(tests.files(), [runtime]);
  assert.deepEqual(raw.files(), [release, runtime]);
});
