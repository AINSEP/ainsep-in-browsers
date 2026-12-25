const disconnected = 'Disconnected';

// A mistyped profile would leave agents with no companion and nothing to reconnect them, so the last profile that
// worked comes back. A profile that never completed a handshake is not restored: first-time setup may save a
// profile before its companion is installed.
export function createProfileRollback({ restore, report, retry, show }) {
  const verified = new Set();
  let pending;

  return {
    arm({ previous, failed }) {
      pending = verified.has(previous) ? { previous, failed } : undefined;
    },
    confirm(alias) {
      verified.add(alias);
      pending = undefined;
    },
    cancel() {
      pending = undefined;
    },
    take() {
      const fallback = pending;
      pending = undefined;
      return fallback;
    },
    async revert({ previous, failed }, { open, isStale }) {
      const restored = await restore(previous).then(
        () => true,
        () => false,
      );
      if (isStale()) return;
      if (!restored) {
        retry.schedule(disconnected);
        return show(disconnected);
      }
      report(failed);
      void open();
    },
  };
}
