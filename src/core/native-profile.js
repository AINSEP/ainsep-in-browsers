import { validateProfileAlias } from '../protocol/profile.js';

/** @param {{ afterReply?: import('./reply-effect.js').AfterReply }} [options] */
export function saveCompanionProfile(ports, value, options = {}) {
  const { afterReply } = options;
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
      state.profileFailure = undefined;
      const reconnecting = changed && state.enabled;
      if (reconnecting) {
        const fallback = { previous: previousProfile, failed: alias };
        deferReconnect(connection, { waitUntil, afterReply, fallback });
      }
      return { previousProfile, profile: alias, saved: true, reconnecting, connectionWillClose: reconnecting };
    });
}

function deferReconnect(connection, { waitUntil, afterReply, fallback }) {
  const { promise, resolve } = Promise.withResolvers();
  waitUntil(promise);
  afterReply(() => {
    connection.reconnect(fallback);
    resolve(undefined);
  });
}
