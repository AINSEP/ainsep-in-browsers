import { checkMessage } from './sidebar-check-copy.js';
import { bindShortcuts } from './shortcuts.js';
import { webUrl } from './urls.js';

const storageKey = 'ainsepWorkflows';
const alarmPrefix = 'ainsep.workflow.';
const periods = new Set([60, 1440, 10080]);
const actionTools = { click: 'browser_click', type: 'browser_type', select: 'browser_select', upload: 'browser_upload' };

function localPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\?#]/.test(value)) {
    throw new Error('This URL cannot be saved as a workflow path.');
  }
  return value;
}

function shortText(value, limit, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error(`Enter ${label}.`);
  return value.trim();
}

export function createWorkflows(ports, options = {}) {
  const { browser, storage, alarms, notifications } = ports;
  const { controller, onChange, now = () => Date.now(), setTimeout: setTimer = setTimeout, newId = () => crypto.randomUUID() } = options;
  const store = createStore(storage.local, { onChange, now });
  const { state } = store;
  const wait = () => new Promise((resolve) => setTimer(resolve, 220));
  const documentAt = (tabId, options) => findDocument({ browser, wait }, tabId, options);
  const activeShared = (tabId, options) => sharedTab({ browser, controller }, tabId, options);
  const recorder = createRecorder({ browser, controller, state, onChange });
  const recording = createRecordingCommands({ activeShared, documentAt, store, recorder, newId, onChange });
  const replay = createReplay({ controller, activeShared, documentAt, store, onChange });
  const notify = (title, message) => notifications?.show(title, message);
  const check = (id, options) => runCheck({ browser, documentAt, store, onChange, notify }, id, options);
  const schedules = createSchedules({ alarms, store, check, notify, cancelRecording: recording.cancelRecording });
  return {
    ...recording,
    tabReleased(tabId) {
      if (state.recording?.tabId === tabId) recording.cancelRecording();
    },
    record: recorder.record,
    receive: recorder.receive,
    pageLoaded: recorder.pageLoaded,
    ...schedules,
    runningCounts: () => ({ workflows: state.running.size, recordings: Number(Boolean(state.recording)) }),
    shortcut: bindShortcuts(store, { replay, check, remove: schedules.remove, newId, localPath }),
    check,
    replay,
    async state() {
      await store.ready();
      const { paused, items, running, recording } = state;
      return { paused, items, running: [...running.keys()], recording: recording && { origin: recording.origin, tabId: recording.tabId, count: recording.steps.length } };
    },
  };
}

function createStore(storage, { onChange, now }) {
  const state = { items: [], paused: false, recording: undefined, running: new Map() };
  let loading;
  let queue = Promise.resolve();
  const ready = () => loading ??= Promise.resolve().then(() => storage.get(storageKey)).then(({ [storageKey]: data }) => {
    state.items = data?.items ?? [];
    state.paused = data?.paused === true;
  }).catch((error) => {
    loading = undefined;
    throw error;
  });
  const get = (id) => state.items.find((item) => item.id === id);

  function enqueue(operation) {
    const task = queue.then(ready).then(operation);
    queue = task.catch(() => {});
    return task;
  }

  function mutate(operation) {
    return enqueue(async () => {
      // Only publish a schedule or touch its alarm once the durable write succeeds.
      const next = structuredClone({ items: state.items, paused: state.paused });
      const afterSave = operation(next);
      await storage.set({ [storageKey]: next });
      Object.assign(state, next);
      onChange();
      await afterSave?.();
    });
  }

  function replaceItems(update) {
    return enqueue(async () => {
      const { items, result, afterSave } = update(state.items);
      await storage.set({ [storageKey]: { items, paused: state.paused } });
      state.items = items;
      afterSave?.();
      onChange();
      return result;
    });
  }

  function storeOutcome(id, status) {
    return mutate(({ items }) => {
      const item = items.find((item) => item.id === id);
      if (item) {
        item.outcome = { at: now(), status };
        item.due = false;
      }
    });
  }

  return { state, get, mutate, ready, storeOutcome, replaceItems };
}

