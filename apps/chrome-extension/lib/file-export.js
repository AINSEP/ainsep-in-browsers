const maxFileBytes = 8 * 1024 * 1024;
const lifetimeMs = 120_000;

function checkedDestination(value, origin) {
  let url;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error('Download requires an exact URL on the shared site, with no fragment.');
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
  if (!(bytes instanceof Uint8Array)) throw new Error('Chrome returned invalid file data.');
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
    if (!entry) return;
    pending.delete(downloadId);
    clearTimer(entry.timer);
    void entry.revoke();
  }

  function releaseFinished(id, state) {
    if (['complete', 'interrupted'].includes(state)) release(id);
  }

  downloads?.onChanged?.addListener(({ id, state }) => releaseFinished(id, state?.current));

  return (downloadId, revoke) => {
    pending.set(downloadId, { revoke, timer: setTimer(() => release(downloadId), lifetimeMs) });
    if (downloads.search) {
      // A short file may finish before the download ID reaches the worker.
      downloads
        .search({ id: downloadId })
        .then(([entry]) => {
          releaseFinished(downloadId, entry?.state);
        })
        .catch(() => {});
    }
  };
}

async function downloadFile(scope, { fetcher, verify, save }) {
  const url = checkedDestination(scope.url, scope.origin);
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
    throw new Error('The exact download URL could not be fetched. Redirects require separate approval.', {
      cause: error,
    });
  }
  if (response.redirected || response.url !== url.href || !response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('The approved URL did not return a downloadable file.');
  }
  const file = await readResponse(response, signal);
  signal.throwIfAborted();
  return save(scope, file, downloadName(url), 'application/octet-stream');
}

export function createFileExports(
  { downloads, verify, prepareUrl },
  { fetcher = fetch, setTimer = setTimeout, clearTimer = clearTimeout } = {},
) {
  const track = trackDownloads(downloads, { setTimer, clearTimer });

  async function save(scope, { chunks, bytes }, filename, mimeType) {
    if (!bytes) throw new Error('There were no bytes to save.');
    await verify(scope);
    const file = await prepareUrl(chunks, bytes, mimeType);
    let downloadId;
    try {
      await verify(scope);
      downloadId = await downloads.download({ url: file.url, filename, conflictAction: 'uniquify', saveAs: false });
    } catch (error) {
      await file.revoke();
      throw error;
    }
    track(downloadId, file.revoke);
    return { downloadId, filename, bytes };
  }

  return { save, download: (scope) => downloadFile(scope, { fetcher, verify, save }) };
}
