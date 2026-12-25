import { append, consoleFilter } from './activity-log.js';
import { clip } from './bounded-text.js';
import { redactText, redactUrl } from './network-details.js';

// Keep the same readable message size for retained entries and live notifications.
const maxTextLength = 2000;

export function safeConsoleText(text) {
  return clip(redactText(text), maxTextLength);
}

export function safeConsoleUrl(url) {
  return url.startsWith('https:') || url.startsWith('http:') ? redactUrl(url) : redactText(url);
}

function deliver(subscriber, entry, generation) {
  subscriber.after = entry.sequence;
  if (!subscriber.matches(entry)) return;
  const copy = { ...entry };
  delete copy.origin;
  delete copy.exceptionSource;
  subscriber.emit({ subscriptionId: subscriber.id, generation, sequence: entry.sequence, entry: copy });
}

export function createConsoleFeed(buffer, newId) {
  const generation = newId();
  const subscribers = new Map();
  const incomplete = new WeakSet();
  let sequence = 0;
  function flush() {
    for (const subscriber of subscribers.values()) {
      const initial = buffer.entries[0]?.sequence;
      if (initial > subscriber.after + 1)
        subscriber.emit({
          subscriptionId: subscriber.id,
          generation,
          sequence: initial - 1,
          after: subscriber.after,
          gap: true,
        });
      for (const entry of buffer.entries) {
        if (entry.sequence <= subscriber.after) continue;
        if (incomplete.has(entry)) break;
        deliver(subscriber, entry, generation);
      }
    }
  }
  return {
    cursor(read = undefined) {
      const nextSequence = read?.truncated && read.entries.length ? read.entries.at(-1).sequence : sequence;
      return { generation, nextSequence, ...(nextSequence < sequence && { highWaterMark: sequence }) };
    },
    append(entry, finalize = undefined) {
      Object.assign(entry, { sequence: ++sequence, source: entry.source ?? 'page' });
      if (finalize) incomplete.add(entry);
      append(buffer, entry);
      if (finalize)
        void finalize.then(() => {
          incomplete.delete(entry);
          flush();
        });
      flush();
      return entry;
    },
    subscribe({ id = newId(), after = sequence, emit, ...filters }) {
      subscribers.set(id, { id, after: Math.min(after, sequence), emit, matches: consoleFilter(filters) });
      flush();
      return { subscriptionId: id, generation, nextSequence: sequence, tracking: true };
    },
    unsubscribe: (id) => subscribers.delete(id),
  };
}