async function findDocument({ browser, wait }, tabId, { origin, signal, expectedPath }) {
  for (let attempt = 0; attempt < 40; attempt++) {
    signal?.throwIfAborted();
    const tab = await browser.tab(tabId);
    if (tab?.status === 'complete') {
      const url = webUrl(tab.url);
      if (!url || url.origin !== origin) throw new Error('The tab is outside the saved site.');
      const frames = await browser.frames(tabId);
      const main = frames?.find(({ frameId, documentLifecycle, documentId, url: frameUrl }) =>
        frameId === 0 && documentLifecycle === 'active' && documentId && frameUrl === url.href);
      if (main && (expectedPath === undefined || url.pathname === expectedPath)) return { url, documentId: main.documentId };
    }
    await wait();
  }
  throw new Error('The page did not finish loading.');
}

async function sharedTab({ browser, controller }, tabId, { panel, own = false }) {
  const tab = await browser.tab(tabId);
  const active = controller.stateFor(panel, tab).active;
  if (!active?.owner || (own && active.owner !== panel)) throw new Error('Share this tab with the sidebar first.');
  const url = webUrl(tab.url);
  if (!url || !await browser.hasAccess(url)) throw new Error('This site has not been shared.');
  return { tab, url };
}

function createRecorder({ browser, controller, state, onChange }) {
  function record(operation) {
    const draft = state.recording;
    if (!draft || draft.tabId !== operation.tabId || draft.origin !== operation.origin) return;
    const { action, role, label, option, path } = operation;
    if (typeof path !== 'string') return;
    const step = action === 'navigate' ? { action, path } : { action, path, role, label, option };
    if (action === 'navigate' && JSON.stringify(draft.steps.at(-1)) === JSON.stringify(step)) return;
    draft.steps.push(step);
    onChange();
  }

  function arm(draft, documentId) {
    if (state.recording !== draft || draft.documentId === documentId) return;
    if (draft.arming?.documentId === documentId) return draft.arming.work;
    // Deduplicate concurrent navigation events while sender validation uses the last confirmed document.
    const attempt = { documentId, work: undefined };
    draft.arming = attempt;
    attempt.work = startRecording(draft, attempt);
    return attempt.work;
  }

  async function startRecording(draft, attempt) {
    const { documentId } = attempt;
    try {
      await browser.runInPage(draft.tabId, documentId, { kind: 'record-start', origin: draft.origin, recordingId: draft.id });
      if (draft.arming === attempt) draft.documentId = documentId;
      if (state.recording !== draft || draft.arming !== attempt) disarm(draft, documentId);
    } finally {
      if (draft.arming === attempt) delete draft.arming;
    }
  }

  function disarm(draft, documentId = draft?.arming?.documentId ?? draft?.documentId) {
    if (documentId) {
      browser.runInPage(draft.tabId, documentId, { kind: 'record-stop', origin: draft.origin, recordingId: draft.id }).catch(() => {});
    }
  }

  return {
    record, arm, disarm,
    receive: (...args) => receiveStep({ controller, state, record }, ...args),
    pageLoaded: (event) => pageLoaded({ controller, browser, state, record, arm }, event),
  };
}

function receiveStep({ controller, state, record }, message, sender) {
  const draft = state.recording;
  const url = webUrl(sender.url);
  if (!matchesRecordingSender(draft, message, sender) || !recordingUrl(url, draft.origin)
    || !controller.stateFor('', sender.tab).active?.owner || !isRecordedAction(message)) return;
  record({ tabId: draft.tabId, origin: draft.origin, path: url.pathname, action: message.action, role: message.role, label: message.label, option: message.option });
}

function matchesRecordingSender(draft, message, sender) {
  return draft && draft.id === message.id && draft.tabId === sender.tab?.id
    && draft.documentId === sender.documentId && sender.frameId === 0;
}

function recordingUrl(url, origin) {
  return url && url.origin === origin && !url.search && !url.hash;
}

