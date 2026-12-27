import { alertDone } from '../alerts.js';
import { getShared, record } from './sessions.js';

const next =
  'Desktop alerts are off, so tell the user yourself. They can turn alerts on with Enable alerts in the sidebar.';

/** Tells the user that the agent's task is done, in the sidebar's activity and as a desktop alert. */
export async function finishTask(context, owner, { tabId, message }) {
  const shared = tabId === undefined ? undefined : await getShared(context, owner, tabId);
  const label = context.clients.get(owner);
  record(context, 'activityTaskDone', { agent: label, message, origin: shared?.url.origin });
  const alerted = await alertDone(context, { owner, label, tabId, message });
  return { status: 'done', alerted, ...(!alerted && { next }) };
}
