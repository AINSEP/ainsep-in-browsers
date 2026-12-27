import { id } from './tool-schemas.js';

export const loggingLevels = new Map(
  ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'].map((level, index) => [
    level,
    index,
  ]),
);

const eventLevels = new Map([
  ['debug', 'debug'],
  ['log', 'info'],
  ['info', 'info'],
  ['other', 'info'],
  ['warning', 'warning'],
  ['error', 'error'],
]);
// Match the public UUID schema used for tracking generations and subscriptions.
const eventId = new RegExp(id.pattern);

function validEventHeader({ tabId, generation, sequence, subscriptionId }) {
  return (
    Number.isSafeInteger(tabId) &&
    tabId > 0 &&
    Number.isSafeInteger(sequence) &&
    sequence > 0 &&
    typeof generation === 'string' &&
    eventId.test(generation) &&
    typeof subscriptionId === 'string' &&
    eventId.test(subscriptionId)
  );
}

function pointId({ source, logpointId }) {
  return source === 'logpoint' && typeof logpointId === 'string' && eventId.test(logpointId) ? logpointId : undefined;
}

function workerFields({ source, workerId }) {
  return source === 'service_worker' && typeof workerId === 'string' && eventId.test(workerId)
    ? { workerId, attribution: 'shared-worker' }
    : {};
}

function projectEntry(entry) {
  if (
    !entry ||
    !['page', 'logpoint', 'service_worker'].includes(entry.source) ||
    typeof entry.text !== 'string' ||
    !eventLevels.has(entry.level)
  )
    return;
  const { source, level, text } = entry;
  const logpointId = pointId(entry);
  return {
    source,
    level,
    text,
    ...(typeof entry.url === 'string' && { url: entry.url }),
    ...(Number.isSafeInteger(entry.line) && { line: entry.line }),
    ...(entry.exception === true && { exception: true }),
    ...(logpointId && { logpointId }),
    ...workerFields(entry),
  };
}

export function developerEvent(message) {
  if (message?.type !== 'developer-event' || !validEventHeader(message)) return;
  const { type, subscriptionId, tabId, generation, sequence } = message;
  const event = { type, subscriptionId, tabId, generation, sequence };
  if (message.gap === true) {
    const { after } = message;
    if (Number.isSafeInteger(after) && after >= 0 && after < sequence) return { ...event, gap: true, after };
    return;
  }
  const entry = projectEntry(message.entry);
  if (entry) return { ...event, entry };
}

export function loggingNotification(event, endpoint) {
  const { tabId, generation, subscriptionId, sequence } = event;
  const { entry, gap, after } = event;
  const level = gap ? 'warning' : eventLevels.get(entry.level);
  return {
    method: 'notifications/message',
    params: {
      level,
      logger: 'ainsep.browser.console',
      data: {
        ...endpoint,
        tabId,
        generation,
        subscriptionId,
        sequence,
        ...(gap ? { gap, after } : entry),
        untrustedPageContent: true,
      },
    },
  };
}
