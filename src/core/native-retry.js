export const companionNotInstalled = 'Companion not installed';

const reconnectAlarm = 'ainsep-companion-retry';
// The name lets a suspended background restore the install hint without a separate storage write.
const installAlarm = 'ainsep-companion-install-retry';
// Start at the Chrome alarm minimum. Cap the wait so installing the host never requires a restart.
const delays = [0.5, 1, 2];

function reportAlarmError() {
  console.error('The browser could not manage the companion retry alarm.');
}

export function createNativeRetry(alarms) {
  let pending;

  async function restore() {
    const [reconnect, install] = await Promise.all([alarms.get(reconnectAlarm), alarms.get(installAlarm)]);
    pending = reconnect ?? install;
    return pending && (install === pending ? companionNotInstalled : 'Disconnected');
  }

  function clear() {
    const previous = pending;
    pending = undefined;
    if (previous) void alarms.clear(previous.name).catch(reportAlarmError);
  }

  function schedule(status) {
    const name = status === companionNotInstalled ? installAlarm : reconnectAlarm;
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
    matches: (alarm) => alarm.name === reconnectAlarm || alarm.name === installAlarm,
    isPending: (alarm) => pending?.name === alarm.name,
  };
}
