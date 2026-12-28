// Every click that starts no download waits this long, so keep it short. Most downloads register sooner.
const startWindowMs = 300;
// A link or form target asks a server for its answer, which can take longer than page code that builds a file.
const destinationWindowMs = 1000;
// One action can start several files. A background tab runs page timers about once a second, so give a second file
// that long before reporting the first as the outcome. Only a click that started a download waits for this.
const competingWindowMs = 1200;

// Only these URLs say who made the file. Any other URL needs a referrer to connect it to a page.
const generatedUrl = /^(?:blob|data):/;

function downloadSource({ referrer, url }) {
  const source = referrer || (generatedUrl.test(url) ? url : '');
  return URL.canParse(source) ? new URL(source) : undefined;
}

function downloadAttribution(observation, item, allowUnattributed = true) {
  if (unrelatedDownload(observation, item)) return undefined;
  if (destinationMatch(observation, item)) return 'destination';
  const source = downloadSource(item);
  if (source?.origin === observation.origin) return 'origin';
  if (source?.protocol === 'data:') return 'timing';
  if (allowUnattributed && (!source || source.origin === 'null')) return 'timing';
}

function unrelatedDownload(observation, item) {
  return !item || item.byExtensionId || item.startedAt < observation.startedAt;
}

function destinationMatch({ destination }, item) {
  return destination && [item.url, item.finalUrl].includes(destination);
}

// Browser events omit the source tab. A destination match takes precedence over a site or a data URL.
function matchingWatches(active, item) {
  const watches = [...active].map((watch) => ({ watch, match: downloadAttribution(watch.scope, item, false) }));
  const rank = watches.reduce((best, { match }) => Math.max(best, attributionRank[match] ?? 0), 0);
  return watches.filter(({ match }) => attributionRank[match] === rank).map(({ watch }) => watch);
}

// A named destination outweighs a referring site, and timing alone is the weakest evidence.
const attributionRank = { timing: 1, origin: 2, destination: 3 };

export function attributeStartedDownload(observations, observation, item) {
  const match = downloadAttribution(observation, item);
  if (!match) return undefined;
  const rank = attributionRank[match];
  const candidates = new Map();
  for (const other of observations) {
    const otherRank = attributionRank[downloadAttribution(other, item)] ?? 0;
    if (otherRank > rank) return undefined;
    if (otherRank === rank) keepNewestWatch(candidates, other);
  }
  if (candidates.get(observation.tabId ?? observation) !== observation) return undefined;
  return {
    attribution: match,
    uncertain: match === 'timing' || candidates.size > 1,
  };
}

function keepNewestWatch(candidates, watch) {
  const key = watch.tabId ?? watch;
  const previous = candidates.get(key);
  // Observations arrive in click order, which also resolves clicks started in the same clock tick.
  if (!previous || watch.startedAt >= previous.startedAt) candidates.set(key, watch);
}

export function createStartedDownloadWatch(downloads, tools) {
  const active = new Set();
  const observers = new Set();

  function onCreated(item) {
    const matches = matchingWatches(active, item);
    for (const { collect } of matches) collect(item.id, matches.length > 1);
    for (const collect of observers) collect(item);
  }

  // The background binds this router at startup. Only live actions receive newly created downloads.
  downloads.onCreated?.(onCreated);

  function subscribe(scope, collect) {
    const watch = { scope, collect };
    active.add(watch);
    return () => active.delete(watch);
  }

  return {
    watchStartedDownload: (scope) => watchStartedDownload(subscribe, scope, tools),
    onStartedDownload(collect) {
      observers.add(collect);
      return () => observers.delete(collect);
    },
  };
}

/**
 * Collects the downloads that a page starts from one action.
 *
 * @param {(scope: {origin: string, destination?: string}, collect: (id: number, shared: boolean) => void) => () => void} subscribe
 * @param {{origin: string, destination?: string, signal?: AbortSignal}} scope
 * @param {{waitForFile: Function, setTimer: Function, clearTimer: Function}} tools
 */
function watchStartedDownload(subscribe, scope, { waitForFile, setTimer, clearTimer }) {
  const { signal, destination } = scope;
  const firstWindowMs = destination ? destinationWindowMs : startWindowMs;
  const ids = new Set();
  const closed = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
  let timer;
  let finishing = false;
  let stopped = false;
  let shared = false;

  function waitFor(delay) {
    clearTimer(timer);
    timer = setTimer(stop, delay);
  }
  function collect(id, competing) {
    shared ||= competing;
    ids.add(id);
    // Two downloads already make the receipt uncertain, so no further evidence can help.
    if (ids.size > 1) stop();
    else if (finishing) waitFor(competingWindowMs);
  }
  const unsubscribe = subscribe(scope, collect);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimer(timer);
    signal?.removeEventListener('abort', stop);
    unsubscribe();
    closed.resolve();
  }
  signal?.addEventListener('abort', stop, { once: true });

  return {
    stop,
    async finish() {
      finishing = true;
      // Start the window after dispatch so that page scripts do not use it up.
      if (!stopped) waitFor(ids.size ? competingWindowMs : firstWindowMs);
      await closed.promise;
      return startedReceipt([...ids], shared, (downloadId) => waitForFile(downloadId, signal));
    },
  };
}

async function startedReceipt(downloadIds, shared, waitForFile) {
  if (!downloadIds.length) return {};
  if (downloadIds.length > 1) {
    const observed = 'Several downloads started. Use browser_wait download_complete with each downloadId.';
    return { download: { uncertain: true, downloadIds, observed } };
  }
  const [downloadId] = downloadIds;
  if (shared) {
    const observed =
      'Several actions could have started this download. Use browser_wait download_complete with its downloadId.';
    return { download: { downloadId, uncertain: true, observed } };
  }
  try {
    return { download: await waitForFile(downloadId) };
  } catch (error) {
    return { download: { downloadId, uncertain: true, observed: error.message } };
  }
}
