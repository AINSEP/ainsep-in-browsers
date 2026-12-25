import { acquireDebugger } from './debugger-lease.js';

function defaults(options = {}) {
  const {
    protocol = 'ctap2',
    transport = protocol === 'ctap2' ? 'internal' : 'usb',
    residentKey = false,
    userVerification = false,
    automaticPresence = true,
    verified = userVerification,
  } = options;
  const device = { protocol, transport, residentKey, userVerification, automaticPresence, verified };
  validateDevice(device);
  return device;
}

function validateDevice({ protocol, residentKey, userVerification, verified }) {
  if (protocol === 'u2f' && (residentKey || userVerification))
    throw new Error('U2F virtual devices do not support resident credentials or user verification.');
  if (verified && !userVerification) throw new Error('Create a device with user verification to mark it verified.');
}

function browserOptions({ protocol, transport, residentKey, userVerification, automaticPresence, verified }) {
  return {
    protocol,
    transport,
    hasResidentKey: residentKey,
    hasUserVerification: userVerification,
    automaticPresenceSimulation: automaticPresence,
    isUserVerified: verified,
  };
}

async function deviceStatus(send, { id, authenticatorId, options }) {
  // The debugger returns test credential material. Only its count crosses the adapter boundary.
  const { credentials } = await send('WebAuthn.getCredentials', { authenticatorId });
  return { authenticatorId: id, virtual: true, ...options, credentialCount: credentials.length };
}

const configurable = {
  automaticPresence: (send, authenticatorId, enabled) =>
    send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled }),
  verified: (send, authenticatorId, isUserVerified) =>
    send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified }),
};

async function configure(send, device, options) {
  const { authenticatorId, options: previous } = device;
  const next = defaults({ ...previous, ...options });
  const applied = [];
  try {
    for (const key of Object.keys(options)) {
      await configurable[key](send, authenticatorId, next[key]);
      applied.push(key);
    }
  } catch (error) {
    await Promise.allSettled(applied.map((key) => configurable[key](send, authenticatorId, previous[key])));
    throw error;
  }
  device.options = next;
  return deviceStatus(send, device);
}

function deviceRegistry(send, newId) {
  const devices = new Map();
  async function remove(id) {
    const device = devices.get(id);
    if (!device) return false;
    await send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: device.authenticatorId });
    devices.delete(id);
    return true;
  }
  return {
    empty: () => devices.size === 0,
    async create(input) {
      const options = defaults(input);
      const id = newId();
      const { authenticatorId } = await send('WebAuthn.addVirtualAuthenticator', { options: browserOptions(options) });
      const device = { id, authenticatorId, options };
      devices.set(id, device);
      return { authenticatorId: id, virtual: true, ...options, credentialCount: 0 };
    },
    list: () => Promise.all([...devices.values()].map((device) => deviceStatus(send, device))),
    configure(id, options) {
      const device = devices.get(id);
      if (!device) throw new Error('That virtual device is no longer available in this tab share.');
      return configure(send, device, options);
    },
    remove,
    async clear() {
      const results = await Promise.allSettled([...devices.keys()].map(remove));
      return results.filter(({ status }) => status === 'fulfilled').length;
    },
  };
}

function attachDevices(lease, newId) {
  const domain = lease.acquireDomain('WebAuthn');
  const value = deviceRegistry(lease.send, newId);
  return {
    value,
    ready: domain.ready,
    async close() {
      try {
        await value.clear();
        await domain.release();
      } finally {
        await lease.close();
      }
    },
  };
}

export function createChromeAuthenticators(api) {
  const tabs = new Map();
  return {
    current: (tabId) => tabs.get(tabId),
    async open({ tabId, signal, newId }) {
      const lease = await acquireDebugger(api, { tabId, kind: 'webauthn', onClose: () => tabs.delete(tabId) });
      const devices = attachDevices(lease, newId);
      try {
        await devices.ready;
        signal.throwIfAborted();
        tabs.set(tabId, devices.value);
        return {
          value: devices.value,
          dispose() {
            if (tabs.get(tabId) === devices.value) tabs.delete(tabId);
            return devices.close();
          },
        };
      } catch (error) {
        await devices.close().catch(() => {});
        throw error;
      }
    },
  };
}
