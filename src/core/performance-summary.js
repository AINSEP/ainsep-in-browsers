// CLS groups shifts that are less than one second apart within a five-second session window.
const shiftGapMs = 1000;
const shiftWindowMs = 5000;
// The INP percentile discards one worst interaction for every fifty recorded interactions.
const interactionsPerOutlier = 50;
// The Long Tasks API and Total Blocking Time use 50 ms as the long task threshold.
const longTaskThreshold = 50;

function startsWindow(window, time) {
  return !window || time - window.last >= shiftGapMs || time - window.first >= shiftWindowMs;
}

export function layoutShiftScore(entries) {
  let window;
  let largest = 0;
  for (const { startTime, value, hadRecentInput } of entries) {
    if (hadRecentInput) continue;
    if (startsWindow(window, startTime)) window = { first: startTime, last: startTime, score: 0 };
    window.last = startTime;
    window.score += value;
    largest = Math.max(largest, window.score);
  }
  return largest;
}

function grouped(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const group = groups.get(entry.entryType) ?? [];
    group.push(entry);
    groups.set(entry.entryType, group);
  }
  return (type) => (groups.get(type) ?? []).sort((left, right) => left.startTime - right.startTime);
}

function interactionDurations(entries) {
  const durations = new Map();
  for (const { interactionId, duration } of entries) {
    if (interactionId) durations.set(interactionId, Math.max(duration, durations.get(interactionId) ?? 0));
  }
  return [...durations.values()].sort((left, right) => right - left);
}

function checkMetric(supported, { type, name, value, unavailable = 'No matching entry was observed.' }, reasons) {
  if (!supported.includes(type)) reasons[name] = 'The browser does not expose this PerformanceObserver entry type.';
  else if (value === undefined) reasons[name] = unavailable;
  return Object.hasOwn(reasons, name) ? null : value;
}

export function summarizeVitals({ entries, supported, interactionCount, final, initialCoverage, droppedEntries }) {
  const collect = grouped(entries);
  const firstInput = collect('first-input')[0]?.startTime ?? Infinity;
  const lcp = collect('largest-contentful-paint').findLast(({ startTime }) => startTime <= firstInput);
  const durations = interactionDurations(collect('event'));
  const count = interactionCount ?? durations.length;
  const rank = Math.min(Math.floor(count / interactionsPerOutlier), durations.length - 1);
  const reasons = {};
  return {
    lcpMs: checkMetric(
      supported,
      {
        type: 'largest-contentful-paint',
        name: 'lcpMs',
        value: lcp?.startTime,
        unavailable: 'No paint candidate was observed.',
      },
      reasons,
    ),
    cls: checkMetric(
      supported,
      { type: 'layout-shift', name: 'cls', value: layoutShiftScore(collect('layout-shift')) },
      reasons,
    ),
    inpMs: checkMetric(
      supported,
      { type: 'event', name: 'inpMs', value: durations[rank], unavailable: 'No timed interaction was observed.' },
      reasons,
    ),
    interactionCount: count,
    final,
    source: 'performance-observer',
    frameCoverage: 'top-level',
    coverage: initialCoverage,
    ...(droppedEntries && { droppedEntries }),
    ...(Object.keys(reasons).length && { reasons }),
  };
}

export function summarizeTimeline(documents) {
  const entries = documents.flatMap(({ entries }) => entries);
  const tasks = entries.filter(({ entryType }) => entryType === 'longtask');
  const totalBlockingTimeMs = tasks.reduce((time, { duration }) => time + Math.max(0, duration - longTaskThreshold), 0);
  const requests = entries.filter(({ entryType }) => entryType === 'resource').length;
  const latest = documents.at(-1);
  const vitals = latest ? summarizeVitals(latest) : {};
  const droppedEntries = documents.reduce((count, document) => count + (document.droppedEntries ?? 0), 0);
  return {
    documents: documents.length,
    ...vitals,
    longTasks: tasks.length,
    longestTaskMs: Math.max(0, ...tasks.map(({ duration }) => duration)),
    totalBlockingTimeMs,
    requests,
    ...(droppedEntries && { droppedEntries }),
    observations: [
      `Collected performance data from ${documents.length} document(s) and observed ${requests} resources.`,
      `Observed ${tasks.length} long task(s) with ${Math.round(totalBlockingTimeMs)} ms of blocking time.`,
    ],
  };
}
