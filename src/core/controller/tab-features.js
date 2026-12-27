export const pointerHoldFeature = 'pointerHold';

export function pointerHoldDisposer(state) {
  return state?.developer?.features.disposer(pointerHoldFeature);
}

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
      const { promise, resolve } = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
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

  /** @param {() => unknown} dispose */
  function register(dispose, lifetime = grant) {
    return track(dispose, AbortSignal.any([grant, lifetime]));
  }

  return {
    register,
    start: startFeature.bind(null, { grant, previous, named, track }),
    async get(key) {
      await previous;
      grant.throwIfAborted();
      const entry = named.get(key);
      if (!entry || entry.signal.aborted) return undefined;
      const value = await entry.ready;
      grant.throwIfAborted();
      return entry.signal.aborted ? undefined : value;
    },
    disposer: (key) => named.get(key)?.stop,
    async drain() {
      await Promise.all([previous, ...[...entries].map(({ stop }) => stop())]);
    },
  };
}

/**
 * @template T
 * @param {{grant: AbortSignal, previous?: Promise<void>, named: Map, track: Function}} registry
 * @param {string | symbol} key
 * @param {{ signal?: AbortSignal, lifetime?: AbortSignal, reuse?: () => boolean,
 *   create: (signal: AbortSignal) => Promise<{ value: T, dispose: () => unknown }> }} options
 * @returns {Promise<T>}
 */
async function startFeature({ grant, previous, named, track }, key, options) {
  const { signal, lifetime = grant, reuse = () => true } = options;
  const active = AbortSignal.any([grant, lifetime]);
  await previous;
  while (true) {
    signal?.throwIfAborted();
    active.throwIfAborted();
    const entry = named.get(key);
    if (!entry) return openFeature({ named, track, key }, options, active);
    if (!entry.signal.aborted) {
      const value = await entry.ready;
      signal?.throwIfAborted();
      active.throwIfAborted();
      if (!entry.signal.aborted && reuse()) return value;
    }
    await entry.stop();
  }
}

async function settleDisposal(dispose) {
  try {
    await dispose();
  } catch {
    // A failed cleanup must leave the registry free to serve the next grant.
  }
}

/**
 * @param {{named: Map, track: Function, key: string | symbol}} slot
 * @param {{ create: Function, signal?: AbortSignal }} options
 * @param {AbortSignal} lifetime
 */
function openFeature({ named, track, key }, { create, signal }, lifetime) {
  const controller = new AbortController();
  const active = AbortSignal.any([lifetime, controller.signal]);
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const opened = /** @type {PromiseWithResolvers<{value: unknown, dispose: () => unknown}>} */ (
    Promise.withResolvers()
  );
  const stop = track(async () => {
    controller.abort();
    const handle = await opened.promise;
    try {
      await handle?.dispose();
    } finally {
      // A successor can only open after this slot has finished closing.
      named.delete(key);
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
