import { BrowserToolError, toolFailures } from '../protocol/errors.js';

const maxFileBytes = 8 * 1024 * 1024;
const lifetimeMs = 120_000;
// Leave time to deliver the receipt after the 30-second fetch and before the 45-second scenario RPC deadline.
const completionWaitMs = 10_000;
// A page-started download can register shortly after its action returns, so wait briefly for one.
const startedDownloadWaitMs = 1000;

function checkedDestination(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('Download requires an exact HTTP(S) URL with no fragment.');
  }
  return url;
}

function downloadName(url) {
  const part = url.pathname.split('/').filter(Boolean).at(-1) ?? 'download';
  let decoded;
  try {
    decoded = decodeURIComponent(part);
  } catch {
    decoded = part;
  }
  const basename = decoded
    .replace(/[\\/:*?"<>|\p{C}]/gu, '-')
    .trim()
    .replace(/^[.]+|[. ]+$/g, '')
    .slice(0, 96);
  return `ainsep-${basename || 'download'}`;
}

export function appendFileBytes(chunks, bytes, total) {
  if (!(bytes instanceof Uint8Array)) throw new Error('The browser returned invalid file data.');
  const size = total + bytes.length;
  if (size > maxFileBytes) throw new Error('The file exceeds the 8 MiB export limit.');
  if (bytes.length) chunks.push(bytes);
  return size;
}

async function readResponse(response, signal) {
  if (!response.body) throw new Error('The page returned no downloadable file.');
  const length = Number(response.headers.get('content-length'));
  if (length > maxFileBytes) {
    await response.body.cancel().catch(() => {});
    throw new Error('The file exceeds the 8 MiB export limit.');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      bytes = appendFileBytes(chunks, value, bytes);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { chunks, bytes };
}

function trackDownloads(downloads, { setTimer, clearTimer }) {
  const pending = new Map();

  function release(downloadId) {
    const entry = pending.get(downloadId);
    if (!entry) return undefined;
    pending.delete(downloadId);
    clearTimer(entry.timer);
    void entry.revoke();
    return entry;
  }

  function releaseFinished(id, state) {
    if (['complete', 'interrupted'].includes(state)) release(id)?.finish(state);
  }

  downloads.onStateChanged(releaseFinished);

  return (downloadId, revoke) => {
    const completion = Promise.withResolvers();
    // Firefox blob revocation stays on an in-memory timer because it is self-healing and alarms have a 30 s minimum.
    const timer = setTimer(() => release(downloadId), lifetimeMs);
    pending.set(downloadId, { revoke, timer, finish: completion.resolve });
    downloads.readState(downloadId, (state) => releaseFinished(downloadId, state));
    return completion.promise;
  };
}

async function finishDownload(downloadId, completion, downloads) {
  if ((await completion) === 'interrupted') throw new Error(`Download ${downloadId} was interrupted.`);
  return { downloadId, ...(await downloads.readCompletedFile(downloadId)) };
}

async function withCompletionDeadline(completion, downloadId, { setTimer, clearTimer, signal }) {
  const timeout = Promise.withResolvers();
  const timer = setTimer(
    () =>
      timeout.reject(
        new BrowserToolError(
          `Download ${downloadId} is still in progress or its final file could not be confirmed.`,
          toolFailures.timeout,
        ),
      ),
    completionWaitMs,
  );
  const cancel = () => timeout.reject(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    return await Promise.race([completion, timeout.promise]);
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimer(timer);
  }
}

async function downloadFile(scope, { fetcher, verify, save }) {
  const url = checkedDestination(scope.url);
  await verify(scope);
  const timeout = AbortSignal.timeout(30_000);
  const signal = scope.signal ? AbortSignal.any([scope.signal, timeout]) : timeout;
  let response;
  try {
    response = await fetcher(url.href, {
      method: 'GET',
      credentials: 'include',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal,
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new Error('The exact download URL could not be fetched. Use the final URL for a redirect.', {
      cause: error,
    });
  }
  if (response.redirected || response.url !== url.href || !response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('The URL did not return a downloadable file.');
  }
  const file = await readResponse(response, signal);
  signal.throwIfAborted();
  return save(scope, file, { filename: downloadName(url), mimeType: 'application/octet-stream' });
}

function matchingDestination(item, destination) {
  return Boolean(destination) && [item.url, item.finalUrl].includes(destination);
}

function matchingDocument(referrer, documentUrl) {
  if (!referrer || !documentUrl) return false;
  try {
    const source = new URL(referrer);
    const page = new URL(documentUrl);
    return source.href === page.href || (source.origin === page.origin && source.pathname === page.pathname);
  } catch {
    return false;
  }
}

// A download belongs to the approved action when its destination, initiating tab or referring document
// matches. Browsers expose different attribution fields, so accept any of the three and reject a
// download that the platform attributes to another tab.
function initiatedDownload(item, { tabId, documentUrl, destination }) {
  if (!item || item.byExtensionId) return false;
  if (Number.isInteger(item.tabId) && item.tabId > 0 && item.tabId !== tabId) return false;
  return matchingDestination(item, destination) || item.tabId === tabId || matchingDocument(item.referrer, documentUrl);
}

function startedDownloadWatch(downloads, scope, { track, setTimer, clearTimer }) {
  const ids = [];
  let stopped = false;
  const { promise: startWindow, resolve: closeWindow } = Promise.withResolvers();
  const timer = setTimer(closeWindow, startedDownloadWaitMs);
  const wake = () => {
    clearTimer(timer);
    closeWindow();
  };
  const collect = (item) => {
    if (!initiatedDownload(item, scope)) return;
    ids.push(item.id);
    // Two distinct downloads already make the receipt uncertain, so no further evidence can help.
    if (new Set(ids).size > 1) wake();
  };
  const unsubscribe = downloads.onCreated?.(collect);
  function stop() {
    if (stopped) return;
    stopped = true;
    unsubscribe?.();
    wake();
  }
  /** @param {{navigated?: boolean}} [receipt] */
  async function finish({ navigated } = {}) {
    // Keep collecting for the whole window: a competing download can arrive just after the first.
    if (!navigated) await startWindow;
    stop();
    return startedDownloadReceipt(ids, { ...scope, track, downloads, setTimer, clearTimer });
  }
  return { finish, stop };
}

async function startedDownloadReceipt(ids, { downloads, track, signal, setTimer, clearTimer }) {
  const downloadIds = [...new Set(ids)];
  if (!downloadIds.length) return {};
  if (downloadIds.length > 1) return { download: { uncertain: true, downloadIds } };
  const downloadId = downloadIds[0];
  try {
    const file = await withCompletionDeadline(
      finishDownload(
        downloadId,
        track(downloadId, async () => {}),
        downloads,
      ),
      downloadId,
      { signal, setTimer, clearTimer },
    );
    return { download: file };
  } catch (error) {
    return { download: { downloadId, uncertain: true, observed: error.message } };
  }
}

export function createFileExports(
  { downloads, verify, prepareUrl },
  { fetcher = fetch, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = {},
) {
  const track = trackDownloads(downloads, { setTimer, clearTimer });

  async function save(scope, { chunks, bytes }, { filename, mimeType }) {
    if (!bytes) throw new Error('There were no bytes to save.');
    await verify(scope);
    const file = await prepareUrl(chunks, bytes, mimeType);
    let downloadId;
    try {
      await verify(scope);
      downloadId = await downloads.save(file.url, filename);
    } catch (error) {
      await file.revoke();
      throw error;
    }
    const completion = track(downloadId, file.revoke);
    if (scope.startOnly) return { downloadId, started: true };
    return withCompletionDeadline(finishDownload(downloadId, completion, downloads), downloadId, {
      signal: scope.signal,
      setTimer,
      clearTimer,
    });
  }

  return {
    save,
    download: (scope) => downloadFile(scope, { fetcher, verify, save }),
    readDownload: downloads.readDownload,
    watchStartedDownload: (scope) => startedDownloadWatch(downloads, scope, { track, setTimer, clearTimer }),
  };
}
