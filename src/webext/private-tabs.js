import { tabFile } from '../core/page/tab-file.js';
import { artifactBytes, artifactFile } from '../core/file-export.js';

// One extension message cannot carry a large file, so its bytes cross to and from the tab in parts.
const partBytes = 4 * 1024 * 1024;
// The browser announces a download from a link almost at once.
const downloadStartMs = 30_000;

// Runs the steps of one file in the tab.
function tabSteps(api, tabId) {
  const key = crypto.randomUUID();
  return async (input) => {
    const [entry] = await api.scripting.executeScript({
      target: { tabId },
      func: tabFile,
      args: [{ ...input, key }],
    });
    if (!entry?.result?.ok) throw new Error(entry?.result?.error || 'The private tab could not handle the file.');
    return entry.result;
  };
}

const release = (run) => run({ step: 'release' }).catch(() => {});

async function readInTab(run, url, signal) {
  const head = await run({ step: 'fetch', url });
  if (head.status) return new Response('', { status: head.status });
  const parts = [];
  for (let start = 0; start < head.size; start += partBytes) {
    signal?.throwIfAborted();
    const { data } = await run({ step: 'read', start, end: start + partBytes });
    parts.push(artifactBytes({ data }));
  }
  return new Response(new Blob(parts), { headers: { 'content-type': head.contentType } });
}

/** A fetch that uses the private tab's sign-ins, and never those of the normal profile. */
export function privateFetch(api, tabId, fetcher = fetch) {
  return async (url, /** @type {{signal?: AbortSignal}} */ { signal } = {}) => {
    const run = tabSteps(api, tabId);
    try {
      return await readInTab(run, url, signal);
    } catch {
      signal?.throwIfAborted();
      // The tab cannot read it, for example across sites. A request without any sign-ins is still private.
      const options = /** @type {RequestInit} */ ({
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
      });
      return Object.assign(await fetcher(url, options), { anonymous: true });
    } finally {
      await release(run);
    }
  };
}

// Waits for the browser to announce the download of one link, so the caller gets its ID.
async function startedDownload(href, click, { downloads, setTimer, clearTimer }) {
  const started = Promise.withResolvers();
  const stop = downloads.onCreated((item) => {
    if (item.url === href) started.resolve(item.id);
  });
  const timer = setTimer(() => started.reject(new Error('The download did not start.')), downloadStartMs);
  try {
    await click();
    return await started.promise;
  } finally {
    clearTimer(timer);
    stop();
  }
}

async function putFile(run, chunks) {
  const blob = new Blob(chunks);
  for (let start = 0; start < blob.size; start += partBytes) {
    const bytes = new Uint8Array(await blob.slice(start, start + partBytes).arrayBuffer());
    await run({ step: 'put', data: artifactFile({ chunks: [bytes] }).data });
  }
}

// Extension downloads cannot be made private in every browser, but one that the private tab starts always is.
async function saveInTab(run, { chunks, filename, mimeType }, services) {
  try {
    await putFile(run, chunks);
    const { href } = await run({ step: 'link', mimeType });
    const downloadId = await startedDownload(href, () => run({ step: 'click', filename }), services);
    return { downloadId, revoke: () => release(run) };
  } catch (error) {
    await release(run);
    throw new Error('The private tab could not save this download, so nothing was saved.', { cause: error });
  }
}

/** Returns how to read and save files for a private tab, or undefined for a normal tab. */
export function createPrivateTabs(api, downloads, options = {}) {
  const { fetcher, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = options;
  const services = { downloads, setTimer, clearTimer };
  return async (tabId) => {
    if (!(await api.tabs?.get?.(tabId))?.incognito) return undefined;
    return {
      fetch: privateFetch(api, tabId, fetcher),
      start: (file) => saveInTab(tabSteps(api, tabId), file, services),
    };
  };
}
