import { withReadDeadline } from '../browser-deadline.js';
import { attributeStartedDownload } from '../started-download.js';
import { requireSharedTab } from './sessions.js';

export function createDownloadObservation({ files, tabs, now, newId }, { tabId, origin, destination }) {
  if (!files.findStartedDownloads || !files.onStartedDownload) return undefined;
  const { downloadWatches } = tabs.get(tabId);
  const observation = { id: newId(), startedAt: now(), origin, destination, initialIds: new Set() };
  downloadWatches.set(observation.id, observation);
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
    const ids = new Set(candidates.map(({ item }) => item.id));
    for (const id of observation.initialIds) {
      if (!ids.has(id)) candidates.push({ item: { id }, attribution: 'observed', uncertain: true });
    }
    return candidates;
  }
  return { collect, matched };
}

async function downloadCandidates(context, observation, signal) {
  const { files } = context;
  const { collect, matched } = pendingCandidates(context, observation);
  let event = Promise.withResolvers();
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
      if (candidates.length) return candidates;
      await event.promise;
      event = Promise.withResolvers();
    }
  } finally {
    unsubscribe();
    signal.removeEventListener('abort', stop);
  }
}

function downloadCandidate({ item, attribution }) {
  const { id: downloadId, filename, state } = item;
  return { downloadId, filename, state, attribution };
}

function startReceipt(matches) {
  const candidates = matches.map(downloadCandidate);
  if (matches.length === 1) {
    const [download] = candidates;
    return { ...download, ...(matches[0].uncertain && { uncertain: true }) };
  }
  return { candidates, downloadIds: candidates.map(({ downloadId }) => downloadId), uncertain: true };
}

export async function waitForStartedDownload(context, owner, { input, signal, deadline }) {
  const { tabId, watchId, until } = input;
  const state = requireSharedTab(context, owner, tabId);
  const observation = state.downloadWatches.get(watchId);
  if (!observation) throw new Error('Use a downloadWatchId from a click in this shared tab.');
  const grant = state.developer.lifetime.signal;
  const active = signal ? AbortSignal.any([grant, signal]) : grant;
  const timeout = new Error('The download did not start before the wait ended.');
  try {
    const matches = await withReadDeadline(context, { deadline, signal: active, timeout }, (signal) =>
      downloadCandidates(context, observation, signal),
    );
    grant.throwIfAborted();
    for (const { item } of matches) state.downloadIds.add(item.id);
    return { tabId, until, conditionMet: true, download: startReceipt(matches) };
  } catch (error) {
    if (error !== timeout) throw error;
    return { tabId, until, conditionMet: false, timedOut: true };
  }
}
