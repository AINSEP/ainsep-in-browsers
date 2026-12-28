import { verifyDocument } from '../core/scoped-document.js';
import { createPageActivity } from './page-activity.js';
import { maxTimerDelayMs } from '../protocol/limits.js';

// Match the other browser. Details of this many console and network events each still fit one reply.
const detailEntries = 1000;
// A short default window captures activity from delayed handlers in the current page.
const defaultDurationMs = 1500;

function increment(counts, key) {
  counts[key] = (counts[key] ?? 0) + 1;
}

function describeConsole(entries, startedAt) {
  const summary = { levels: {}, uncaughtExceptions: 0 };
  const detail = [];
  for (const { level, exception, timestamp } of entries) {
    if (exception) summary.uncaughtExceptions++;
    else increment(summary.levels, level);
    detail.push({ level, elapsedMs: Math.max(0, timestamp - startedAt) });
  }
  return { summary, detail };
}

function responseStatus(summary, status) {
  if (status === undefined) return;
  // HTTP status families are the hundreds digit, and 4xx and 5xx indicate errors.
  increment(summary.responseClasses, `${Math.floor(status / 100)}xx`);
  if (status >= 400) summary.httpErrors++;
}

function requestOutcome(entry, summary) {
  if (entry.failed) {
    increment(summary.failures, entry.failed === 'canceled' ? 'canceled' : 'network');
    return 'failed';
  }
  if (entry.durationMs !== undefined) return 'finished';
  summary.pending++;
  return 'pending';
}

function describeNetwork(entries, origin) {
  const summary = {
    requests: 0,
    pending: 0,
    httpErrors: 0,
    methods: {},
    resourceTypes: {},
    responseClasses: {},
    failures: {},
  };
  const detail = [];
  for (const entry of entries) {
    if (!entry.url.startsWith(origin + '/')) continue;
    const { method, type: resourceType, status, durationMs } = entry;
    summary.requests++;
    increment(summary.methods, method);
    increment(summary.resourceTypes, resourceType);
    responseStatus(summary, status);
    const outcome = requestOutcome(entry, summary);
    detail.push({ method, resourceType, status, outcome, elapsedMs: durationMs });
  }
  return { summary, detail };
}

function summarize(activity, { origin, detail, startedAt }) {
  const console = describeConsole(activity.console, startedAt);
  const network = describeNetwork(activity.network, origin);
  const result = { console: console.summary, network: network.summary, truncated: activity.truncated };
  if (!detail) return result;
  return {
    ...result,
    detail: {
      console: console.detail.slice(0, detailEntries),
      network: network.detail.slice(0, detailEntries),
      truncated: Math.max(console.detail.length, network.detail.length) > detailEntries,
    },
  };
}

/** @returns {Promise<void>} */
function sleepChunk(duration, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const completed = () => {
      signal?.removeEventListener('abort', canceled);
      resolve();
    };
    const timer = setTimeout(completed, duration);
    function canceled() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal?.addEventListener('abort', canceled, { once: true });
  });
}

async function sleep(duration, signal) {
  const deadline = Date.now() + duration;
  let remaining = duration;
  while (remaining > maxTimerDelayMs) {
    await sleepChunk(maxTimerDelayMs, signal);
    remaining = Math.max(0, deadline - Date.now());
  }
  await sleepChunk(remaining, signal);
}

export async function collectDiagnostics(api, scope) {
  const { tabId, origin, getFrames, signal, documentSignal, detail, durationMs = defaultDurationMs } = scope;
  const activity = createPageActivity(api);
  const lifetime = AbortSignal.any([signal, documentSignal].filter(Boolean));
  lifetime.throwIfAborted();
  const { startedAt } = await activity.start(scope);
  try {
    await sleep(durationMs, lifetime);
    await verifyDocument(getFrames, scope);
    const sampledMilliseconds = Date.now() - startedAt;
    return { sampledMilliseconds, ...summarize(activity.snapshot(tabId, origin), { origin, detail, startedAt }) };
  } finally {
    await activity.stop(tabId);
  }
}
