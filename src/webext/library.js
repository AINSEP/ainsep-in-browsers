import { redactText } from '../core/network-details.js';
import { safeUrl } from '../core/urls.js';

// The browser search API represents maxResults as an integer in its native binding.
const maxNativeResults = 0x7fffffff;
const defaultCount = 25; // A single response is one browse-sized page of results.

function displayUrl(value) {
  const shared = safeUrl(value);
  if (shared) return redactText(shared);
  try {
    const url = new URL(value);
    if (['javascript:', 'data:'].includes(url.protocol)) return url.protocol;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return redactText(url.href);
  } catch {
    return '';
  }
}

function lastTime(entry) {
  return Number.isFinite(entry.lastVisitTime) ? entry.lastVisitTime : 0;
}

function order({ time, key }) {
  return (left, right) => {
    const delta = time(right) - time(left);
    if (delta) return delta;
    const a = key(left);
    const b = key(right);
    return a < b ? -1 : Number(a > b);
  };
}

function uniqueHistory(entries) {
  const ordered = entries
    .filter(({ url }) => typeof url === 'string')
    .sort(
      order({
        time: lastTime,
        key: ({ id, url }) => url + '\0' + id,
      }),
    );
  const unique = new Map();
  for (const entry of ordered) {
    const key = entry.id ?? entry.url;
    if (!unique.has(key)) unique.set(key, entry);
  }
  return [...unique.values()];
}

async function searchHistory(history, { query, startTime = 0, endTime, needed }) {
  const input = { text: query, startTime, ...(endTime !== undefined && { endTime }) };
  let maxResults = Math.min(maxNativeResults, needed);
  while (true) {
    const records = await history.search({ ...input, maxResults });
    const sorted = uniqueHistory(records);
    if (records.length < maxResults || maxResults === maxNativeResults) return sorted;
    // Native search sorts by date. Continue through ties before choosing a deterministic reply boundary.
    if (sorted.length >= needed && lastTime(sorted[needed - 1]) > lastTime(records.at(-1))) return sorted;
    maxResults = Math.min(maxNativeResults, maxResults * 2);
  }
}

function bookmarkNodes(tree) {
  const nodes = [];
  const pending = [...tree].reverse();
  while (pending.length) {
    const node = pending.pop();
    nodes.push(node);
    if (node.children) pending.push(...node.children.toReversed());
  }
  return nodes;
}

function createdTime(entry) {
  return Number.isFinite(entry.dateAdded) ? entry.dateAdded : 0;
}

function ascendingId({ id, url }) {
  return String(id) + '\0' + url;
}

async function bookmarkEntries(bookmarks, query) {
  const nodes = query ? await bookmarks.search(query) : bookmarkNodes(await bookmarks.getTree());
  return nodes.filter(({ url }) => typeof url === 'string').sort(order({ time: createdTime, key: ascendingId }));
}

function common({ title, url }) {
  return { title: redactText(title || ''), url: displayUrl(url) };
}

function historyEntry(entry) {
  const { lastVisitTime, visitCount } = entry;
  return {
    ...common(entry),
    ...(Number.isFinite(lastVisitTime) && { lastVisitTime }),
    ...(Number.isSafeInteger(visitCount) && { visitCount }),
  };
}

function bookmarkEntry(entry, folders) {
  const { id: bookmarkId, parentId, dateAdded } = entry;
  const folder = folders.get(parentId);
  return {
    ...common(entry),
    bookmarkId,
    parentId,
    ...(folder && { folder }),
    ...(Number.isFinite(dateAdded) && { dateAdded }),
  };
}

async function bookmarkPage(bookmarks, selected) {
  const parentIds = [...new Set(selected.map(({ parentId }) => parentId).filter(Boolean))];
  const folders = new Map();
  if (parentIds.length) {
    const parents = await bookmarks.get(parentIds).catch(() => []);
    for (const { id, title } of parents) folders.set(id, redactText(title || ''));
  }
  return selected.map((entry) => bookmarkEntry(entry, folders));
}

export function createLibrary(api) {
  return {
    async search({ action, query, startTime, endTime, offset = 0, count = defaultCount }) {
      const end = offset + count;
      const history = action === 'search_history';
      const records = history
        ? await searchHistory(api.history, { query, startTime, endTime, needed: end + 1 })
        : await bookmarkEntries(api.bookmarks, query);
      const selected = records.slice(offset, end);
      const entries = history ? selected.map(historyEntry) : await bookmarkPage(api.bookmarks, selected);
      return { action, entries, offset, ...(end < records.length && { nextOffset: end }), untrustedPageContent: true };
    },
  };
}
