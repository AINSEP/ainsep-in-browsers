import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { measuredPercentages, raisedBaseline, ratchetFailures } from '../../../scripts/coverage/ratchet.mjs';

const summary = (counts) => ({ getCoverageSummary: () => counts });
const counts = (covered, total) => ({ covered, total });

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
