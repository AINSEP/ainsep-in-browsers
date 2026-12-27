import { encodedSize, maxInlineBytes } from './bounded-text.js';

// Keep recent history on a busy page while bounding the memory a long-shared tab can hold.
export const maxEntries = 10_000;
export const maxLogReplyBytes = maxInlineBytes;
// Default to a recent slice so routine reads fit alongside other tool results. offset reads the older ones.
const defaultLimit = 500;
const stoppedMessage = 'Console and network tracking stopped for this tab. Call the tool again to restart it.';

// Console messages and network requests recorded for one tab, with the origin of the page that made each.
export function createActivity(startedAt) {
  return {
    startedAt,
    console: { entries: [], discarded: 0 },
    network: { entries: [], discarded: 0 },
  };
}

export function append(buffer, entry) {
  buffer.entries.push(entry);
  if (buffer.entries.length > maxEntries) {
    buffer.entries.shift();
    buffer.discarded++;
  }
}

/** @param {{pattern?: string, onlyErrors?: boolean, source?: string}} options */
export function consoleFilter({ pattern, onlyErrors, source = 'page' }) {
  // The protocol validated the pattern. Matching ignores case like the DevTools console filter.
  const expression = pattern && new RegExp(pattern, 'i');
  return (entry) =>
    matchesSource(entry.source, source) &&
    (!onlyErrors || entry.level === 'error') &&
    (!expression || expression.test(entry.text));
}

function matchesSource(entrySource, source) {
  if (source === 'all') return true;
  return source === 'service_worker' ? entrySource === source : entrySource !== 'service_worker';
}

function entryFilter(query) {
  const { kind, urlPattern, after } = query;
  if (kind === 'network') return (entry) => !urlPattern || entry.url.includes(urlPattern);
  const matches = consoleFilter(query);
  return (entry) => (after === undefined || entry.sequence > after) && matches(entry);
}

function projectEntry(source, { detail, cursor }) {
  const entry = { ...source };
  // Keep the matching origin and internal exception bookkeeping out of the reply.
  delete entry.origin;
  delete entry.exceptionSource;
  if (!detail) delete entry.details;
  if (!cursor) {
    delete entry.sequence;
    if (entry.source !== 'logpoint') delete entry.source;
  }
  return entry;
}

// A cursor read walks forward from its cursor. Every other read walks back from the newest entry.
function readsForward({ cursor, after }) {
  return Boolean(cursor) && after !== undefined;
}

function visibleEntries(matches, query) {
  const { limit, detail, cursor, offset } = query;
  const entries = [];
  let bytes = 0;
  const forward = readsForward(query);
  const ordered = forward ? matches : matches.toReversed();
  for (const source of ordered.slice(offset)) {
    if (entries.length >= limit) break;
    const entry = projectEntry(source, { detail, cursor });
    bytes += encodedSize(entry);
    // One longer entry is still returned alone. The caller stores that reply as an artifact.
    if (bytes > maxLogReplyBytes && entries.length) break;
    entries.push(entry);
  }
  return forward ? entries : entries.reverse();
}

export function trackingResult(activity) {
  return { tracking: true, startedAt: activity.startedAt };
}

export function readActivity(activity, query) {
  if (!activity) throw new Error(stoppedMessage);
  const { kind, limit = defaultLimit, offset = 0, clear } = query;
  const buffer = activity[kind];
  // The whole tab is read, including what its embedded documents and earlier sites logged.
  const matches = buffer.entries.filter(entryFilter(query));
  const entries = visibleEntries(matches, { ...query, limit, offset });
  const { discarded } = buffer;
  if (clear) {
    buffer.entries = [];
    buffer.discarded = 0;
  }
  const end = offset + entries.length;
  const truncated = end < matches.length;
  return {
    ...trackingResult(activity),
    entries,
    total: matches.length,
    truncated,
    // A forward cursor read continues from its cursor, and cleared entries cannot be paged.
    ...(truncated && !clear && !readsForward(query) && { nextOffset: end }),
    ...(discarded && { discarded }),
  };
}
