import { append, consoleFilter, maxLogReplyBytes } from './activity-log.js';
import { fitEncoded } from './bounded-text.js';
import { redactText, redactUrl } from './network-details.js';

export function safeConsoleText(text) {
  return redactText(text);
}

export function safeConsoleUrl(url) {
  return url.startsWith('https:') || url.startsWith('http:') ? redactUrl(url) : redactText(url);
}

// A live event is one native message. A longer value is cut here and read whole with the after cursor.
function fitLive(value) {
  const { text, truncated } = fitEncoded(value, maxLogReplyBytes);
  return truncated ? `${text}…` : text;
}

function deliver(subscriber, entry, generation) {
  subscriber.after = entry.sequence;
  if (!subscriber.matches(entry)) return;
  const copy = { ...entry };
  delete copy.origin;
  delete copy.exceptionSource;
  copy.text = fitLive(copy.text);
  if (copy.url) copy.url = fitLive(copy.url);
  subscriber.emit({ subscriptionId: subscriber.id, generation, sequence: entry.sequence, entry: copy });
}

function gap(subscriber, sequence, generation) {
  const { id: subscriptionId, after } = subscriber;
  subscriber.after = sequence;
  subscriber.emit({ subscriptionId, generation, sequence, after, gap: true });
}

function flushSubscriber(subscriber, { entries, sequence, generation }, incomplete) {
  for (const entry of entries) {
    if (entry.sequence <= subscriber.after) continue;
    if (entry.sequence > subscriber.after + 1) gap(subscriber, entry.sequence - 1, generation);
    if (incomplete.has(entry)) return;
    deliver(subscriber, entry, generation);
  }
  if (sequence > subscriber.after) gap(subscriber, sequence, generation);
}

export function createConsoleFeed(buffer, newId) {
  const generation = newId();
  const subscribers = new Map();
  const incomplete = new WeakSet();
  let sequence = 0;
  let lastGap;
  function flush() {
    for (const subscriber of subscribers.values())
      flushSubscriber(subscriber, { entries: buffer.entries, sequence, generation }, incomplete);
  }
  return {
    cursor(read = undefined) {
      const nextSequence = read?.truncated && read.entries.length ? read.entries.at(-1).sequence : sequence;
      return {
        generation,
        nextSequence,
        ...(nextSequence < sequence && { highWaterMark: sequence }),
        ...(lastGap && { lastGap }),
      };
    },
    skip(count) {
      lastGap = { after: sequence, sequence: sequence + count };
      sequence += count;
      flush();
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
