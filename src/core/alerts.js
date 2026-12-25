const steps = {
  login: 'Sign in, then click Continue in the sidebar.',
  verification: 'Complete the verification, then click Continue in the sidebar.',
};
const otherStep = 'Complete the step, then click Continue in the sidebar.';

// A browser keeps an alert longer than a background script, so its ID holds the tab that a click opens.
const alertId = (kind, target) => `ainsep.${kind}.${target}`;
const tabInId = /^ainsep\.\w+\.(\d+)$/; // Matches the IDs above that end with a tab number.

/** Shows a desktop alert. Returns false if alerts are off or the browser refuses it, because no task depends on it. */
async function show(notifications, { id, title, message }) {
  try {
    return (await notifications?.show(title, message, id)) ?? false;
  } catch {
    return false;
  }
}

/** Tells the user that a tab waits for them. The alert goes away when the wait ends in any way. */
export async function alertHandoff({ notifications }, { handoff, handoffWait }) {
  const { tabId, origin, label, reason, instructions } = handoff;
  const id = alertId('handoff', tabId);
  const message = `${instructions ?? steps[reason] ?? otherStep}\n${origin}`;
  if (await show(notifications, { id, title: `${label} needs you`, message })) {
    await clearHandoffAlert({ notifications }, { tabId, handoffWait });
  }
}

/** Removes the alert for a tab when its wait ends. */
export async function clearHandoffAlert({ notifications }, { tabId, handoffWait }) {
  await handoffWait.promise;
  await notifications?.clear(alertId('handoff', tabId)).catch(() => {});
}

/** Tells the user that a task is done. A later alert for the same tab, or from the same session, replaces it. */
export function alertDone({ notifications }, { owner, label, tabId, message }) {
  return show(notifications, { id: alertId('done', tabId ?? owner), title: `${label} is done`, message });
}

/** Opens the tab that an alert is about and removes the alert. */
export async function openAlert({ browser, notifications }, id) {
  const tabId = tabInId.exec(id)?.[1];
  // The tab can be closed by now. The alert still has to go away.
  if (tabId) await browser.focusTab(Number(tabId)).catch(() => {});
  await notifications.clear(id);
}