function isRecordedAction(message) {
  if (!Object.hasOwn(actionTools, message.action)) return false;
  if (typeof message.role !== 'string' || typeof message.label !== 'string'
    || !message.label || message.role.length > 80 || message.label.length > 160) return false;
  return message.action !== 'select' || (typeof message.option === 'string' && !!message.option && message.option.length <= 160);
}

async function pageLoaded({ controller, browser, state, record, arm }, event) {
  const draft = state.recording;
  if (!draft || event.frameId !== 0 || event.tabId !== draft.tabId || draft.documentId === event.documentId) return;
  const url = webUrl(event.url);
  if (!recordingUrl(url, draft.origin)) return;
  const tab = await browser.tab(draft.tabId);
  if (state.recording !== draft || !controller.stateFor('', tab).active?.owner || tab.url !== url.href) return;
  record({ tabId: draft.tabId, origin: draft.origin, action: 'navigate', path: localPath(url.pathname) });
  await arm(draft, event.documentId);
}

function createRecordingCommands({ activeShared, documentAt, store, recorder, newId, onChange }) {
  const { state } = store;
  const { arm, disarm } = recorder;

  async function start({ tabId, panel }) {
    const { url } = await activeShared(tabId, { panel });
    assertIdle(state);
    if (url.search || url.hash) throw new Error('Open a starting page with no query or fragment before recording.');
    const draft = { id: newId(), tabId, origin: url.origin, startPath: localPath(url.pathname), steps: [] };
    state.recording = draft;
    try {
      const entry = await documentAt(tabId, { origin: url.origin });
      await arm(draft, entry.documentId);
      if (state.recording !== draft) disarm(draft);
    } catch (error) {
      if (state.recording === draft) state.recording = undefined;
      throw error;
    } finally {
      onChange();
    }
  }

  function cancelRecording() {
    const draft = state.recording;
    state.recording = undefined;
    disarm(draft);
    onChange();
  }

  return {
    start, cancelRecording,
    saveRecording: (name) => saveRecording(store, { newId, disarm }, name),
    createCheck: (details) => createCheck(store, { activeShared, newId }, details),
  };
}

async function saveRecording({ state, replaceItems }, { newId, disarm }, name) {
  const draft = state.recording;
  const title = shortText(name, 80, 'a workflow name');
  if (!draft?.steps.length) throw new Error('Record at least one action first.');
  const item = { id: newId(), kind: 'recipe', name: title, origin: draft.origin, path: draft.startPath };
  await replaceItems((items) => {
    if (state.recording !== draft) throw new Error('Recording has already ended.');
    // Snapshot the draft so actions recorded during the storage write cannot change what's saved.
    return {
      items: [...items, { ...item, steps: [...draft.steps] }],
      afterSave() {
        if (state.recording === draft) state.recording = undefined;
        disarm(draft);
      },
    };
  });
}

async function createCheck({ replaceItems }, { activeShared, newId }, { tabId, panel, name, phrase }) {
  const { url } = await activeShared(tabId, { panel });
  if (url.search || url.hash) throw new Error('Choose a page with no query or fragment for a scheduled check.');
  const item = {
    id: newId(), kind: 'check', name: shortText(name, 80, 'a check name'),
    phrase: shortText(phrase, 180, 'a phrase to look for'), origin: url.origin, path: localPath(url.pathname),
  };
  await replaceItems((items) => ({ items: [...items, item] }));
}

function assertIdle(state) {
  if (state.recording || state.running.size) throw new Error('Finish the current workflow first.');
}

