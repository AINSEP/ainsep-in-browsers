import { encodedSize } from './bounded-text.js';

// Keep recent history on a busy page while bounding the memory a long-shared tab can hold.
export const maxEntries = 1000;
// The companion repeats each result as text and as structured content in one 256 KiB MCP message.
const maxReplyBytes = 64 * 1024;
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

function entryFilter({ kind, pattern, urlPattern, onlyErrors }) {
  if (kind === 'network') return (entry) => !urlPattern || entry.url.includes(urlPattern);
  // The protocol validated the pattern. Matching ignores case like the DevTools console filter.
  const expression = pattern && new RegExp(pattern, 'i');
  return (entry) => (!onlyErrors || entry.level === 'error') && (!expression || expression.test(entry.text));
}

function newestEntries(matches, limit) {
  const entries = [];
  let bytes = 0;
  for (let index = matches.length - 1; index >= 0 && entries.length < limit; index--) {
    const entry = { ...matches[index] };
    // Every match has the origin the caller asked for, so the reply leaves it out.
    delete entry.origin;
    bytes += encodedSize(entry);
    if (bytes > maxReplyBytes) break;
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
  const matches = buffer.entries.filter((entry) => entry.origin === origin && keep(entry));
  const entries = newestEntries(matches, limit);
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
