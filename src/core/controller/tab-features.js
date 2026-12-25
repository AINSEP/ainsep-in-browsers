/**
 * Owns the resources of a single grant. A replacement waits for pending startup and teardown
 * before opening a resource in an adapter that addresses its handles by tab ID.
 *
 * @param {AbortSignal} grant
 * @param {Promise<void>} [previous]
 */
export function createTabFeatures(grant, previous) {
  const entries = new Set();
  const named = new Map();

  function track(dispose, signal) {
    const entry = { stop };
    let closing;
    function stop() {
      if (closing) return closing;
      const { promise, resolve } = Promise.withResolvers();
      closing = promise;
      signal.removeEventListener('abort', stop);
      settleDisposal(dispose).then(() => {
        entries.delete(entry);
        resolve();
      });
      return closing;
    }
    entries.add(entry);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) void stop();
    return stop;
  }

  function register(dispose, lifetime = grant) {
    return track(dispose, AbortSignal.any([grant, lifetime]));
  }

  async function start(key, options) {
    const { signal, lifetime = grant } = options;
    const active = AbortSignal.any([grant, lifetime]);
    await previous;
    let entry = named.get(key);
    while (entry?.signal.aborted) {
      await entry.stop();
      entry = named.get(key);
    }
    signal?.throwIfAborted();
    active.throwIfAborted();
    if (!entry) return openFeature({ named, track, key }, options, active);
    const value = await entry.ready;
    signal?.throwIfAborted();
    active.throwIfAborted();
    return value;
  }

  return {
    register,
    start,
    stop: (key) => named.get(key)?.stop(),
    async drain() {
      await Promise.all([previous, ...[...entries].map(({ stop }) => stop())]);
    },
  };
}

async function settleDisposal(dispose) {
  try {
    await dispose();
  } catch {
    // A failed cleanup must leave the registry free to serve the next grant.
  }
}

function openFeature({ named, track, key }, { create, signal }, lifetime) {
  const controller = new AbortController();
  const active = AbortSignal.any([lifetime, controller.signal]);
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const opened = Promise.withResolvers();
  const stop = track(async () => {
    controller.abort();
    const handle = await opened.promise;
    try {
      await handle?.dispose();
    } finally {
      if (named.get(key) === entry) named.delete(key);
    }
  }, active);
  const entry = {
    signal: active,
    stop,
    ready: finishOpening(create, { active, opened, stop }, () => signal?.removeEventListener('abort', cancel)),
  };
  named.set(key, entry);
  return entry.ready;
}

async function finishOpening(create, { active, opened, stop }, detach) {
  try {
    // Publish the pending entry before invoking the adapter, even if its startup is synchronous.
    await Promise.resolve();
    active.throwIfAborted();
    const handle = await create(active);
    opened.resolve(handle);
    active.throwIfAborted();
    return handle.value;
  } catch (error) {
    opened.resolve(undefined);
    await stop();
    throw error;
  } finally {
    detach();
  }
}
