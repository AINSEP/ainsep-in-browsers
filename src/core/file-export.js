import { BrowserToolError, toolFailures } from '../protocol/errors.js';
import { createStartedDownloadWatch } from './started-download.js';
import { webUrl } from './urls.js';

// A long session can save many large files. Keep the newest ones within both a byte and an entry budget, set high
// so that one batch of large files stays readable together.
const maxRetainedBytes = 2 * 1024 * 1024 * 1024;
const maxRetainedEntries = 10_000;
// Release the prepared URL after an hour even if the browser has more work to finish the file.
const lifetimeMs = 3_600_000;
// Answer before the caller gives up on the call. A slower download is reported as still in progress.
const completionWaitMs = 10_000;
// A download that stops moving for two minutes is abandoned. A large one that keeps arriving continues.
const stallMs = 120_000;

function checkedDestination(value) {
  const url = webUrl(value);
  if (!url) throw new Error('Download requires a URL the browser allows.');
  // A fragment is never sent to the server, so drop it rather than refuse the file.
  url.hash = '';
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
  return `ainsep-${downloadBasename(decoded)}`;
}

function downloadBasename(value) {
  const basename = value
    // Replace characters that the download APIs treat as path separators or forbid in filenames.
    .replace(/[\\/:*?"<>|\p{C}]/gu, '-')
    .trim()
    // Strip leading dots and trailing dots or spaces so the name works on supported hosts.
    .replace(/^[.]+|[. ]+$/g, '')
    .slice(0, 96); // Leave space for the browser’s collision suffix and the enclosing directory.
  return basename || 'download';
}

export function appendFileBytes(chunks, bytes, total) {
  if (!(bytes instanceof Uint8Array)) throw new Error('The browser returned invalid file data.');
  if (bytes.length) chunks.push(bytes);
  return total + bytes.length;
}

/**
 * Reusable files for one session. A completed download, a selected attachment or a running export has a
 * portable ID, metadata and, once complete, its bytes. Entries are owned by their session and are never
 * looked up by name, so identical filenames in concurrent sessions stay separate.
 */
export function createArtifacts({
  newId = () => crypto.randomUUID(),
  now = Date.now,
  maxBytes = maxRetainedBytes,
  maxEntries = maxRetainedEntries,
} = {}) {
  const entries = new Map();
  const budgets = { maxBytes, maxEntries };

  function add(owner, file) {
    const entry = { id: newId(), owner, createdAt: now(), state: 'complete', ...file };
    entries.set(entry.id, entry);
    retain(entries, { owner, keep: entry.id, ...budgets });
    return entry;
  }

  function update(id, change) {
    const entry = entries.get(id);
    if (!entry) return entry;
    Object.assign(entry, change);
    retain(entries, { owner: entry.owner, keep: entry.id, ...budgets });
    return entry;
  }

  function get(owner, id) {
    const entry = entries.get(id);
    return entry?.owner === owner ? entry : undefined;
  }

  function list(owner) {
    return [...entries.values()]
      .filter((entry) => entry.owner === owner)
      .map(artifactDetails)
      .reverse();
  }

  function dropWhere(owner, matches) {
    for (const [id, entry] of entries) if (entry.owner === owner && matches(entry)) entries.delete(id);
  }

  return {
    add,
    update,
    get,
    list,
    dropWhere,
    dropOwner: (owner) => dropWhere(owner, () => true),
    clear: () => entries.clear(),
  };
}

// Drop the oldest finished artifacts of one session until its retained size fits the budgets.
function retain(entries, { owner, keep, maxBytes, maxEntries }) {
  const owned = [...entries.values()].filter((entry) => entry.owner === owner);
  let bytes = owned.reduce((total, entry) => total + entrySize(entry), 0);
  let count = owned.length;
  for (const entry of owned) {
    if (bytes <= maxBytes && count <= maxEntries) break;
    if (entry.id === keep || entry.state === 'pending') continue;
    entries.delete(entry.id);
    bytes -= entrySize(entry);
    count--;
  }
}

function entrySize({ bytes, data, chunks }) {
  if (bytes !== undefined) return bytes;
  // Each base64 quartet encodes three bytes.
  if (data !== undefined) return Math.floor((data.length * 3) / 4);
  return chunks?.reduce((total, chunk) => total + chunk.length, 0) ?? 0;
}

export function artifactDetails(entry) {
  const details = { ...entry };
  delete details.owner;
  delete details.chunks;
  delete details.data;
  delete details.screenshot;
  return details;
}

function joinChunks(chunks) {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** @param {{chunks?: Uint8Array[], data?: string}} file */
export function artifactBytes({ chunks, data }) {
  if (chunks) return joinChunks(chunks);
  return Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
}

export function artifactText(entry) {
  return new TextDecoder().decode(artifactBytes(entry));
}

export function artifactFile(entry) {
  return { name: entry.name, mimeType: entry.mimeType, data: entry.data ?? base64Text(entry.chunks) };
}

function base64Text(chunks) {
  const bytes = joinChunks(chunks);
  let binary = '';
  // Build the binary string in blocks so a large file does not overflow the argument limit.
  for (let index = 0; index < bytes.length; index += 8192)
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  return btoa(binary);
}

export function requireUsableArtifact(entry, id) {
  if (!entry) throw new Error(`Artifact ${id} is not available in this session.`);
  if (entry.state === 'pending') throw new Error(`Artifact ${id} is still being saved.`);
  if (entry.state === 'interrupted') throw new Error(`Artifact ${id} was cancelled or interrupted and has no content.`);
  if (entry.state === 'unknown')
    throw new Error(`Artifact ${id} may not have completed. Check the page or downloads before retrying.`);
  if (entry.state !== 'complete') throw new Error(`Artifact ${id} could not be saved.`);
  return entry;
}

export function formatResults(text, format) {
  if (format === 'text') return text;
  const rows = resultRows(text);
  if (!rows)
    throw new Error(`The artifact does not contain table rows to write as ${format === 'csv' ? 'CSV' : 'Markdown'}.`);
  return format === 'csv' ? csvText(rows) : markdownText(rows);
}

function resultRows(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (isRecord(value?.fields)) return extractionRows(value.fields);
  if (!Array.isArray(value) || !value.length) return undefined;
  if (value.every(Array.isArray)) return value;
  if (!value.every(isRecord)) return undefined;
  return recordRows(value);
}

// One extracted list becomes the table. Otherwise, each field becomes one table row.
function extractionRows(fields) {
  const [list, ...others] = Object.values(fields);
  if (!others.length && Array.isArray(list) && list.length && list.every(isRecord)) return recordRows(list);
  const rows = Object.entries(fields).map(([field, value]) => ({ field, value }));
  return rows.length ? recordRows(rows) : undefined;
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function recordRows(records) {
  const columns = [...new Set(records.flatMap((record) => Object.keys(record)))];
  return [columns, ...records.map((record) => columns.map((column) => record[column]))];
}

function cell(value) {
  if (value === undefined || value === null) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function csvText(rows) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\n');
}

function csvCell(value) {
  const text = cell(value);
  // RFC 4180 requires quoting when a field contains a comma, quote, CR or LF.
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function markdownText(rows) {
  const [header, ...body] = rows;
  return [header, header.map(() => '---'), ...body].map(markdownRow).join('\n');
}

function markdownRow(row) {
  return `| ${row.map(markdownCell).join(' | ')} |`;
}

function markdownCell(value) {
  // Escape pipes, and the backslashes that would undo that escape.
  const escaped = cell(value).replaceAll(/[\\|]/g, '\\$&');
  // A table row cannot span lines.
  return escaped.replaceAll(/\r\n?|\n/g, ' ');
}

async function readResponse(response, signal, renew) {
  if (!response.body) throw new Error('The page returned no downloadable file.');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      renew();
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

  function releaseFinished(id, state) {
    if (!['complete', 'interrupted'].includes(state)) return;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    entry.completion.resolve(state);
    for (const release of entry.releases) release();
  }

  downloads.onStateChanged(releaseFinished);

  return (downloadId, revoke) => {
    const entry = pending.get(downloadId) ?? { completion: Promise.withResolvers(), releases: new Set() };
    function release() {
      entry.releases.delete(release);
      clearTimer(timer);
      void revoke();
    }
    // Firefox blob revocation stays on an in-memory timer because it is self-healing and alarms have a 30 s minimum.
    const timer = setTimer(release, lifetimeMs);
    entry.releases.add(release);
    pending.set(downloadId, entry);
    downloads.readState(downloadId, (state) => releaseFinished(downloadId, state));
    return entry.completion.promise;
  };
}

export class DownloadInterruptedError extends Error {
  constructor(downloadId) {
    super(`Download ${downloadId} was interrupted.`);
  }
}

async function finishDownload(downloadId, completion, downloads) {
  if ((await completion) === 'interrupted') throw new DownloadInterruptedError(downloadId);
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

function stallDeadline(caller, { setTimer, clearTimer }) {
  const stalled = new AbortController();
  let timer;
  function renew() {
    clearTimer(timer);
    timer = setTimer(() => stalled.abort(new DOMException('The download stalled.', 'TimeoutError')), stallMs);
  }
  renew();
  const signal = caller ? AbortSignal.any([caller, stalled.signal]) : stalled.signal;
  return { signal, renew, done: () => clearTimer(timer) };
}

async function fetchExact(fetcher, url, signal) {
  let response;
  try {
    response = await fetcher(url.href, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal,
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new Error('The download URL could not be fetched.', { cause: error });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('The URL did not return a downloadable file.');
  }
  return response;
}

async function fetchFile(fetcher, url, deadline) {
  const { signal, renew, done } = deadline;
  let response;
  let file;
  try {
    response = await fetchExact(fetcher, url, signal);
    file = await readResponse(response, signal, renew);
  } finally {
    done();
  }
  signal.throwIfAborted();
  return { response, file };
}

// A private tab reads the whole file before any of it arrives here, so a pause is not a stall there.
function fetchDeadline(privateTab, caller, timers) {
  if (!privateTab) return stallDeadline(caller, timers);
  return { signal: caller ?? new AbortController().signal, renew: () => {}, done: () => {} };
}

async function downloadFile(scope, { fetcher, verify, save, setTimer, clearTimer, findPrivateTab }) {
  const url = checkedDestination(scope.url);
  await verify(scope);
  // A private tab's file is read and saved through that tab, never through the normal profile.
  const privateTab = await findPrivateTab?.(scope.tabId);
  const deadline = fetchDeadline(privateTab, scope.signal, { setTimer, clearTimer });
  const { response, file } = await fetchFile(privateTab?.fetch ?? fetcher, url, deadline);
  // The browser may rename a saved file to match its type, so only the artifact keeps the type the site declared.
  const receipt = await save({ ...scope, privateTab }, file, {
    filename: downloadName(url),
    mimeType: 'application/octet-stream',
    contentType: declaredType(response),
  });
  if (!response.anonymous) return receipt;
  return {
    ...receipt,
    signIns: 'none',
    note: 'The private tab could not read this address, so no sign-ins were sent.',
  };
}

function declaredType(response) {
  return response.headers.get('content-type')?.split(';')[0].trim();
}

export function generatedFileReceipt({ fileId, filename, mimeType, bytes, downloadId, complete }) {
  return { fileId, filename, mimeType, bytes, downloadId, complete };
}

async function saveGeneratedFile(save, scope, { file, format }) {
  const filename = downloadBasename(format.filename);
  const result = await save(scope, file, { ...format, filename });
  const receipt = generatedFileReceipt({
    fileId: result.fileId ?? null,
    filename: result.filename ?? filename,
    mimeType: format.contentType ?? format.mimeType,
    bytes: result.bytes ?? file.bytes,
    downloadId: result.downloadId,
    complete: !(scope.startOnly || result.pending),
  });
  return { ...result, ...receipt };
}

async function verifyDownloadScope(scope, verify) {
  if (scope.sessionOnly !== true) return verify(scope);
  scope.signal?.throwIfAborted();
  await scope.check();
}

function pendingDownload(downloadId) {
  const observed = 'The download is still in progress. Use browser_wait download_complete with this downloadId.';
  return { downloadId, started: true, pending: true, observed };
}

// Hands the bytes to the browser and returns the download it started.
async function startDownload(scope, { chunks, bytes }, { filename, mimeType, services }) {
  const { downloads, verify, prepareUrl } = services;
  await verifyDownloadScope(scope, verify);
  if (scope.privateTab) return scope.privateTab.start({ chunks, filename, mimeType });
  const file = await prepareUrl(chunks, bytes, mimeType);
  try {
    await verifyDownloadScope(scope, verify);
    return { downloadId: await downloads.save(file.url, filename), revoke: file.revoke };
  } catch (error) {
    await file.revoke();
    throw error;
  }
}

export function createFileExports(
  { downloads, verify, prepareUrl, findPrivateTab },
  { fetcher = fetch, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = {},
) {
  const track = trackDownloads(downloads, { setTimer, clearTimer });
  const withinDeadline = (finished, downloadId, signal) =>
    withCompletionDeadline(finished, downloadId, { signal, setTimer, clearTimer });

  async function saveFile(scope, { chunks, bytes }, { filename, mimeType, contentType = mimeType }) {
    if (!bytes) throw new Error('There were no bytes to save.');
    const services = { downloads, verify, prepareUrl };
    const { downloadId, revoke } = await startDownload(scope, { chunks, bytes }, { filename, mimeType, services });
    const artifactId = scope.artifact?.started({ filename, mimeType: contentType, downloadId });
    const reference = artifactId && { fileId: artifactId };
    const finished = finishDownload(downloadId, track(downloadId, revoke), downloads);
    // The download can finish after this call stops waiting, so its artifact follows the download itself.
    void finished.then(
      (receipt) => scope.artifact?.completed(artifactId, { ...receipt, chunks, mimeType: contentType }),
      (error) => scope.artifact?.failed(artifactId, error),
    );
    if (scope.startOnly) return { downloadId, started: true, ...reference };
    try {
      const receipt = await withinDeadline(finished, downloadId, scope.signal);
      return { ...receipt, ...reference };
    } catch (error) {
      // A slow download is not a failed one. The caller can wait for it by its ID.
      if (error.failure?.code === toolFailures.timeout.code) return { ...pendingDownload(downloadId), ...reference };
      scope.artifact?.failed(artifactId, error);
      throw error;
    }
  }

  function waitForFile(downloadId, signal) {
    const completion = track(downloadId, async () => {});
    return withinDeadline(finishDownload(downloadId, completion, downloads), downloadId, signal);
  }

  return {
    save: (scope, file, format) => saveGeneratedFile(saveFile, scope, { file, format }),
    download: (scope) => downloadFile(scope, { fetcher, verify, save: saveFile, setTimer, clearTimer, findPrivateTab }),
    readDownload: downloads.readDownload,
    findStartedDownloads: downloads.findStartedDownloads,
    ...createStartedDownloadWatch(downloads, { waitForFile, setTimer, clearTimer }),
  };
}
