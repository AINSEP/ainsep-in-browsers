import { defaultInboxWaitMs, maxTimerDelayMs } from '../protocol/limits.js';
import { fitsMessage } from '../protocol/replies.js';
import { safeUrl } from './urls.js';

// Room that the part fields and some text need beside a message's other fields.
const partRoom = 'x'.repeat(1024);

function queueable(message) {
  // Only the text is sent in parts, so an address too long to travel beside it is left out.
  return fitsInbox(message.id, [{ ...message, text: partRoom }]) ? message : { ...message, url: null };
}

// The longest start of the text that fits one reply, ending between characters.
function firstPart(id, message) {
  const { text, part = 1 } = message;
  const head = (length) => ({ ...message, text: text.slice(0, length), part, moreText: true });
  let lower = 0;
  let upper = text.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (fitsInbox(id, [head(middle)])) lower = middle;
    else upper = middle - 1;
  }
  // A code point above the BMP uses two UTF-16 units. Cut before the pair if the endpoint falls inside it.
  if (text.codePointAt(lower - 1) > 0xffff) lower--;
  return head(lower);
}

function claim({ delivered, latest }, { id, owner, windowId }) {
  // A later part keeps the route of the first, which a reply may be using.
  const route = delivered.get(id) ?? { id, owner, windowId };
  delivered.set(id, route);
  latest.set(owner, route);
}

// Adds one queued message to a reply, or its first part. Answers false when the reply is full.
function deliver(routes, { id, entry, owner }, messages) {
  const { queued } = routes;
  const { owner: recipient, windowId, ...message } = entry;
  if (recipient !== undefined && recipient !== owner) return true;
  const whole = fitsInbox(id, [...messages, message]);
  // A message that cannot share this reply waits for the next one.
  if (!whole && messages.length) return false;
  const sent = whole ? message : firstPart(id, message);
  if (whole) queued.delete(id);
  // The rest stays first in line, for the agent that received the start.
  else queued.set(id, { ...entry, owner, text: message.text.slice(sent.text.length), part: sent.part + 1 });
  claim(routes, { id, owner, windowId });
  messages.push(sent);
  return whole;
}

function takeMessages(routes, owner) {
  const messages = [];
  for (const [id, entry] of routes.queued) {
    if (!deliver(routes, { id, entry, owner }, messages)) break;
  }
  return { messages };
}

function makeInbox({ setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout }) {
  const queued = new Map();
  const delivered = new Map();
  const latest = new Map();
  const routes = { queued, delivered, latest };
  const listeners = new Set();
  const take = (owner) => takeMessages(routes, owner);

  function enqueue(message) {
    queued.set(message.id, queueable(message));
    for (const listener of listeners) listener.offer();
  }

  function wake() {
    for (const listener of listeners) listener.finish();
  }

  async function poll(owner, waitMs, signal) {
    signal.throwIfAborted();
    const result = take(owner);
    if (result.messages.length || !waitMs) return result;
    const waited = await waitForInbox(listeners, { waitMs, signal, setTimer, clearTimer, take: () => take(owner) });
    // A successful offer already claimed the messages. Only cancel polls that were still waiting.
    if (!waited.messages.length) signal.throwIfAborted();
    return waited;
  }

  return {
    enqueue,
    poll,
    wake,
    clear: (matches) => clearRoutes(routes, matches),
    matching: (owner, id) => matchingRoute({ delivered, latest }, owner, id),
    retire: ({ id }) => delivered.delete(id),
  };
}

function matchingRoute({ delivered, latest }, owner, id) {
  if (!id) return latest.get(owner);
  const route = delivered.get(id);
  if (route?.owner !== owner || route.replying)
    throw new Error('That sidebar message is no longer available to this session.');
  return route;
}

function clearRoutes({ queued, delivered, latest }, matches) {
  removeMatching(queued, matches);
  removeMatching(delivered, matches);
  for (const [owner, route] of latest) {
    if (!matches(route)) continue;
    latest.delete(owner);
    const pending = [...delivered.values()].findLast((entry) => entry.owner === owner);
    if (pending) latest.set(owner, pending);
  }
}

function removeMatching(entries, matches) {
  for (const [id, entry] of entries) if (matches(entry)) entries.delete(id);
}

function fitsInbox(id, messages) {
  // Leave room for the transport to fit its envelope without dropping queued requests.
  return fitsMessage({ type: 'result', id, result: { messages } });
}

function waitForInbox(listeners, { waitMs, signal, setTimer, clearTimer, take }) {
  return new Promise((resolve) => {
    let remaining = waitMs;
    let timer;
    let result = { messages: [] };
    const finish = () => {
      listeners.delete(listener);
      signal.removeEventListener('abort', finish);
      clearTimer(timer);
      resolve(result);
    };
    const offer = () => {
      const received = take();
      if (!received.messages.length) return;
      result = received;
      finish();
    };
    const wait = () => {
      const next = Math.min(remaining, maxTimerDelayMs);
      remaining -= next;
      timer = setTimer(remaining ? wait : finish, next);
    };
    const listener = { offer, finish };
    listeners.add(listener);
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

  async function reply({ messageId, text }, { owner, agent, agentColor }) {
    const message = inbox.matching(owner, messageId);
    const windowId = message?.windowId ?? (await browser.activeTab())?.windowId;
    if (windowId === undefined) throw new Error('No browser window is available for the reply.');
    const abort = new AbortController();
    sending.set(abort, windowId);
    if (messageId) message.replying = true;
    try {
      await tasks.append(windowId, { role: 'assistant', text, agent, ...(agentColor && { agentColor }) });
      abort.signal.throwIfAborted();
      if (message) inbox.retire(message);
      return { posted: true };
    } finally {
      sending.delete(abort);
      if (messageId) message.replying = false;
    }
  }

  return {
    send: (request, native) => sendPrompt(request, native, { browser, tasks, newId, inbox, sending }),
    sendPage(owner, entry) {
      const id = newId();
      inbox.enqueue({ ...entry, id, untrustedPageContent: true, owner });
      return { id };
    },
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
    call({ name, input, owner, agent, agentColor, signal }) {
      return name === 'browser_chat_inbox'
        ? inbox.poll(owner, input.waitMs ?? defaultInboxWaitMs, signal)
        : reply(input, { owner, agent, agentColor });
    },
  };
}
