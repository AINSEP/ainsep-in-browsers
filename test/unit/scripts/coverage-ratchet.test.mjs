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
  raisedPerFile,
  ratchetFailures,
} from '../../../scripts/coverage/ratchet.mjs';

const summary = (counts) => ({ getCoverageSummary: () => counts });
const counts = (covered, total) => ({ covered, total });
const fullCoverage = { lines: 100, branches: 100, functions: 100, statements: 100 };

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

test('the coverage baseline must include a per-file map', () => {
  const baseline = { 'per-file': {} };
  assert.deepEqual(parseBaseline(JSON.stringify(baseline)), baseline, 'an empty per-file map is valid');

  for (const source of ['{}', 'null']) {
    assert.throws(
      () => parseBaseline(source),
      { message: 'Coverage baseline in scripts/coverage/baseline.json must include a "per-file" key.' },
      `a baseline containing ${source} reports the missing key`,
    );
  }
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

test('per-file checks require full coverage unless a file has a recorded floor', () => {
  const floor = { lines: 90, branches: 99.99, functions: 85, statements: 0 };
  const releaseFloor = { ...floor, lines: 99, branches: 97 };
  const measured = {
    'src/complete.js': fullCoverage,
    'src/legacy.js': { ...floor, branches: 99.98, functions: 84 },
    'src/new.js': { ...fullCoverage, statements: 99.99 },
    'scripts/release.mjs': { ...releaseFloor, lines: 100, branches: 98 },
  };
  const floors = { 'src/legacy.js': floor, 'scripts/release.mjs': releaseFloor };

  assert.deepEqual(
    perFileFailures(measured, floors),
    [
      'src/legacy.js: branches coverage is 99.98%, below the 99.99% per-file floor.',
      'src/legacy.js: functions coverage is 84%, below the 85% per-file floor.',
      'src/new.js: statements coverage is 99.99%, below the 100% per-file floor.',
      'scripts/release.mjs: lines rose to 100% from the 99% floor. Run npm run test:coverage:baseline or set the floor to 100.',
      'scripts/release.mjs: branches rose to 98% from the 97% floor. Run npm run test:coverage:baseline or set the floor to 98.',
    ],
    'both inventories report each metric below or above its floor',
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
  const floor = { lines: 90, branches: 80, functions: 70, statements: 95 };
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

test('per-file floors must record exactly four numeric metrics from zero to 100 with one below 100', () => {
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
  const detail =
    'invalid per-file baseline entry. Expected exactly lines, branches, functions, and statements, each a number from 0 to 100, with at least one below 100.';

  for (const [kind, entry] of Object.entries(invalidEntries)) {
    const file = `src/${kind}.js`;
    assert.deepEqual(perFileFailures({ [file]: floor }, { [file]: entry }), [`${file}: ${detail}`], `rejects ${kind}`);
  }
  const partial = { ...floor, functions: 100 };
  assert.deepEqual(
    perFileFailures({ 'src/partial.js': partial }, { 'src/partial.js': partial }),
    [],
    'a floor may record 100% for some metrics while another metric is still below 100%',
  );
  assert.deepEqual(
    perFileFailures({}, { 'src/stale.js': null }),
    [`src/stale.js: ${detail}`],
    'an invalid entry still names its file when the file has no measurements',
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
