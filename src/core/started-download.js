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

// Browsers do not say which tab started a download. The clicked control's destination, the referring site and the
// site that built a blob are the evidence they do give. A data URL names no site, so only its timing speaks for it.
/**
 * @param {any} item
 * @param {{origin: string, destination?: string}} scope
 */
function startedByAction(item, { origin, destination }) {
  if (!item || item.byExtensionId) return false;
  if (destination && [item.url, item.finalUrl].includes(destination)) return true;
  const source = downloadSource(item);
  return source?.protocol === 'data:' || source?.origin === origin;
}

/**
 * Collects the downloads that a page starts from one approved action.
 *
 * @param {{onCreated?: (listen: Function) => (() => void) | undefined}} downloads
 * @param {{origin: string, destination?: string, signal?: AbortSignal}} scope
 * @param {{waitForFile: Function, setTimer: Function, clearTimer: Function}} tools
 */
export function watchStartedDownload(downloads, scope, { waitForFile, setTimer, clearTimer }) {
  const { signal, destination } = scope;
  const firstWindowMs = destination ? destinationWindowMs : startWindowMs;
  const ids = new Set();
  const closed = Promise.withResolvers();
  let timer;
  let finishing = false;
  let stopped = false;

  function waitFor(delay) {
    clearTimer(timer);
    timer = setTimer(stop, delay);
  }
  function collect(item) {
    if (!startedByAction(item, scope)) return;
    ids.add(item.id);
    // Two downloads already make the receipt uncertain, so no further evidence can help.
    if (ids.size > 1) stop();
    else if (finishing) waitFor(competingWindowMs);
  }
  const unsubscribe = downloads.onCreated?.(collect);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimer(timer);
    signal?.removeEventListener('abort', stop);
    unsubscribe?.();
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
      return startedReceipt([...ids], (downloadId) => waitForFile(downloadId, signal));
    },
  };
}

async function startedReceipt(downloadIds, waitForFile) {
  if (!downloadIds.length) return {};
  if (downloadIds.length > 1) {
    const observed = 'Several downloads started. Use browser_wait download_complete with each downloadId.';
    return { download: { uncertain: true, downloadIds, observed } };
  }
  const [downloadId] = downloadIds;
  try {
    return { download: await waitForFile(downloadId) };
  } catch (error) {
    return { download: { downloadId, uncertain: true, observed: error.message } };
  }
}
