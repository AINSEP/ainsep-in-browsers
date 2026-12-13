import { maxMessageBytes } from './tools.js';

const encoder = new TextEncoder();
export const replySizeError = 'The browser result exceeds the companion message size limit.';

export function fitsMessage(message) {
  return encoder.encode(JSON.stringify(message)).length <= maxMessageBytes;
}

export function fitToolReply(message, wrap = (reply) => reply) {
  const fits = (reply) => fitsMessage(wrap(reply));
  if (fits(message)) return message;
  const { result, ...envelope } = message;
  const { entries, omittedEntries = 0, ...summary } = result ?? {};
  if (Array.isArray(entries)) {
    // Keep as many leading receipts as fit while reporting completion and how many receipts were omitted.
    let lower = 0;
    let upper = entries.length;
    const replyAt = (count) => ({
      ...envelope,
      result: { ...summary, entries: entries.slice(0, count), omittedEntries: omittedEntries + entries.length - count },
    });
    while (lower < upper) {
      const middle = Math.ceil((lower + upper) / 2);
      if (fits(replyAt(middle))) lower = middle;
      else upper = middle - 1;
    }
    const reply = replyAt(lower);
    if (fits(reply)) return reply;
  }
  delete envelope.errorDetails;
  return { ...envelope, error: replySizeError };
}
