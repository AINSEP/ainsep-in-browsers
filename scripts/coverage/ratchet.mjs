import { relative, sep } from 'node:path';
import coverage from 'istanbul-lib-coverage';

const metrics = ['lines', 'branches', 'functions', 'statements'];

export function partitionTestCoverage(rawTests, runtime, { buildFiles, fileCoverageFor }) {
  const raw = rawTests.toJSON();
  const releaseTests = coverage.createCoverageMap(raw);
  const tests = coverage.createCoverageMap(raw);
  releaseTests.filter((file) => buildFiles.has(file));
  tests.filter((file) => !buildFiles.has(file));
  for (const file of runtime) {
    if (!tests.data[file]) tests.addFileCoverage(fileCoverageFor(file));
  }
  return { tests, releaseTests };
}

// Percentages are floored to two decimals, so the ratchet never rounds a drop up to the baseline.
function percentages(summary) {
  return Object.fromEntries(
    metrics.map((metric) => {
      const { total, covered } = summary[metric];
      return [metric, total ? Math.floor((covered * 10_000) / total) / 100 : 100];
    }),
  );
}

export function measuredPercentages(map) {
  return percentages(map.getCoverageSummary());
}

export function parseBaseline(source) {
  const baseline = JSON.parse(source) ?? {};
  if (Object.hasOwn(baseline, 'per-file')) {
    throw new Error('per-file floors are no longer allowed; every file must reach 100%');
  }
  for (const name of ['node-runtime', 'release-build']) {
    const floors = baseline[name] ?? {};
    for (const metric of metrics) {
      if (floors[metric] !== 100) throw new Error(`${name}: ${metric} baseline floor must be 100%.`);
    }
  }
  return baseline;
}

export function ratchetFailures(measured, baseline) {
  return Object.entries(measured).flatMap(([name, values]) => {
    if (!baseline[name]) return [`${name}: no baseline recorded. Run npm run test:coverage:baseline.`];
    return metrics
      .filter((metric) => values[metric] < baseline[name][metric])
      .map((metric) => `${name}: ${metric} fell to ${values[metric]}% from the ${baseline[name][metric]}% baseline.`);
  });
}

export function raisedBaseline(measured, baseline) {
  const next = structuredClone(baseline);
  for (const [name, values] of Object.entries(measured)) {
    next[name] = Object.fromEntries(
      metrics.map((metric) => [metric, Math.max(values[metric], baseline[name]?.[metric] ?? 0)]),
    );
  }
  return next;
}

export function perFilePercentages(map, root) {
  return Object.fromEntries(
    map
      .files()
      .toSorted()
      .map((file) => [relative(root, file).split(sep).join('/'), percentages(map.fileCoverageFor(file).toSummary())]),
  );
}

export function combinedPerFilePercentages(tests, build, root) {
  return { ...perFilePercentages(tests, root), ...perFilePercentages(build, root) };
}

function isFullyCovered(values) {
  return metrics.every((metric) => values[metric] === 100);
}

export function perFileCoverageLine(measured) {
  const incomplete = Object.fromEntries(Object.entries(measured).filter(([, values]) => !isFullyCovered(values)));
  return `PER-FILE-COVERAGE-JSON ${JSON.stringify(incomplete)}`;
}

export function perFileFailures(measured) {
  return Object.entries(measured).flatMap(([file, values]) =>
    metrics
      .filter((metric) => values[metric] !== 100)
      .map((metric) => `${file}: ${metric} coverage is ${values[metric]}%; every file must reach 100%.`),
  );
}