function createReplay({ controller, activeShared, documentAt, store, onChange }) {
  const { state, ready, get, storeOutcome } = store;
  const { running } = state;

  return async function replay({ id, tabId, panel, values = {}, signal }) {
    await ready();
    const item = get(id);
    if (item?.kind !== 'recipe') throw new Error('The recorded workflow was removed.');
    assertIdle(state);
    const abort = new AbortController();
    running.set(id, abort);
    onChange();
    const currentSignal = AbortSignal.any(signal ? [signal, abort.signal] : [abort.signal]);
    let steps = 0;
    let started = false;
    try {
      const { url } = await activeShared(tabId, { panel, own: true });
      if (!matchesSavedAddress(url, item)) {
        throw new Error(`Open and share the recorded start page at ${item.origin}${item.path}.`);
      }
      started = true;
      for (const [index, step] of item.steps.entries()) {
        currentSignal.throwIfAborted();
        const runStep = step.action === 'navigate' ? replayNavigation : replayAction;
        await runStep({ controller, documentAt }, { tabId, panel, item, step, currentSignal, values, index });
        steps++;
      }
      await storeOutcome(id, `Completed ${steps} steps.`);
      return { steps };
    } catch (error) {
      if (started) await storeOutcome(id, `Stopped after ${steps} steps. ${error.message}`);
      throw error;
    } finally {
      running.delete(id);
      onChange();
    }
  };
}

/**
 * @typedef {object} ReplayStepOptions
 * @property {number} tabId
 * @property {string} panel
 * @property {{origin: string}} item
 * @property {{action: string, path: string, role?: string, label?: string, option?: string}} step
 * @property {AbortSignal} currentSignal
 * @property {Record<string, unknown>} values
 * @property {number} index
 */

async function replayNavigation({ controller, documentAt }, /** @type {ReplayStepOptions} */ { tabId, panel, item, step, currentSignal }) {
  const next = new URL(localPath(step.path), item.origin);
  const page = await documentAt(tabId, { origin: item.origin, signal: currentSignal });
  if (page.url.href !== next.href) {
    await controller.call(panel, 'browser_navigate', { args: { tabId, url: next.href }, signal: currentSignal });
    await documentAt(tabId, { origin: item.origin, signal: currentSignal, expectedPath: next.pathname });
  }
}

async function replayAction({ controller, documentAt }, /** @type {ReplayStepOptions} */ { tabId, panel, item, step, currentSignal, values, index }) {
  const page = await documentAt(tabId, { origin: item.origin, signal: currentSignal, expectedPath: step.path });
  if (page.url.search || page.url.hash) throw new Error('The tab is outside the recorded page.');
  const snapshot = await controller.call(panel, 'browser_snapshot', { args: { tabId }, signal: currentSignal });
  const roots = snapshot.frames.filter(({ frameId }) => frameId === 0);
  const matches = roots.flatMap(({ elements }) => elements)
    .filter(({ role, label }) => role === step.role && label === step.label);
  if (matches.length !== 1 || roots.some(({ omitted }) => omitted)) {
    throw new Error(`A unique target could not be verified for “${step.label}”.`);
  }
  const args = { tabId, ref: matches[0].ref };
  if (step.action === 'select') args.label = step.option;
  if (step.action === 'type') args.text = shortText(values[index], Infinity, `text for “${step.label}”`);
  if (step.action === 'upload') {
    const { files } = await controller.call(panel, 'browser_list_attachments', { args: { tabId }, signal: currentSignal });
    if (!files.length) throw new Error('Select the files for this workflow in the sidebar.');
    args.fileIds = files.map(({ id }) => id);
  }
  const receipt = await controller.call(panel, actionTools[step.action], { args, signal: currentSignal });
  if (receipt.dispatched !== true) throw new Error('Delivery could not be confirmed. Check the page before continuing.');
}

