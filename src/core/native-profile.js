import { validateProfileAlias } from '../protocol/profile.js';

export function saveCompanionProfile(ports, value, { afterReply } = {}) {
  return ports.native.setProfile(value, afterReply);
}

export function createProfileChange({ storage, profileKey, state, connection, profile, onChange, deadline }, change) {
  async function write(alias) {
    await deadline(storage.set({ [profileKey]: alias }), 'Companion profile storage did not respond.');
    onChange();
  }

  return (value, afterReply = (effect) => effect()) =>
    change(async (waitUntil) => {
      const alias = validateProfileAlias(value);
      const previousProfile = await profile();
      const changed = alias !== previousProfile;
      if (changed) await write(alias);
      const reconnecting = changed && state.enabled;
      if (reconnecting) deferReconnect(connection, { waitUntil, afterReply });
      return { previousProfile, profile: alias, saved: true, reconnecting, connectionWillClose: reconnecting };
    });
}

function deferReconnect(connection, { waitUntil, afterReply }) {
  const { promise, resolve } = Promise.withResolvers();
  waitUntil(promise);
  afterReply(() => {
    connection.reconnect();
    resolve(undefined);
  });
}
