import { metadataNetworkSettings } from './debugger-domains.js';
import { acquireDebugger } from './debugger-lease.js';

const prefix = 'Emulation.';
const defaultScale = 1; // An omitted device scale preserves CSS-size screenshot output.
const defaultAccuracy = 1; // CDP requires an accuracy in meters to expose the supplied location.
const defaultCpu = 1; // A CPU throttling rate of one restores native execution speed.
const noThroughputLimit = -1; // CDP uses a negative throughput for an unthrottled connection.

function viewport(send, settings) {
  if (!settings) return send(prefix + 'clearDeviceMetricsOverride');
  const { width, height, deviceScaleFactor = defaultScale, mobile = false, orientation } = settings;
  // CDP uses degrees clockwise from portrait for primary screen orientations.
  const screenOrientation =
    orientation === 'landscape' ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 };
  return send(prefix + 'setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile, screenOrientation });
}

function touch(send, settings) {
  const { enabled = false, maxTouchPoints } = settings ?? {};
  return send(prefix + 'setTouchEmulationEnabled', { enabled, ...(enabled && maxTouchPoints && { maxTouchPoints }) });
}

function geolocation(send, settings) {
  if (!settings) return send(prefix + 'clearGeolocationOverride');
  return send(prefix + 'setGeolocationOverride', { accuracy: defaultAccuracy, ...settings });
}

function locale(send, value) {
  // Chrome's ICU locale identifiers use underscores. Intl validates and canonicalizes the BCP 47 input.
  const locale = value ? Intl.getCanonicalLocales(value)[0].replaceAll('-', '_') : '';
  return send(prefix + 'setLocaleOverride', { locale });
}

const commands = {
  viewport,
  touch,
  geolocation,
  locale,
  timezone: (send, timezoneId = '') => send(prefix + 'setTimezoneOverride', { timezoneId }),
  media: (send, { type: media = '', features = [] } = {}) => send(prefix + 'setEmulatedMedia', { media, features }),
  cpuSlowdown: (send, rate = defaultCpu) => send(prefix + 'setCPUThrottlingRate', { rate }),
};

function networkParameters(settings) {
  const { offline = false, latencyMs: latency = 0, downloadBytesPerSecond, uploadBytesPerSecond } = settings ?? {};
  return {
    offline,
    latency,
    downloadThroughput: downloadBytesPerSecond ?? noThroughputLimit,
    uploadThroughput: uploadBytesPerSecond ?? noThroughputLimit,
  };
}

function unknownMethod(error) {
  // CDP JSON-RPC code and Chrome's extension error text for unsupported methods on earlier versions.
  return error?.code === -32601 || /wasn't found|method not found|unknown method/i.test(error?.message);
}

function networkConditions(lease) {
  const { send } = lease;
  let domain;
  let legacy = false;
  async function enable() {
    const opening = (domain ??= lease.acquireDomain('Network', metadataNetworkSettings));
    try {
      await opening.ready;
    } catch (error) {
      domain = undefined;
      await opening.release();
      throw error;
    }
  }
  async function modern(state, settings) {
    const rules = settings ? [{ urlPattern: '', ...state }] : [];
    await send('Network.emulateNetworkConditionsByRule', { offline: state.offline, matchedNetworkConditions: rules });
    try {
      await send('Network.overrideNetworkState', state);
    } catch (error) {
      if (unknownMethod(error))
        await send('Network.emulateNetworkConditionsByRule', { offline: false, matchedNetworkConditions: [] });
      throw error;
    }
  }
  async function apply(settings) {
    const state = networkParameters(settings);
    if (!domain && !settings) return;
    await enable();
    if (!legacy) {
      try {
        await modern(state, settings);
      } catch (error) {
        if (!unknownMethod(error)) throw error;
        legacy = true;
      }
    }
    if (legacy) await send('Network.emulateNetworkConditions', state);
    if (!settings) {
      await domain.release();
      domain = undefined;
    }
  }
  return apply;
}

function summary(settings) {
  const applied = Object.keys(settings);
  return { active: applied.length > 0, applied, ...settings, reloadRecommended: applied.includes('locale') };
}

async function revert(apply, previous, sections) {
  const errors = [];
  for (const section of sections.toReversed()) {
    try {
      await apply(section, previous[section]);
    } catch {
      errors.push(section);
    }
  }
  return errors;
}

function emulationState(lease) {
  const network = networkConditions(lease);
  const apply = (section, setting) =>
    section === 'network' ? network(setting) : commands[section](lease.send, setting);
  let settings = {};
  let queue = Promise.resolve();
  async function set(changes, signal) {
    const attempted = [];
    try {
      for (const [section, value] of Object.entries(changes)) {
        signal?.throwIfAborted();
        attempted.push(section);
        await apply(section, value);
      }
      signal?.throwIfAborted();
    } catch (error) {
      const rollbackFailed = await revert(apply, settings, attempted);
      signal?.throwIfAborted();
      return {
        ...summary(settings),
        failures: [{ section: attempted.at(-1), message: String(error?.message ?? error) }],
        ...(rollbackFailed.length && { rollbackFailed }),
      };
    }
    settings = Object.fromEntries(
      Object.entries({ ...settings, ...changes }).filter(([, value]) => value !== undefined),
    );
    return summary(settings);
  }
  return {
    set(changes, signal) {
      const result = queue.then(() => set(changes, signal));
      queue = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    status: () => summary(settings),
    cleanup: () => queue.then(() => revert(apply, {}, Object.keys(settings))),
  };
}

export function createChromeEmulation(api) {
  const tabs = new Map();
  return {
    current: (tabId) => tabs.get(tabId),
    async open({ tabId, signal }) {
      const lease = await acquireDebugger(api, { tabId, kind: 'emulation', onClose: () => tabs.delete(tabId) });
      try {
        signal.throwIfAborted();
      } catch (error) {
        await lease.close();
        throw error;
      }
      const value = emulationState(lease);
      tabs.set(tabId, value);
      return {
        value,
        async dispose() {
          if (tabs.get(tabId) === value) tabs.delete(tabId);
          try {
            await value.cleanup();
          } finally {
            await lease.close();
          }
        },
      };
    },
  };
}
