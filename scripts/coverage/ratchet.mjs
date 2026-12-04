import { relative, sep } from 'node:path';
import coverage from 'istanbul-lib-coverage';

// Aggregate reports must stay at or above their baselines. Per-file floors must match coverage.
const metrics = ['lines', 'branches', 'functions', 'statements'];
const fullCoverage = Object.fromEntries(metrics.map((metric) => [metric, 100]));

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
  const baseline = JSON.parse(source);
  if (!Object.hasOwn(baseline ?? {}, 'per-file')) {
    throw new Error('Coverage baseline in scripts/coverage/baseline.json must include a "per-file" key.');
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

function isValidFloor(floor) {
  if (!floor || typeof floor !== 'object' || Object.keys(floor).length !== metrics.length) return false;
  const valid = metrics.every((metric) => {
    const value = floor[metric];
    return Object.hasOwn(floor, metric) && typeof value === 'number' && value >= 0 && value <= 100;
  });
  // An entry exists only for a file that is still below 100% on at least one metric.
  return valid && !isFullyCovered(floor);
}

function coverageFloorFailures(file, values, floor) {
  return metrics.flatMap((metric) => {
    const actual = values[metric];
    const expected = floor[metric];
    if (actual < expected) {
      return [`${file}: ${metric} coverage is ${actual}%, below the ${expected}% per-file floor.`];
    }
    if (actual > expected) {
      return [
        `${file}: ${metric} rose to ${actual}% from the ${expected}% floor. Run npm run test:coverage:baseline or set the floor to ${actual}.`,
      ];
    }
    return [];
  });
}

export function perFileFailures(measured, floors) {
  const files = new Set([...Object.keys(measured), ...Object.keys(floors)]);
  return [...files].flatMap((file) => {
    const listed = Object.hasOwn(floors, file);
    const floor = listed ? floors[file] : fullCoverage;
    if (listed && !isValidFloor(floor)) {
      return [
        `${file}: invalid per-file baseline entry. Expected exactly lines, branches, functions, and statements, each a number from 0 to 100, with at least one below 100.`,
      ];
    }
    if (!Object.hasOwn(measured, file)) {
      return [`${file}: stale per-file baseline entry. The file is no longer measured.`];
    }
    const values = measured[file];
    if (listed && isFullyCovered(values)) {
      return [`${file}: reached 100% on all metrics. Remove its entry from the per-file baseline.`];
    }
    return coverageFloorFailures(file, values, floor);
  });
}

export function raisedPerFile(measured, floors) {
  const next = structuredClone(floors);
  for (const [file, floor] of Object.entries(floors)) {
    if (!Object.hasOwn(measured, file)) continue;
    const values = measured[file];
    if (isFullyCovered(values)) delete next[file];
    else next[file] = Object.fromEntries(metrics.map((metric) => [metric, Math.max(values[metric], floor[metric])]));
  }
  return next;
}
