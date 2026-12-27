import { historyBudget, transcriptBudget, trimCursor, trimMessages, trimTranscript } from './history-trim.js';
import { runAssistant } from './providers.js';

const storageKey = 'ainsepSidebarTasks';
const alarmName = 'ainsep.sidebar.tasks';
// One minute is supported by both browser alarm APIs and wakes a suspended background without a panel.
const alarmMinutes = 1;

function blankChat() {
  return { messages: [], history: [] };
}

function trimChat(chat, count) {
  return trimTranscript(chat.messages, transcriptBudget(count), chat.run?.firstReply);
}

// The provider owns its live conversation while it runs. Checkpointing trims a separate copy.
function savedChat(chat, count, controller) {
  const { history, run } = chat;
  const budget = historyBudget(count);
  const { messages, firstReply } = trimChat(chat, count);
  const saved = { ...chat, messages, history: trimMessages(history, budget) };
  if (!run) return saved;
  const cursor = run.cursor && trimCursor(run.cursor, budget);
  return {
    ...saved,
    run: { ...run, firstReply, ...(cursor && { cursor }) },
    grant: controller.sidebarCheckpoint(run.owner),
  };
}

function snapshot(windows, controller) {
  return Object.fromEntries(
    [...windows].map(([windowId, chat]) => [windowId, savedChat(chat, windows.size, controller)]),
  );
}

function trimLiveChats(windows) {
  const budget = historyBudget(windows.size);
  for (const chat of windows.values()) {
    const { messages, firstReply } = trimChat(chat, windows.size);
    chat.messages = messages;
    if (chat.run) chat.run.firstReply = firstReply;
    if (!isRunning(chat)) chat.history = trimMessages(chat.history, budget);
  }
}

function receipt({ name, args, output }) {
  const { dispatched, error, tabId } = output;
  const outcome = dispatched === 'unknown' ? 'unknown' : error ? 'failed' : 'completed';
  return { name, outcome, tabId: tabId ?? args?.tabId };
}

function finishReply(chat, signal, error) {
  if (!error && !signal.aborted) {
    const result = chat.messages
      .slice(chat.run.firstReply)
      .filter(({ role, agent }) => role === 'assistant' && !agent)
      .map(({ text }) => text)
      .join('\n\n');
    return { outcome: 'completed', result };
  }
  const outcome = signal.aborted ? 'stopped' : 'failed';
  const result = signal.aborted ? 'Run stopped.' : error.message;
  if (!signal.aborted) chat.messages.push({ role: 'error', text: result });
  return { outcome, result };
}

function saveCursor({ persist, history }, run) {
  let reported = 0;
  return async (cursor) => {
    run.cursor = cursor;
    await persist();
    if (run.steps.length === reported) return;
    // Session storage is the source of truth for resumption. A history write failure cannot repeat a browser action.
    reported = run.steps.length;
    await history.progress(run).catch(() => {});
  };
}

async function execute(context, chat, signal) {
  const { modelKeys, capabilities, controller, fetcher, request } = context;
  const { run } = chat;
  try {
    // A run keeps the model and effort it started with, so changing them applies from the next message.
    const config = { ...(await modelKeys.resolve(run.keyId)), ...run.tuning };
    if (modelIdentity(config) !== run.model) throw new Error('The model settings changed. Start a new task.');
    chat.history = await runAssistant(
      { capabilities },
      {
        config,
        history: chat.history,
        prompt: run.prompt,
        resume: run.cursor,
        fetcher,
        request,
        signal,
        beforeStep: () => controller.waitForTask(run.owner, signal),
        save: saveCursor(context, run),
        call: (name, args) => controller.call(run.owner, name, { args: capabilities.validateCall(name, args), signal }),
        onText: (text) => chat.messages.push({ role: 'assistant', text }),
        onTool: (name) => {
          run.tool = name;
        },
        onReceipt: (result) => run.steps.push(receipt(result)),
      },
    );
    return finishReply(chat, signal);
  } catch (error) {
    return finishReply(chat, signal, error);
  }
}

function modelIdentity({ provider, endpoint, model, effort }) {
  return JSON.stringify(effort ? [provider, endpoint, model, effort] : [provider, endpoint, model]);
}

