const steps = {
  login: 'alertLoginStep',
  verification: 'alertVerificationStep',
};
const otherStep = 'alertOtherStep';

// A browser keeps an alert longer than a background script, so its ID holds the tab that a click opens.
const alertId = (kind, target) => `ainsep.${kind}.${target}`;
const tabInId = /^ainsep\.\w+\.(\d+)$/; // Matches the IDs above that end with a tab number.
const sidebarInId = /^ainsep\.sidebar\.(\d+|current)\./; // The target precedes the alert's unique suffix.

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
  const suffix = `\n${origin}`;
  const message = instructions == null ? { key: steps[reason] ?? otherStep, suffix } : instructions + suffix;
  const title = { key: 'alertHandoffTitle', values: { agent: label } };
  if (await show(notifications, { id, title, message })) {
    await clearHandoffAlert({ notifications }, { tabId, handoffWait });
  }
}

/** Removes the alert for a tab when its wait ends. */
export async function clearHandoffAlert({ notifications }, { tabId, handoffWait }) {
  await handoffWait.promise;
  await notifications?.clear(alertId('handoff', tabId)).catch(() => {});
}

/** Tells the user that a task is done. A later alert for the same tab, or from the same session, replaces it. */
export function alertDone(ports, { owner, label, tabId, message }) {
  const title = { key: 'alertDoneTitle', values: { agent: label } };
  if (tabId === undefined) return alertSidebar(ports, { suffix: owner, title, message }).catch(() => false);
  return show(ports.notifications, { id: alertId('done', tabId), title, message });
}

export async function alertSidebar({ browser, notifications }, { suffix, title, message }) {
  const tab = await browser.activeTab?.().catch(() => undefined);
  const id = alertId('sidebar', `${tab?.windowId ?? 'current'}.${suffix}`);
  return (await notifications?.show(title, message, id)) ?? false;
}

/** Opens the alert's tab or sidebar even when the background has since restarted. */
export async function openAlert({ browser, notifications, ui }, id) {
  const tabId = tabInId.exec(id)?.[1];
  const window = sidebarInId.exec(id)?.[1];
  try {
    if (tabId) await browser.focusTab(Number(tabId));
    else if (window) await ui?.openAlertSidebar?.(window === 'current' ? undefined : Number(window));
  } catch {
    // The destination may have closed. The alert still has to go away.
  } finally {
    await notifications.clear(id);
  }
}