async function runCheck({ browser, documentAt, store, onChange, notify }, id, options = /** @type {{scheduled?: boolean, signal?: AbortSignal}} */ ({})) {
  const { scheduled = false, signal } = options;
  const { state, get, ready, storeOutcome } = store;
  const { running } = state;
  await ready();
  const item = get(id);
  if (!canRunCheck(item, state, { id, scheduled })) return;
  const url = new URL(localPath(item.path), item.origin);
  const abort = new AbortController();
  const currentSignal = combineCheckSignals(abort.signal, signal);
  running.set(id, abort);
  onChange();
  let tab;
  let matched;
  try {
    assertCheckCanStart(running, scheduled);
    if (!await browser.hasAccess(url)) throw new Error('The site permission was revoked.');
    currentSignal.throwIfAborted();
    tab = await browser.openBackgroundTab(url.href);
    const page = await documentAt(tab.id, { origin: url.origin, signal: currentSignal });
    currentSignal.throwIfAborted();
    assertCheckAddress(page.url, url);
    if (!await browser.hasAccess(page.url)) throw new Error('The site permission was revoked.');
    const result = await browser.runInPage(tab.id, page.documentId, { kind: 'check', origin: url.origin, phrase: item.phrase });
    currentSignal.throwIfAborted();
    matched = result.matched;
    await storeOutcome(id, matched ? 'Phrase found.' : 'Phrase not found in the first 80,000 page characters.');
  } catch (error) {
    await storeOutcome(id, `Check stopped. ${error.message}`);
    return;
  } finally {
    if (tab?.id) await browser.closeTab(tab.id).catch(() => {});
    running.delete(id);
    onChange();
  }
  if (scheduled) await notify(item.name, checkMessage(matched));
}

function combineCheckSignals(abort, caller) {
  return caller ? AbortSignal.any([abort, caller]) : abort;
}

function canRunCheck(item, { paused, running }, { id, scheduled }) {
  return item?.kind === 'check' && !(scheduled && paused) && !running.has(id);
}

function assertCheckCanStart(running, scheduled) {
  if (scheduled && running.size > 1) throw new Error('Another workflow was active.');
}

function matchesSavedAddress(url, { origin, path }) {
  return url.origin === origin && url.pathname === path && !url.search && !url.hash;
}

function assertCheckAddress(url, expected) {
  if (!matchesSavedAddress(url, { origin: expected.origin, path: expected.pathname })) {
    throw new Error('The page redirected away from the saved address.');
  }
}

function createSchedules({ alarms, store, check, notify, cancelRecording }) {
  const { ready, state, get, mutate } = store;
  const alarmName = (id) => alarmPrefix + id;

  async function schedule(id, minutes) {
    if (minutes !== 0 && !periods.has(minutes)) throw new Error('Choose hourly, daily or weekly.');
    await mutate(({ items }) => {
      const item = items.find((item) => item.id === id);
      if (!item || item.kind === 'prompt') throw new Error('The workflow was removed.');
      if (minutes) {
        item.minutes = minutes;
        return () => alarms.create(alarmName(id), { delayInMinutes: minutes, periodInMinutes: minutes });
      }
      delete item.minutes;
      item.due = false;
      return () => alarms.clear(alarmName(id));
    });
  }

  async function onAlarm({ name }) {
    if (!name.startsWith(alarmPrefix)) return;
    await ready();
    if (state.paused) return;
    const id = name.slice(alarmPrefix.length);
    const item = get(id);
    if (!item?.minutes) return;
    if (item.kind === 'check') return check(id, { scheduled: true });
    await mutate(({ items }) => {
      const scheduled = items.find((entry) => entry.id === id);
      if (!scheduled?.minutes) return;
      scheduled.due = true;
      return () => notify(scheduled.name, { key: 'scheduledWorkflowReady' });
    });
  }

  return {
    schedule, onAlarm,
    restoreAlarms: () => restoreAlarms(store, alarms, alarmName),
    pause: () => pause(store, cancelRecording),
    resume: () => mutate((next) => { next.paused = false; }),
    remove: (id) => remove(store, id, { alarms, alarmName }),
  };
}

async function restoreAlarms({ ready, state }, alarms, alarmName) {
  await ready();
  for (const { id, minutes } of state.items) {
    if (minutes && !await alarms.get(alarmName(id))) {
      await alarms.create(alarmName(id), { delayInMinutes: minutes, periodInMinutes: minutes });
    }
  }
}

function pause({ state, mutate }, cancelRecording) {
  for (const abort of state.running.values()) abort.abort();
  cancelRecording();
  state.paused = true;
  return mutate((next) => { next.paused = true; });
}

function remove({ state, mutate }, id, { alarms, alarmName }) {
  state.running.get(id)?.abort();
  return mutate((next) => {
    next.items = next.items.filter((item) => item.id !== id);
    return () => alarms.clear(alarmName(id));
  });
}