function runInBackground({ context, active, history, onIdle }, chat, abort = new AbortController()) {
  const { run } = chat;
  if (active.has(run.owner)) return;
  const work = (async () => {
    if (!run.final) {
      run.final = await execute(context, chat, abort.signal);
      context.notify();
    }
    // Keep the terminal checkpoint until both storage areas commit. Alarms retry it without executing again.
    await context.persist();
    await history.finish({ id: run.id, owner: run.owner, steps: run.steps, ...run.final });
    await context.finish(chat);
  })().finally(() => {
    active.delete(run.owner);
    if (!chat.run) onIdle(run.owner);
  });
  active.set(run.owner, { abort, work });
  void work.catch(() => {});
}

async function restoreChat({ history, controller }, chat) {
  const { run, grant } = chat;
  if (!run) return;
  if (!(await history.restore(run))) {
    clearRun(chat);
    return;
  }
  controller.connect(run.owner, 'Ainsep sidebar');
  await controller.restoreSidebar(run.owner, grant);
}

function makeStore(session, controller, notify) {
  const windows = new Map();
  let tail = Promise.resolve();

  function enqueue(write) {
    const next = tail.then(write).then(() => trimLiveChats(windows));
    tail = next.catch(() => {});
    return next.then(notify);
  }

  let previous;
  async function save(chats) {
    const data = snapshot(chats, controller);
    // Glow and activity notifications can leave all restorable data unchanged.
    const key = JSON.stringify(data);
    if (key === previous) return;
    await session.set({ [storageKey]: structuredClone(data) });
    previous = key;
  }

  const persist = () => enqueue(() => save(windows));

  function append(windowId, entry) {
    return enqueue(async () => {
      const chat = windows.get(windowId) ?? blankChat();
      const updated = { ...chat, messages: [...chat.messages, entry] };
      await save(new Map(windows).set(windowId, updated));
      const current = windows.get(windowId) ?? chat;
      current.messages.push(entry);
      windows.set(windowId, current);
    });
  }

  function finish(chat) {
    return enqueue(async () => {
      const completed = clearRun({ ...chat });
      // Other callers still see a terminal checkpoint until the session write succeeds.
      const chats = new Map([...windows].map(([id, current]) => [id, current === chat ? completed : current]));
      await save(chats);
      clearRun(chat);
    });
  }

  function remove(windowId) {
    return enqueue(async () => {
      windows.delete(windowId);
      await save(windows);
    });
  }

  return {
    windows,
    persist,
    load: (restore) => loadChats({ session, windows, controller }, restore),
    append,
    finish,
    remove,
  };
}

function clearRun(chat) {
  delete chat.run;
  delete chat.grant;
  return chat;
}

async function loadChats({ session, windows, controller }, restore) {
  const stored = await session.get(storageKey);
  const previous = stored[storageKey] ?? {};
  const original = JSON.stringify(previous);
  for (const [windowId, chat] of Object.entries(previous)) {
    windows.set(Number(windowId), chat);
    await restore(chat);
  }
  const compacted = snapshot(windows, controller);
  if (JSON.stringify(compacted) !== original) await session.set({ [storageKey]: compacted });
  trimLiveChats(windows);
}

function taskAlarm(alarms, windows) {
  return [...windows.values()].some(({ run }) => run)
    ? alarms.create(alarmName, { delayInMinutes: alarmMinutes, periodInMinutes: alarmMinutes })
    : alarms.clear(alarmName);
}

// Each provider writes history in its own shape, so another model starts from the prompt alone.
function adoptModel(chat, config) {
  const model = modelIdentity(config);
  if (chat.model !== model) chat.history = [];
  chat.model = model;
  return model;
}

async function startTask({ windows, history, modelKeys, alarms, persist, launch }, { windowId, owner, prompt, keyId }) {
  const config = await modelKeys.resolve(keyId);
  const chat = windows.get(windowId) ?? blankChat();
  const original = { ...chat, messages: [...chat.messages] };
  const firstReply = chat.messages.length + 1;
  const tuning = { model: config.model, effort: config.effort };
  const run = { owner, prompt, firstReply, keyId: config.id, model: adoptModel(chat, config), tuning, steps: [] };
  chat.run = run;
  windows.set(windowId, chat);
  try {
    run.id = await history.begin({ owner, prompt });
    run.firstReply = chat.messages.length + 1;
    chat.messages.push({ role: 'user', text: prompt });
    await taskAlarm(alarms, windows);
    await persist();
  } catch (error) {
    windows.set(windowId, original);
    if (run.id) await history.finish({ id: run.id, owner, outcome: 'failed', result: error.message });
    throw error;
  }
  launch(chat);
}

