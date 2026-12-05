import { defaultInboxWaitMs, maxTimerDelayMs } from '../protocol/limits.js';
import { fitsMessage } from '../protocol/replies.js';
import { safeUrl } from './urls.js';

function makeInbox({ setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout }) {
  const queued = new Map();
  const listeners = new Set();

  function enqueue(message) {
    queued.set(message.id, message);
    listeners.values().next().value?.();
  }

  function wake() {
    for (const listener of listeners) listener();
  }

  function take(owner) {
    const messages = [];
    for (const entry of queued.values()) {
      if (entry.owner) continue;
      const { id, text, tabId, url } = entry;
      const message = { id, text, tabId, url };
      // Leave room for the transport to fit its envelope without dropping queued requests.
      if (!fitsMessage({ type: 'result', id: entry.id, result: { messages: [...messages, message] } })) break;
      entry.owner = owner;
      messages.push(message);
    }
    return { messages };
  }

  async function poll(owner, waitMs, signal) {
    signal.throwIfAborted();
    const result = take(owner);
    if (result.messages.length || !waitMs) return result;
    await waitForInbox(listeners, { waitMs, signal, setTimer, clearTimer });
    signal.throwIfAborted();
    return take(owner);
  }

  function matching(owner, id) {
    if (id) return queued.get(id)?.owner === owner ? queued.get(id) : undefined;
    return [...queued.values()].findLast((entry) => entry.owner === owner);
  }

  function clear(matches) {
    for (const [id, entry] of queued) if (matches(entry)) queued.delete(id);
  }

  return { enqueue, poll, matching, clear, wake };
}

function waitForInbox(listeners, { waitMs, signal, setTimer, clearTimer }) {
  return new Promise((resolve) => {
    let remaining = waitMs;
    let timer;
    const finish = () => {
      listeners.delete(finish);
      signal.removeEventListener('abort', finish);
      clearTimer(timer);
      resolve(undefined);
    };
    const wait = () => {
      const next = Math.min(remaining, maxTimerDelayMs);
      remaining -= next;
      timer = setTimer(remaining ? wait : finish, next);
    };
    listeners.add(finish);
    signal.addEventListener('abort', finish, { once: true });
    wait();
  });
}

async function sendPrompt({ windowId, prompt }, native, { browser, tasks, newId, inbox, sending }) {
  if (native.status !== 'Connected')
    throw new Error('Connect the companion in Settings to message the connected agent.');
  const abort = new AbortController();
  sending.set(abort, windowId);
  try {
    const active = await browser.activeTab(windowId);
    abort.signal.throwIfAborted();
    const entry = { id: newId(), text: prompt, windowId, tabId: active?.id ?? null, url: safeUrl(active?.url) || null };
    await tasks.append(windowId, { role: 'user', text: prompt });
    // Stop or New chat may have run during either browser or storage work.
    abort.signal.throwIfAborted();
    inbox.enqueue(entry);
    return { id: entry.id };
  } finally {
    sending.delete(abort);
  }
}

function cancelSends(sending, windowId) {
  for (const [abort, scope] of sending) {
    if (windowId === undefined || scope === windowId) abort.abort(new Error('The sidebar message was cancelled.'));
  }
}

export function createAgentChat({ browser }, { tasks, newId, ...timers }) {
  const inbox = makeInbox(timers);
  const sending = new Map();

  async function reply({ messageId, text }, { owner, agent }) {
    const message = inbox.matching(owner, messageId);
    if (messageId && !message) throw new Error('That sidebar message is no longer available to this session.');
    const windowId = message?.windowId ?? (await browser.activeTab())?.windowId;
    if (windowId === undefined) throw new Error('No browser window is available for the reply.');
    await tasks.append(windowId, { role: 'assistant', text, agent });
    return { posted: true };
  }

  return {
    send: (request, native) => sendPrompt(request, native, { browser, tasks, newId, inbox, sending }),
    clear(windowId) {
      cancelSends(sending, windowId);
      inbox.clear((entry) => entry.windowId === windowId);
    },
    disconnect: (owner) => inbox.clear((entry) => entry.owner === owner),
    stop() {
      cancelSends(sending, undefined);
      inbox.clear(() => true);
      inbox.wake();
    },
    call({ name, input, owner, agent, signal }) {
      return name === 'browser_chat_inbox'
        ? inbox.poll(owner, input.waitMs ?? defaultInboxWaitMs, signal)
        : reply(input, { owner, agent });
    },
    step: (windowId, { agent, text }) => tasks.append(windowId, { role: 'step', agent, text }),
  };
}
