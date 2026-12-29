import { checkMessage } from './sidebar-check-copy.js';
import { bindShortcuts } from './shortcuts.js';
import { alertSidebar } from './alerts.js';
import { wholeOutline } from './outline-pages.js';
import { addressPrefix, webUrl } from './urls.js';

const storageKey = 'ainsepWorkflows';
const alarmPrefix = 'ainsep.workflow.';
const actionTools = {
  click: 'browser_click', type: 'browser_type', select: 'browser_select', upload: 'browser_upload',
  press: 'browser_press', check: 'browser_check',
};
// The page's own recorder sends only these. Key presses and check states come from agent actions.
const pageActions = new Set(['click', 'type', 'select', 'upload']);

function localPath(value) {
  // A backslash before the query reads as a slash and could name another host.
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /^[^?#]*\\/.test(value)) {
    throw new Error('This URL cannot be saved as a workflow path.');
  }
  return value;
}

// A saved address keeps its query and fragment, which often decide which page opens.
function savedPath({ pathname, search, hash }) {
  return `${pathname}${search}${hash}`;
}

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Enter ${label}.`);
  return value.trim();
}

export function createWorkflows(ports, options = {}) {
  const { browser, storage, alarms } = ports;
  const { controller, onChange, now = () => Date.now(), setTimeout: setTimer = setTimeout, newId = () => crypto.randomUUID() } = options;
  const store = createStore(storage, { onChange, now });
  const { state } = store;
  const wait = () => new Promise((resolve) => setTimer(resolve, 220));
  const documentAt = (tabId, options) => findDocument({ browser, wait }, tabId, options);
  const activeShared = (tabId, options) => sharedTab({ browser, controller }, tabId, options);
  const recorder = createRecorder({ browser, controller, state, onChange, now });
  const recording = createRecordingCommands({ activeShared, documentAt, store, recorder, newId, onChange });
  const replay = createReplay({ controller, activeShared, documentAt, store, onChange });
  const notify = (title, message) => alertSidebar(ports, { title, message, suffix: newId() });
  const check = (id, options) => runCheck({ browser, documentAt, store, onChange, notify }, id, options);
  const schedules = createSchedules({ alarms, store, check, notify, cancelRecording: recording.cancelRecording });
  const create = (details) => createCheck(store, { activeShared, newId, installAlarm: schedules.installAlarm }, details);
  return {
    ...recording,
    createCheck: create,
    tabReleased(tabId) {
      if (state.recording?.tabId === tabId) recording.cancelRecording();
    },
    record: recorder.record,
    receive: recorder.receive,
    pageLoaded: recorder.pageLoaded,
    ...schedules,
    runningCounts: () => ({ workflows: state.running.size, recordings: Number(Boolean(state.recording)) }),
    shortcut: bindShortcuts(store, { replay, check, remove: schedules.remove, newId, localPath, createCheck: create, schedules, recording }),
    check,
    replay,
    async state() {
      await store.ready();
      const { paused, items, running, recording } = state;
      return { paused, items, running: [...running.keys()], recording: recording && { origin: recording.origin, tabId: recording.tabId, count: recording.steps.length } };
    },
  };
}

async function loadSavedWorkflows({ trusted, local }) {
  let { [storageKey]: data } = await trusted.get(storageKey);
  if (data === undefined) {
    const { [storageKey]: legacy } = await local.get(storageKey);
    // An empty record marks migration complete too, so later local values are never imported.
    data = legacy ?? { items: [], paused: false };
    await trusted.set({ [storageKey]: data });
  }
  // A crash or failed removal can leave a local copy. Only the trusted record is now authoritative.
  await local.remove(storageKey).catch(() => {});
  return data;
}

function createStore(storage, { onChange, now }) {
  const state = { items: [], paused: false, recording: undefined, running: new Map() };
  let loading;
  let queue = Promise.resolve();
  const ready = () => loading ??= loadSavedWorkflows(storage).then((data) => {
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
      await storage.trusted.set({ [storageKey]: next });
      Object.assign(state, next);
      onChange();
      await afterSave?.();
    });
  }

  function replaceItems(update) {
    return enqueue(async () => {
      const { items, result, afterSave } = update(state.items);
      await storage.trusted.set({ [storageKey]: { items, paused: state.paused } });
      state.items = items;
      const completion = afterSave?.();
      onChange();
      await completion;
      return result;
    });
  }

  const storeOutcome = (id, copy, matched = undefined) => recordOutcome({ mutate, now }, id, { copy, matched });
  return { state, get, enqueue, mutate, ready, storeOutcome, replaceItems };
}

function recordOutcome({ mutate, now }, id, { copy, matched }) {
    let outcome;
    return mutate(({ items }) => {
      const item = items.find((item) => item.id === id);
      if (item) {
        outcome = { at: now(), copy, ...(matched !== undefined && { matched }) };
        item.outcome = outcome;
        item.due = false;
      }
    }).then(() => outcome);
  }

/**
 * @param {{browser: object, wait: () => Promise<unknown>}} services
 * @param {number} tabId
 * @param {{origin: string, signal?: AbortSignal, expectedPath?: string, initialBlank?: boolean}} options
 */
async function findDocument({ browser, wait }, tabId, options) {
  const { signal, ...target } = options;
  // At 220 ms a try this gives a slow page about 30 seconds.
  for (let attempt = 0; attempt < 136; attempt++) {
    signal?.throwIfAborted();
    const page = await completedDocument(browser, tabId, target);
    if (page) return page;
    await wait();
  }
  throw new Error('The page did not finish loading.');
}

async function completedDocument(browser, tabId, { origin, expectedPath = undefined, initialBlank = false }) {
  const tab = await browser.tab(tabId);
  if (!canReadWorkflowTab(tab, initialBlank)) return;
  const url = webUrl(tab.url);
  if (!url || url.origin !== origin) throw new Error('The tab is outside the saved site.');
  if (expectedPath !== undefined && savedPath(url) !== expectedPath) return;
  const documentId = matchingWorkflowFrame(await browser.frames(tabId), url.href);
  if (documentId) return { url, documentId };
}

function canReadWorkflowTab(tab, initialBlank) {
  // Firefox can briefly report the new tab's initial blank document as complete before the requested URL commits.
  return tab?.status === 'complete' && (!initialBlank || tab.url !== 'about:blank');
}

function matchingWorkflowFrame(frames, href) {
  return frames?.find(({ frameId, documentLifecycle, documentId, url }) =>
    frameId === 0 && documentLifecycle === 'active' && documentId && url === href)?.documentId;
}

async function sharedTab({ browser, controller }, tabId, { panel, own }) {
  const tab = await browser.tab(tabId);
  const active = controller.stateFor(panel, tab).active;
  if (!active?.owner || (own && active.owner !== panel)) throw new Error('Share this tab with the sidebar first.');
  const url = webUrl(tab.url);
  if (!url || !await browser.hasAccess(url)) throw new Error('This site has not been shared.');
  return { tab, url, owner: active.owner };
}

// A trusted browser event normally reaches the recorder just before its controller action receipt.
const sharedEventMs = 300;

function matchesEarlier(draft, { step, source, at }) {
  draft.recent = draft.recent.filter((event) => at - event.at <= sharedEventMs);
  const key = JSON.stringify(step);
  const opposite = draft.recent.findIndex((event) => event.key === key && event.source !== source);
  if (opposite < 0) {
    draft.recent.push({ key, source, at });
    return false;
  }
  draft.recent.splice(opposite, 1);
  return true;
}

function appendRecorded(draft, operation, now) {
  const { action, path, source = 'controller' } = operation;
  if (typeof path !== 'string') return false;
  const step = action === 'navigate' ? { action, path } : actionStep(operation);
  if (action === 'navigate' && JSON.stringify(draft.steps.at(-1)) === JSON.stringify(step)) return false;
  if (action !== 'navigate' && matchesEarlier(draft, { step, source, at: now() })) return false;
  draft.steps.push(step);
  return true;
}

function actionStep({ action, path, role, label, option, framed, input }) {
  return { action, path, role, label, option, ...(framed && { framed }), ...(input && { input }) };
}

function createRecorder({ browser, controller, state, onChange, now }) {
  function record(operation) {
    const draft = state.recording;
    if (!draft || draft.tabId !== operation.tabId || draft.origin !== operation.origin) return;
    if (appendRecorded(draft, operation, now)) onChange();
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
    receive: (...args) => receiveStep({ browser, controller, state, record }, ...args),
    pageLoaded: (event) => pageLoaded({ controller, browser, state, record, arm, disarm, onChange }, event),
  };
}

function disarmOrphan({ browser, controller }, { message, sender, url }) {
  if (sender.frameId !== 0 || !sender.documentId || !sender.tab?.id || !url) return;
  if (!controller.stateFor('', sender.tab).active?.owner) return;
  void browser.runInPage(sender.tab.id, sender.documentId, {
    kind: 'record-stop', origin: url.origin, recordingId: message.id,
  }).catch(() => {});
}

function receiveStep({ browser, controller, state, record }, message, sender) {
  const draft = state.recording;
  const url = webUrl(sender.url);
  if (!draft) return disarmOrphan({ browser, controller }, { message, sender, url });
  if (!matchesRecordingSender(draft, message, sender) || !recordingUrl(url, draft.origin)
    || controller.stateFor('', sender.tab).active?.owner !== draft.owner || !isRecordedAction(message)) return;
  record({ tabId: draft.tabId, origin: draft.origin, path: savedPath(url), action: message.action, role: message.role, label: message.label, option: message.option, source: 'page' });
}

function matchesRecordingSender(draft, message, sender) {
  return draft && draft.id === message.id && draft.tabId === sender.tab?.id
    && draft.documentId === sender.documentId && sender.frameId === 0;
}

function recordingUrl(url, origin) {
  return url && url.origin === origin;
}

function isRecordedAction(message) {
  if (!pageActions.has(message.action)) return false;
  if (typeof message.role !== 'string' || typeof message.label !== 'string'
    || !message.label) return false;
  return message.action !== 'select' || (typeof message.option === 'string' && !!message.option);
}

async function pageLoaded({ controller, browser, state, record, arm, disarm, onChange }, event) {
  const draft = state.recording;
  if (!draft || event.frameId !== 0 || event.tabId !== draft.tabId || draft.documentId === event.documentId) return;
  const tab = await browser.tab(draft.tabId);
  if (!continuesRecording({ controller, state, draft }, { tab, event })) return;
  const url = webUrl(event.url);
  if (!recordingUrl(url, draft.origin)) {
    interruptRecording({ state, disarm, onChange }, draft);
    return;
  }
  record({ tabId: draft.tabId, origin: draft.origin, action: 'navigate', path: localPath(savedPath(url)) });
  await arm(draft, event.documentId);
}

function continuesRecording({ controller, state, draft }, { tab, event }) {
  return state.recording === draft && tab?.url === event.url && controller.stateFor('', tab).active?.owner === draft.owner;
}

function interruptRecording({ state, disarm, onChange }, draft) {
  const reason = 'The recorded tab left its starting site.';
  state.interruptedRecording = { owner: draft.owner, receipt: { ...recordingStatus(draft), state: 'interrupted', reason } };
  state.recording = undefined;
  disarm(draft);
  onChange();
}

function createRecordingCommands({ activeShared, documentAt, store, recorder, newId, onChange }) {
  const { state } = store;
  const { arm, disarm } = recorder;

  async function start({ tabId, panel, own = false, signal }) {
    const { url, owner } = await activeShared(tabId, { panel, own });
    signal?.throwIfAborted();
    assertIdle(state);
    const draft = { id: newId(), owner, tabId, origin: url.origin, startPath: localPath(savedPath(url)), steps: [], recent: [] };
    state.interruptedRecording = undefined;
    state.recording = draft;
    try {
      const entry = await documentAt(tabId, { origin: url.origin, signal });
      await arm(draft, entry.documentId);
      signal?.throwIfAborted();
      if (state.recording !== draft) throw new Error('The workflow recording ended before it could start.');
    } catch (error) {
      if (state.recording === draft) state.recording = undefined;
      disarm(draft);
      throw error;
    } finally {
      onChange();
    }
    return recordingStatus(draft);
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
    agentCommands: (request) => recordingCall({ state, start, cancelRecording, save: (name) => saveRecording(store, { newId, disarm }, name) }, request),
  };
}

function recordingStatus(draft) {
  return { recordingId: draft.id, tabId: draft.tabId, state: 'recording', steps: draft.steps.length, origin: draft.origin };
}

function momentaryRecording(state, { owner, recordingId }) {
  const draft = state.recording;
  if (draft?.owner === owner && (!recordingId || draft.id === recordingId)) return recordingStatus(draft);
  const interrupted = state.interruptedRecording;
  if (interrupted?.owner === owner && (!recordingId || interrupted.receipt.recordingId === recordingId)) return interrupted.receipt;
  return { state: 'idle' };
}

async function recordingCall({ state, start, cancelRecording, save }, { input, owner, signal }) {
  const { action, tabId, recordingId, name } = input;
  if (action === 'record_start') return start({ tabId, panel: owner, own: true, signal });
  const status = momentaryRecording(state, { owner, recordingId });
  if (action === 'record_status') return status;
  if (status.state !== 'recording') throw new Error('That workflow recording has ended.');
  if (action === 'record_save') return save(name);
  cancelRecording();
  return { recordingId, state: 'discarded' };
}

function replayValues(steps) {
  return steps.flatMap(({ action }, index) => ['type', 'upload'].includes(action) ? [index] : []);
}

async function saveRecording({ state, replaceItems }, { newId, disarm }, name) {
  const draft = state.recording;
  const title = requiredText(name, 'a workflow name');
  if (!draft?.steps.length) throw new Error('Record at least one action first.');
  const item = { id: newId(), kind: 'recipe', name: title, origin: draft.origin, path: draft.startPath };
  return replaceItems((items) => {
    if (state.recording !== draft) throw new Error('Recording has already ended.');
    const steps = [...draft.steps];
    return {
      items: [...items, { ...item, steps }],
      result: { state: 'saved', id: item.id, kind: item.kind, name: title, steps: steps.length, valueSteps: replayValues(steps) },
      afterSave() {
        if (state.recording === draft) state.recording = undefined;
        disarm(draft);
      },
    };
  });
}

async function createCheck({ replaceItems }, { activeShared, newId, installAlarm }, { tabId, panel, name, phrase, minutes = 0, own = false }) {
  const { url } = await activeShared(tabId, { panel, own });
  const item = {
    // 0 minutes means no interval of its own.
    id: newId(), kind: 'check', name: requiredText(name, 'a check name'),
    phrase: requiredText(phrase, 'a phrase to look for'), origin: url.origin, path: localPath(savedPath(url)),
    ...(minutes && { minutes }),
  };
  return replaceItems((items) => ({ items: [...items, item], result: item, afterSave: minutes ? () => installAlarm(item.id, minutes) : undefined }));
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
        throw new Error(`Open and share the recorded start page at ${addressPrefix(item.origin)}${item.path}.`);
      }
      started = true;
      for (const [index, step] of item.steps.entries()) {
        currentSignal.throwIfAborted();
        const runStep = step.action === 'navigate' ? replayNavigation : replayAction;
        await runStep({ controller, documentAt }, { tabId, panel, item, step, currentSignal, values, index });
        steps++;
      }
      await storeOutcome(id, { key: 'workflowCompletedSteps', values: { count: steps } });
      return { steps };
    } catch (error) {
      if (started) await storeOutcome(id, { key: 'workflowStoppedSteps', values: { count: steps, message: error.message } });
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
 * @property {{action: string, path: string, role?: string, label?: string, option?: string, framed?: boolean, input?: object}} step
 * @property {AbortSignal} currentSignal
 * @property {Record<string, unknown>} values
 * @property {number} index
 */

async function replayNavigation({ controller, documentAt }, /** @type {ReplayStepOptions} */ { tabId, panel, item, step, currentSignal }) {
  const next = new URL(localPath(step.path), addressPrefix(item.origin));
  const page = await documentAt(tabId, { origin: item.origin, signal: currentSignal });
  if (page.url.href !== next.href) {
    await controller.call(panel, 'browser_navigate', { args: { tabId, url: next.href }, signal: currentSignal });
    await documentAt(tabId, { origin: item.origin, signal: currentSignal, expectedPath: savedPath(next) });
  }
}

async function replayAction({ controller, documentAt }, /** @type {ReplayStepOptions} */ options) {
  const { tabId, panel, item, step, currentSignal } = options;
  // Waits for the recorded address, including its query and fragment.
  await documentAt(tabId, { origin: item.origin, signal: currentSignal, expectedPath: step.path });
  const snapshot = await wholeOutline((more) =>
    controller.call(panel, 'browser_snapshot', { args: { tabId, ...more }, signal: currentSignal }));
  const ref = replayTarget(snapshot.frames, step);
  /** @type {Record<string, unknown>} */
  const args = { tabId, ref, ...step.input, ...await replayValue(controller, options) };
  const receipt = await controller.call(panel, actionTools[step.action], { args, signal: currentSignal });
  const enterLost = args.enter && receipt.enter?.dispatched !== true;
  if (receipt.dispatched !== true || enterLost) throw new Error('Delivery could not be confirmed. Check the page before continuing.');
}

// A step recorded inside a frame looks in the page's frames, and any other step looks in the page itself.
/** @param {any[]} frames @param {{role?: string, label?: string, framed?: boolean}} step */
function replayTarget(frames, { role, label, framed = false }) {
  const parts = frames.filter(({ frameId }) => (frameId !== 0) === framed);
  const matches = parts.flatMap(({ elements }) => elements)
    .filter((element) => element.role === role && element.label === label);
  // A long frame arrives in parts, and only its last part says whether elements were left out.
  const omitted = new Map(parts.map((part) => [part.frameId, part.omitted]));
  if (matches.length !== 1 || [...omitted.values()].some(Boolean)) {
    throw new Error(`A unique target could not be verified for “${label}”.`);
  }
  return matches[0].ref;
}

// Typed text, attached files and a dropdown choice complete the saved step.
async function replayValue(controller, /** @type {ReplayStepOptions} */ { tabId, panel, step, currentSignal, values, index }) {
  if (step.action === 'select') return step.option ? { label: step.option } : {};
  if (step.action === 'type') {
    requiredText(values[index], `text for “${step.label}”`);
    // The text goes in as given, so appended words keep their leading space.
    return { text: values[index] };
  }
  if (step.action !== 'upload') return {};
  const { files } = await controller.call(panel, 'browser_list_attachments', { args: { tabId }, signal: currentSignal });
  if (!files.length) throw new Error('Select the files for this workflow in the sidebar.');
  return { fileIds: files.map(({ id }) => id) };
}

async function checkPage({ browser, documentAt }, { tab, url, item, signal }) {
  const page = await documentAt(tab.id, { origin: url.origin, signal, initialBlank: true });
  signal.throwIfAborted();
  assertCheckAddress(page.url, url);
  if (!await browser.hasAccess(page.url)) throw new Error('The site permission was revoked.');
  const result = await browser.runInPage(tab.id, page.documentId, { kind: 'check', origin: url.origin, phrase: item.phrase });
  signal.throwIfAborted();
  return Boolean(result.matched);
}

async function runCheck({ browser, documentAt, store, onChange, notify }, id, options = /** @type {{scheduled?: boolean, signal?: AbortSignal}} */ ({})) {
  const { scheduled = false, signal } = options;
  const { state, get, ready, storeOutcome } = store;
  const { running } = state;
  await ready();
  const item = get(id);
  if (running.has(id)) return { running: true };
  if (!canRunCheck(item, state, scheduled)) return { running: false };
  const url = new URL(localPath(item.path), addressPrefix(item.origin));
  const abort = new AbortController();
  const currentSignal = combineCheckSignals(abort.signal, signal);
  running.set(id, abort);
  onChange();
  let tab;
  let outcome;
  try {
    assertCheckCanStart(running, scheduled);
    if (!await browser.hasAccess(url)) throw new Error('The site permission was revoked.');
    currentSignal.throwIfAborted();
    tab = await browser.openBackgroundTab(url.href);
    const matched = await checkPage({ browser, documentAt }, { tab, url, item, signal: currentSignal });
    outcome = await storeOutcome(id, checkMessage(matched), matched);
  } catch (error) {
    const copy = { key: 'checkStopped', values: { message: error.message } };
    return { running: false, outcome: await storeOutcome(id, copy) };
  } finally {
    if (tab?.id) await browser.closeTab(tab.id).catch(() => {});
    running.delete(id);
    onChange();
  }
  await notifyScheduledOutcome(notify, item, { scheduled, outcome });
  return { running: false, outcome };
}

function notifyScheduledOutcome(notify, item, { scheduled, outcome }) {
  if (scheduled && outcome) return notify(item.name, checkMessage(outcome.matched));
}

function combineCheckSignals(abort, caller) {
  return caller ? AbortSignal.any([abort, caller]) : abort;
}

function canRunCheck(item, { paused }, scheduled) {
  return item?.kind === 'check' && !(scheduled && paused);
}

function assertCheckCanStart(running, scheduled) {
  if (scheduled && running.size > 1) throw new Error('Another workflow was active.');
}

function matchesSavedAddress(url, { origin, path }) {
  return url.origin === origin && savedPath(url) === path;
}

function assertCheckAddress(url, expected) {
  if (!matchesSavedAddress(url, { origin: expected.origin, path: savedPath(expected) })) {
    throw new Error('The page redirected away from the saved address.');
  }
}

function createSchedules({ alarms, store, check, notify, cancelRecording }) {
  const { ready, state, get, enqueue, mutate } = store;
  const alarmName = (id) => alarmPrefix + id;
  const installAlarm = (id, minutes) => alarms.create(alarmName(id), { delayInMinutes: minutes, periodInMinutes: minutes });

  async function schedule(id, minutes) {
    if (!Number.isInteger(minutes) || minutes < 0) throw new Error('Enter a whole number of minutes.');
    await mutate(({ items }) => {
      const item = items.find((item) => item.id === id);
      if (!item || item.kind === 'prompt') throw new Error('The workflow was removed.');
      if (minutes) {
        item.minutes = minutes;
        return () => installAlarm(id, minutes);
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
    schedule, onAlarm, installAlarm,
    restoreAlarms: () => enqueue(() => restoreAlarms(state, alarms, alarmName)),
    pause: () => pause(store, cancelRecording),
    resume: () => mutate((next) => { next.paused = false; }),
    remove: (id) => remove(store, id, { alarms, alarmName }),
  };
}

async function restoreAlarms({ items }, alarms, alarmName) {
  for (const { id, minutes } of items) {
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