function currentChat(windows, windowId) {
  const chat = windows.get(windowId);
  if (!chat) return undefined;
  return { messages: chat.messages, running: isRunning(chat), tool: chat.run?.tool };
}

function startTaskOnce({ windows, starting, active, launch, onIdle, history, modelKeys, alarms, persist }, input) {
  const { windowId, owner } = input;
  const chat = windows.get(windowId);
  if (starting.has(windowId) || (chat && isRunning(chat)))
    return Promise.reject(new Error('This sidebar already has a running task.'));
  const abort = new AbortController();
  // Reserve the owner before storage work so the panel cannot disconnect a starting run.
  const work = (async () => {
    if (chat?.run) {
      const previousOwner = chat.run.owner;
      // The reply is visible while terminal writes finish, or while they wait for a retry.
      launch(chat);
      await active.get(previousOwner).work;
    }
    abort.signal.throwIfAborted();
    return startTask({ windows, history, modelKeys, alarms, persist, launch: (next) => launch(next, abort) }, input);
  })();
  starting.set(windowId, { abort, owner, work });
  return work.finally(() => {
    starting.delete(windowId);
    if (!windows.get(windowId)?.run) onIdle(owner);
  });
}

function taskOwners({ windows, starting }, owner) {
  return (
    [...starting.values()].some((task) => task.owner === owner) ||
    [...windows.values()].some(({ run }) => run?.owner === owner)
  );
}

async function clearTask({ windows, starting, active, remove }, windowId) {
  const pending = starting.get(windowId);
  pending?.abort.abort();
  await pending?.work.catch(() => {});
  const owner = windows.get(windowId)?.run?.owner;
  const work = active.get(owner);
  work?.abort.abort();
  await work?.work;
  await remove(windowId);
}

function isRunning({ run }) {
  return Boolean(run && !run.final);
}

function countRunning({ windows, starting }) {
  const ids = new Set(starting.keys());
  for (const [id, chat] of windows) if (isRunning(chat)) ids.add(id);
  return ids.size;
}

function hydration(load, services) {
  let hydrated = false;
  let loading;
  const ready = () =>
    (loading ??= load((chat) => restoreChat(services, chat))
      .then(() => {
        hydrated = true;
      })
      .catch((error) => {
        loading = undefined;
        throw error;
      }));
  return { ready, hydrated: () => hydrated };
}

function resumeRuns({ windows, starting }, launch) {
  for (const [windowId, chat] of windows) if (!starting.has(windowId) && chat.run) launch(chat);
}

export function createSidebarTasks({ storage: { session }, alarms, capabilities }, options) {
  const { controller, history, notify, onIdle, fetcher, modelKeys, request } = options;
  const { windows, persist, load, append, finish, remove } = makeStore(session, controller, notify);
  const active = new Map();
  const starting = new Map();
  const state = { windows, starting };
  const idle = (owner) => {
    if (!taskOwners(state, owner)) onIdle(owner);
  };
  const services = { history, controller };
  const context = { modelKeys, capabilities, controller, persist, fetcher, request, history, finish, notify };
  const launch = (chat, abort) => runInBackground({ context, active, history, onIdle: idle }, chat, abort);
  const resume = () => resumeRuns(state, launch);
  const { ready, hydrated } = hydration(load, services);
  return {
    get ready() {
      return ready();
    },
    hasOwner: (owner) => taskOwners(state, owner),
    owner: (windowId) => windows.get(windowId)?.run?.owner ?? starting.get(windowId)?.owner,
    keyId: (owner) => [...windows.values()].find(({ run }) => run?.owner === owner)?.run.keyId,
    state: (windowId) => currentChat(windows, windowId),
    runningCount: () => countRunning(state),
    async append(windowId, entry) {
      await ready();
      return append(windowId, entry);
    },
    start: (input) =>
      startTaskOnce({ ...state, active, history, modelKeys, alarms, persist, launch, onIdle: idle }, input),
    clear: (windowId) => clearTask({ ...state, active, remove }, windowId),
    stop: () => {
      for (const { abort } of [...starting.values(), ...active.values()]) abort.abort();
    },
    checkpoint() {
      if (hydrated() && [...windows.values()].some(({ run }) => run?.id)) return persist();
    },
    async restore() {
      await ready();
      await taskAlarm(alarms, windows);
      resume();
    },
    async onAlarm({ name }) {
      if (name !== alarmName) return;
      await ready();
      resume();
      if (!active.size) await taskAlarm(alarms, windows);
    },
  };
}
