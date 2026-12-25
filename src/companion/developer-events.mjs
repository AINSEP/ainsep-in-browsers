// A write that raised backpressure already accepted its frame. Subsequent events are recoverable by cursor.
export function developerEventWriter(stream, write) {
  const gaps = new Map();
  function push(event) {
    if (stream.destroyed) return;
    if (!stream.writableNeedDrain) {
      write(event);
      return;
    }
    const { type, tabId, generation, sequence, subscriptionId, endpoint } = event;
    const earlier = gaps.get(subscriptionId);
    gaps.set(subscriptionId, {
      type,
      tabId,
      generation,
      sequence,
      subscriptionId,
      endpoint,
      gap: true,
      after: earlier?.after ?? event.after ?? sequence - 1,
    });
  }
  function flush() {
    for (const [key, gap] of gaps) {
      if (stream.writableNeedDrain || stream.destroyed) return;
      gaps.delete(key);
      write(gap);
    }
  }
  stream.on('drain', flush);
  stream.once('close', () => {
    stream.off('drain', flush);
    gaps.clear();
  });
  return push;
}
