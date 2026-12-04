import { relative, sep } from 'node:path';

// Coverage ratchet: every measured report must stay at or above its recorded baseline.
const metrics = ['lines', 'branches', 'functions', 'statements'];
const fullCoverage = Object.fromEntries(metrics.map((metric) => [metric, 100]));

// Percentages are floored to two decimals, so the ratchet never rounds a drop up to the baseline.
function percentages(summary) {
  return Object.fromEntries(
    metrics.map((metric) => {
      const { total, covered } = summary[metric];
      return [metric, total ? Math.floor((covered / total) * 10_000) / 100 : 100];
    }),
  );
}

export function measuredPercentages(map) {
  return percentages(map.getCoverageSummary());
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

function isFullyCovered(values) {
  return metrics.every((metric) => values[metric] === 100);
}

export function perFileCoverageLine(measured) {
  const incomplete = Object.fromEntries(Object.entries(measured).filter(([, values]) => !isFullyCovered(values)));
  return `PER-FILE-COVERAGE-JSON ${JSON.stringify(incomplete)}`;
}

export function perFileFailures(measured, floors) {
  const failures = Object.entries(measured).flatMap(([file, values]) => {
    const listed = Object.hasOwn(floors, file);
    if (listed && isFullyCovered(values)) {
      return [`${file}: reached 100% on all metrics. Remove its entry from the per-file baseline.`];
    }
    const floor = listed ? floors[file] : fullCoverage;
    return metrics
      .filter((metric) => values[metric] < floor[metric])
      .map(
        (metric) => `${file}: ${metric} coverage is ${values[metric]}%, below the ${floor[metric]}% per-file floor.`,
      );
  });
  for (const file of Object.keys(floors)) {
    if (!Object.hasOwn(measured, file)) {
      failures.push(`${file}: stale per-file baseline entry. The file is no longer measured.`);
    }
  }
  return failures;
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
