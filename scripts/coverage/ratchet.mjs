// Coverage ratchet: every measured report must stay at or above its recorded baseline.
const metrics = ['lines', 'branches', 'functions', 'statements'];

// Percentages are floored to two decimals, so the ratchet never rounds a drop up to the baseline.
export function measuredPercentages(map) {
  const summary = map.getCoverageSummary();
  return Object.fromEntries(
    metrics.map((metric) => {
      const { total, covered } = summary[metric];
      return [metric, total ? Math.floor((covered / total) * 10_000) / 100 : 100];
    }),
  );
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
