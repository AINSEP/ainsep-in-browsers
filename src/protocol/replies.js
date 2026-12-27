import { maxMessageBytes } from './tools.js';

const encoder = new TextEncoder();
export const replySizeError = 'The browser result exceeds the companion message size limit.';

export function fitsMessage(message) {
  return encoder.encode(JSON.stringify(message)).length <= maxMessageBytes;
}

function pageField(result) {
  if (['search_history', 'search_bookmarks'].includes(result?.action) && Array.isArray(result.entries))
    return 'entries';
  if (result?.action === 'list' && ['cookies', 'local', 'session', 'indexedDB'].includes(result.area)) {
    return ['entries', 'databases', 'stores'].find((key) => Array.isArray(result[key]));
  }
  return undefined;
}

function omissionNote({ area }) {
  const note = 'A record exceeded the companion message size limit.';
  return area ? `${note} Read it with the get action, which returns a long value in pages.` : note;
}

function fitPage(envelope, result, { fits, field }) {
  const { offset, cursor, nextOffset, omittedEntries = 0, [field]: records, ...summary } = result;
  const replyAt = (count) => {
    const skipped = count === 0 && records.length ? 1 : 0;
    const at = offset + count + skipped;
    const hasMore = count + skipped < records.length || cursor !== undefined || nextOffset !== undefined;
    const continuation = summary.area ? { cursor: String(at) } : { nextOffset: at };
    const omitted = omittedEntries + skipped;
    return {
      ...envelope,
      result: {
        ...summary,
        [field]: records.slice(0, count),
        offset,
        ...(hasMore && continuation),
        ...(omitted && { omittedEntries: omitted, omission: omissionNote(summary) }),
      },
    };
  };
  return fitEntries(records.length, replyAt, fits);
}

function fitEntries(length, replyAt, fits) {
  let lower = 0;
  let upper = length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (fits(replyAt(middle))) lower = middle;
    else upper = middle - 1;
  }
  const reply = replyAt(lower);
  return fits(reply) ? reply : undefined;
}

export function fitToolReply(message, wrap = (reply) => reply) {
  const fits = (reply) => fitsMessage(wrap(reply));
  if (fits(message)) return message;
  const { result, ...envelope } = message;
  const field = pageField(result);
  const page = field && fitPage(envelope, result, { fits, field });
  if (page) return page;
  if (!field) {
    const { entries, omittedEntries = 0, ...summary } = result ?? {};
    if (Array.isArray(entries)) {
      const reply = fitEntries(
        entries.length,
        (count) => ({
          ...envelope,
          result: {
            ...summary,
            entries: entries.slice(0, count),
            omittedEntries: omittedEntries + entries.length - count,
          },
        }),
        fits,
      );
      if (reply) return reply;
    }
  }
  delete envelope.errorDetails;
  return { ...envelope, error: replySizeError };
}
