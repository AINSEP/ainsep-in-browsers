export const companionNotInstalled = 'Companion not installed';
export const companionMismatch = 'Companion version mismatch';

const reconnectAlarm = 'ainsep-companion-retry';
const installAlarm = 'ainsep-companion-install-retry';
const olderAlarm = 'ainsep-companion-older-retry';
const newerAlarm = 'ainsep-companion-newer-retry';
// The name restores the sidebar's recovery instructions after the background is suspended.
const recovery = {
  [reconnectAlarm]: { status: 'Disconnected', newerCompanion: false },
  [installAlarm]: { status: companionNotInstalled, newerCompanion: false },
  [olderAlarm]: { status: companionMismatch, newerCompanion: false },
  [newerAlarm]: { status: companionMismatch, newerCompanion: true },
};
const alarmNames = Object.keys(recovery);
// Start at the Chrome alarm minimum. Cap the wait so installing the host never requires a restart.
const delays = [0.5, 1, 2];

function reportAlarmError() {
  console.error('The browser could not manage the companion retry alarm.');
}

export function createNativeRetry(alarms) {
  let pending;

  async function restore() {
    const stored = await Promise.all(alarmNames.map((name) => alarms.get(name)));
    pending = stored.find(Boolean);
    return pending && recovery[pending.name];
  }

  function clear() {
    const previous = pending;
    pending = undefined;
    if (previous) void alarms.clear(previous.name).catch(reportAlarmError);
  }

  function schedule(status, newerCompanion) {
    const name = retryName(status, newerCompanion);
    const next = delays.indexOf(pending?.periodInMinutes) + 1;
    const periodInMinutes = delays[Math.min(next, delays.length - 1)];
    if (pending?.name !== name) clear();
    pending = { name, periodInMinutes };
    // Keep the alarm armed during a retry so suspension mid-handshake doesn't lose the next wake.
    void alarms.create(name, { delayInMinutes: periodInMinutes, periodInMinutes }).catch(reportAlarmError);
  }

  return {
    restore: () => restore().catch(reportAlarmError),
    clear,
    schedule,
    matches: (alarm) => Object.hasOwn(recovery, alarm.name),
    isPending: (alarm) => pending?.name === alarm.name,
  };
}

function retryName(status, newerCompanion) {
  if (status === companionMismatch) return newerCompanion ? newerAlarm : olderAlarm;
  return status === companionNotInstalled ? installAlarm : reconnectAlarm;
}
