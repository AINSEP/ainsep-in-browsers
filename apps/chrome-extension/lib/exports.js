import { withDebugger } from './debugger-lease.js';
import { verifyDocument } from './scoped-document.js';

const offscreenPage = 'lib/downloads.html';
const channel = 'ainsep-local-file';
const maxFileBytes = 8 * 1024 * 1024;
const lifetimeMs = 120_000;
const readSize = 256 * 1024;

function checkedDestination(value, origin) {
  let url;
  try { url = new URL(value); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.origin !== origin || url.username || url.password || url.hash) {
    throw new Error('Download requires an exact URL on the shared site, with no fragment.');
  }
  return url;
}

function downloadName(url) {
  const part = url.pathname.split('/').filter(Boolean).at(-1) ?? 'download';
  let decoded;
  try { decoded = decodeURIComponent(part); } catch { decoded = part; }
  const basename = decoded.replace(/[\\/:*?"<>|\p{C}]/gu, '-').trim().replace(/^[.]+|[. ]+$/g, '').slice(0, 96);
  return `ainsep-${basename || 'download'}`;
}

function append(chunks, bytes, total) {
  if (!(bytes instanceof Uint8Array)) throw new Error('Chrome returned invalid file data.');
  const size = total + bytes.length;
  if (size > maxFileBytes) throw new Error('The file exceeds the 8 MiB export limit.');
  if (bytes.length) chunks.push(bytes);
  return size;
}

function asBase64(chunks, size) {
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    result.set(part, offset);
    offset += part.length;
  }
  let binary = '';
  for (let index = 0; index < size; index += 8192) binary += String.fromCharCode(...result.subarray(index, index + 8192));
  return btoa(binary);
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
      bytes = append(chunks, value, bytes);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { chunks, bytes };
}

export function createLocalExports(api, { fetcher = fetch, getFrames, backgroundBlob = false } = {}) {
  let creatingDocument;
  const pending = new Map();

  async function ensureDocument() {
    if (!api.offscreen || !api.downloads?.download) throw new Error('Chrome needs offscreen and downloads access to save local files.');
    if (!creatingDocument) {
      creatingDocument = (async () => {
        const contexts = await api.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [api.runtime.getURL(offscreenPage)] });
        if (!contexts.length) {
          await api.offscreen.createDocument({
            url: offscreenPage, reasons: ['BLOBS'], justification: 'Create temporary local file URLs for user-approved downloads.',
          });
        }
      })().finally(() => { creatingDocument = undefined; });
    }
    await creatingDocument;
  }

  function revoke(id) {
    return api.runtime.sendMessage({ type: channel, operation: 'revoke', id }).catch(() => {});
  }

  function release(downloadId) {
    const entry = pending.get(downloadId);
    if (!entry) return;
    pending.delete(downloadId);
    clearTimeout(entry.timer);
    void entry.revoke();
  }

  api.downloads?.onChanged?.addListener(({ id, state }) => {
    if (['complete', 'interrupted'].includes(state?.current)) release(id);
  });

  async function prepare(chunks, bytes, mimeType) {
    if (backgroundBlob) {
      const url = URL.createObjectURL(new Blob(chunks, { type: mimeType }));
      return { url, revoke: () => URL.revokeObjectURL(url) };
    }
    await ensureDocument();
    const id = crypto.randomUUID();
    const response = await api.runtime.sendMessage({ type: channel, operation: 'create', id, mimeType, data: asBase64(chunks, bytes) });
    if (response?.error) throw new Error(response.error);
    if (!response?.url?.startsWith(`blob:${api.runtime.getURL('')}`)) throw new Error('Chrome could not prepare a local download.');
    return { url: response.url, revoke: () => revoke(id) };
  }

  async function save(scope, { chunks, bytes }, filename, mimeType) {
    if (!bytes) throw new Error('There were no bytes to save.');
    await verifyDocument(api, { ...scope, getFrames });
    const file = await prepare(chunks, bytes, mimeType);
    let downloadId;
    try {
      await verifyDocument(api, { ...scope, getFrames });
      downloadId = await api.downloads.download({ url: file.url, filename, conflictAction: 'uniquify', saveAs: false });
    } catch (error) {
      await file.revoke();
      throw error;
    }
    pending.set(downloadId, { revoke: file.revoke, timer: setTimeout(() => release(downloadId), lifetimeMs) });
    if (api.downloads.search) {
      // A short file may finish before the download ID reaches the worker.
      api.downloads.search({ id: downloadId }).then(([entry]) => {
        if (['complete', 'interrupted'].includes(entry?.state)) release(downloadId);
      }).catch(() => {});
    }
    return { downloadId, filename, bytes };
  }

  async function exportPdf(scope) {
    await verifyDocument(api, scope);
    const file = await withDebugger(api, scope, async ({ send }) => {
      await verifyDocument(api, scope);
      const { stream } = await send('Page.printToPDF', { printBackground: true, transferMode: 'ReturnAsStream' });
      if (!stream) throw new Error('Chrome did not produce a printable PDF stream.');
      const chunks = [];
      let bytes = 0;
      try {
        for (;;) {
          await verifyDocument(api, scope);
          const { data, base64Encoded, eof } = await send('IO.read', { handle: stream, size: readSize });
          const part = base64Encoded
            ? Uint8Array.from(atob(data), (character) => character.charCodeAt(0)) : new TextEncoder().encode(data);
          bytes = append(chunks, part, bytes);
          if (eof) break;
          if (!part.length) throw new Error('Chrome returned an empty PDF stream chunk.');
        }
      } finally {
        try { await send('IO.close', { handle: stream }); } catch {}
      }
      return { chunks, bytes };
    });
    return save(scope, file, 'ainsep-page.pdf', 'application/pdf');
  }

  async function download(scope) {
    const url = checkedDestination(scope.url, scope.origin);
    await verifyDocument(api, { ...scope, getFrames });
    const timeout = AbortSignal.timeout(30_000);
    const signal = scope.signal ? AbortSignal.any([scope.signal, timeout]) : timeout;
    let response;
    try {
      response = await fetcher(url.href, {
        method: 'GET', credentials: 'include', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new Error('The exact download URL could not be fetched. Redirects require separate approval.', { cause: error });
    }
    if (response.redirected || response.url !== url.href || !response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('The approved URL did not return a downloadable file.');
    }
    const file = await readResponse(response, signal);
    signal.throwIfAborted();
    return save(scope, file, downloadName(url), 'application/octet-stream');
  }

  return { exportPdf, download };
}
