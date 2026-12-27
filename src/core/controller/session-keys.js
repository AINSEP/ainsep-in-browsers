import { BrowserToolError, toolFailures } from '../../protocol/errors.js';

// Each one holds only a name and tab IDs, so this many stays a small part of the browser's session storage.
const maxEndedSessions = 1000;
const checkpointKey = 'ainsep.agentSessions';

function describeSession({ clients, tabs, groupSessions }, owner) {
  const tabIds = [...tabs].flatMap(([tabId, state]) => (state.owner === owner ? [tabId] : []));
  return { label: clients.get(owner), tabIds, grouping: groupSessions.get(owner) };
}

export function bindAgentSessionCheckpoint(context, storage) {
  const ready = Promise.resolve()
    .then(() => storage.get(checkpointKey))
    .then((saved) => restoreSessions(context, saved[checkpointKey] ?? []))
    .catch(() => {});
  let queue = ready;
  let written;
  function save() {
    queue = queue
      .then(async () => {
        const entries = new Map(context.endedSessions);
        for (const [owner, key] of context.sessionKeys) {
          if (!context.paused) entries.set(key, describeSession(context, owner));
        }
        const snapshot = [...entries];
        const serialized = JSON.stringify(snapshot);
        if (serialized === written) return;
        await storage.set({ [checkpointKey]: snapshot });
        written = serialized;
      })
      .catch(() => {});
    return queue;
  }
  return { ready, save };
}

function restoreSessions(context, entries) {
  if (context.stopEpoch) return;
  for (const [key, entry] of entries) {
    context.endedSessions.set(key, entry);
    context.nextGroupOrdinal = Math.max(context.nextGroupOrdinal, entry.grouping.ordinal);
  }
}

/**
 * Adds the key that lets this session continue after its client restarts. Only the session itself is told the key.
 * A client's name proves nothing, because every session of the same client has the same name.
 */
export function withSessionKey({ sessionKeys, tabs, newId }, owner, reply) {
  const holdsTab = [...tabs.values()].some((state) => state.owner === owner);
  // Sidebar sessions have no client that could restart.
  if (!holdsTab || !owner.startsWith('agent:')) return reply;
  if (!sessionKeys.has(owner)) sessionKeys.set(owner, newId());
  return { ...reply, sessionKey: sessionKeys.get(owner) };
}

/** Remembers which tabs a session had. They are released all the same, so anyone can use them in the meantime. */
export function endSession(context, owner, { stopped }) {
  const { sessionKeys, endedSessions } = context;
  const key = sessionKeys.get(owner);
  sessionKeys.delete(owner);
  if (!key || stopped) return;
  endedSessions.set(key, describeSession(context, owner));
  if (endedSessions.size > maxEndedSessions) endedSessions.delete(endedSessions.keys().next().value);
}

/** Makes this connection the ended session, with the same key and name. */
export function continueSession({ sessionKeys, endedSessions, clients, groupSessions }, owner, key) {
  const ended = endedSessions.get(key);
  if (!ended) throw new BrowserToolError(whyNotContinued(sessionKeys, key), toolFailures.noAccess);
  endedSessions.delete(key);
  sessionKeys.set(owner, key);
  clients.set(owner, ended.label);
  groupSessions.set(owner, ended.grouping);
  return ended;
}

function whyNotContinued(sessionKeys, key) {
  if ([...sessionKeys.values()].includes(key))
    return 'That session is still connected and has its tabs. If your client just restarted, try again in a moment.';
  return [
    'This browser has no session to continue with that key. The session was stopped, the extension restarted, or it was in another browser.',
    'To find the tabs, call browser_list_tabs with all, then browser_request_tab with a tabId.',
  ].join(' ');
}
