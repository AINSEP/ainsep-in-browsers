import { encodedSize } from './bounded-text.js';

// Keep recent history on a busy page while bounding the memory a long-shared tab can hold.
export const maxEntries = 1000;
// The companion repeats each result as text and as structured content in one 256 KiB MCP message.
export const maxLogReplyBytes = 64 * 1024;
// Default to a recent slice so routine reads fit alongside other tool results.
const defaultLimit = 100;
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

/** @param {{pattern?: string, onlyErrors?: boolean}} options */
export function consoleFilter({ pattern, onlyErrors }) {
  // The protocol validated the pattern. Matching ignores case like the DevTools console filter.
  const expression = pattern && new RegExp(pattern, 'i');
  return (entry) => (!onlyErrors || entry.level === 'error') && (!expression || expression.test(entry.text));
}

function entryFilter(query) {
  const { kind, urlPattern, after } = query;
  if (kind === 'network') return (entry) => !urlPattern || entry.url.includes(urlPattern);
  const matches = consoleFilter(query);
  return (entry) => (after === undefined || entry.sequence > after) && matches(entry);
}

function newestEntries(matches, { limit, detail, cursor }) {
  const entries = [];
  let bytes = 0;
  for (let index = matches.length - 1; index >= 0 && entries.length < limit; index--) {
    const entry = { ...matches[index] };
    // Keep the matching origin and internal exception bookkeeping out of the reply.
    delete entry.origin;
    delete entry.exceptionSource;
    if (!detail) delete entry.details;
    if (!cursor) {
      delete entry.sequence;
      if (entry.source !== 'logpoint') delete entry.source;
    }
    bytes += encodedSize(entry);
    if (bytes > maxLogReplyBytes) break;
    entries.push(entry);
  }
  return entries.reverse();
}

export function trackingResult(activity) {
  return { tracking: true, startedAt: activity.startedAt };
}

export function readActivity(activity, query) {
  if (!activity) throw new Error(stoppedMessage);
  const { origin, kind, limit = defaultLimit, clear } = query;
  const buffer = activity[kind];
  const keep = entryFilter(query);
  // Detailed network reads cover the tracked tab, including its embedded documents.
  const tabWide = query.cursor || (kind === 'network' && query.detail);
  const matches = buffer.entries.filter((entry) => (tabWide || entry.origin === origin) && keep(entry));
  const entries = newestEntries(matches, { limit, detail: query.detail, cursor: query.cursor });
  const { discarded } = buffer;
  if (clear) {
    buffer.entries = [];
    buffer.discarded = 0;
  }
  return {
    ...trackingResult(activity),
    entries,
    total: matches.length,
    truncated: entries.length < matches.length,
    ...(discarded && { discarded }),
  };
}
