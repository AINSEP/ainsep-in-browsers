import { withReadDeadline } from '../browser-deadline.js';
import { attributeStartedDownload } from '../started-download.js';
import { requireSharedTab } from './sessions.js';

// Keep enough recent receipts for delayed batches without retaining every click in a long-lived share.
const retainedWatches = 1_000;

export function createDownloadObservation({ files, tabs, now, newId }, { tabId, origin, destination }) {
  if (!files.findStartedDownloads || !files.onStartedDownload) return undefined;
  const { downloadWatches } = tabs.get(tabId);
  const id = newId();
  const observation = {
    id,
    tabId,
    startedAt: now(),
    origin,
    destination,
    initialIds: new Set(),
    discard: () => downloadWatches.delete(id),
  };
  downloadWatches.set(observation.id, observation);
  if (downloadWatches.size > retainedWatches) downloadWatches.delete(downloadWatches.keys().next().value);
  return observation;
}

function pendingCandidates(context, observation) {
  const observed = () => [...context.tabs.values()].flatMap(({ downloadWatches }) => [...downloadWatches.values()]);
  const items = new Map();
  const collect = (item) => items.set(item.id, { ...items.get(item.id), ...item });
  function matched() {
    const all = observed();
    const candidates = [...items.values()].flatMap((item) => {
      const match = attributeStartedDownload(all, observation, item);
      return match ? [{ item, ...match }] : [];
    });
    for (const id of observation.initialIds) {
      if (!items.has(id)) candidates.push({ item: { id }, attribution: 'observed', uncertain: true });
    }
    return candidates;
  }
  return { collect, matched };
}

async function downloadCandidates(files, observation, { collect, matched, signal }) {
  let event = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
  const unsubscribe = files.onStartedDownload((item) => {
    collect(item);
    event.resolve();
  });
  const canceled = Promise.withResolvers();
  const stop = () => {
    event.resolve();
    canceled.resolve([]);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const search = files.findStartedDownloads({ startedAt: observation.startedAt });
    // Subscribe before looking up history, and allow cancellation even if the browser never answers.
    for (const item of await Promise.race([search, canceled.promise])) collect(item);
    for (;;) {
      signal.throwIfAborted();
      const candidates = matched();
      if (candidates.some(attributable)) return candidates;
      await event.promise;
      event = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
    }
  } finally {
    unsubscribe();
    signal.removeEventListener('abort', stop);
  }
}

function downloadCandidate({ item, attribution }) {
  const { id: downloadId, path, filename, mimeType, bytes, complete, state } = item;
  return { downloadId, path, filename, mimeType, bytes, complete, state, attribution };
}

function attributable({ attribution }) {
  return attribution === 'destination' || attribution === 'origin';
}

function startReceipt(matches) {
  const strong = matches.filter(attributable);
  const candidates = matches.map((match) => ({
    ...downloadCandidate(match),
    ...(match.uncertain && { uncertain: true }),
  }));
  if (strong.length === 1) {
    const [match] = strong;
    const download = downloadCandidate(match);
    return { ...download, ...(match.uncertain && { uncertain: true }), ...(matches.length > 1 && { candidates }) };
  }
  const observed = strong.length ? undefined : 'These downloads could not be attributed and may come from another tab.';
  return {
    candidates,
    downloadIds: candidates.map(({ downloadId }) => downloadId),
    uncertain: true,
    ...(observed && { observed }),
  };
}

function waitReceipt({ tabId, until, state }, matches) {
  for (const { item } of matches) state.downloadIds.add(item.id);
  return { tabId, until, conditionMet: true, download: startReceipt(matches) };
}

export async function waitForStartedDownload(context, owner, { input, signal, deadline }) {
  const { tabId, watchId, until } = input;
  const state = requireSharedTab(context, owner, tabId);
  const observation = state.downloadWatches.get(watchId);
  if (!observation) throw new Error('Use a downloadWatchId from a click in this shared tab.');
  const grant = state.developer.lifetime.signal;
  const active = signal ? AbortSignal.any([grant, signal]) : grant;
  const timeout = new Error('The download did not start before the wait ended.');
  const pending = pendingCandidates(context, observation);
  try {
    const matches = await withReadDeadline(context, { deadline, signal: active, timeout }, (signal) =>
      downloadCandidates(context.files, observation, { ...pending, signal }),
    );
    grant.throwIfAborted();
    return waitReceipt({ tabId, until, state }, matches);
  } catch (error) {
    if (error !== timeout) throw error;
    const matches = pending.matched();
    if (matches.length) return waitReceipt({ tabId, until, state }, matches);
    return { tabId, until, conditionMet: false, timedOut: true };
  }
}
