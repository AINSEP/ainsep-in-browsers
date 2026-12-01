import { safeUrl, webUrl } from './browser.js';

const storageKey = 'ainsepWorkflows';
const alarmPrefix = 'ainsep.workflow.';
const periods = new Set([60, 1440, 10080]);
const actionTools = { click: 'browser_click', type: 'browser_type', select: 'browser_select', upload: 'browser_upload' };
const wait = () => new Promise((resolve) => setTimeout(resolve, 220));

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

export function createWorkflows({ browser, controller, storage, alarms, notify = () => {}, onChange }) {
  let items = [];
  let paused = false;
  let recording;
  let queue = Promise.resolve();
  const running = new Map();

  const ready = storage.get(storageKey).then(({ [storageKey]: data }) => {
    items = data?.items ?? [];
    paused = data?.paused === true;
  });

  function mutate(operation) {
    const task = queue.then(async () => {
      await ready;
      const result = await operation();
      await storage.set({ [storageKey]: { items, paused } });
      onChange();
      return result;
    });
    queue = task.catch(() => {});
    return task;
  }

  const get = (id) => items.find((item) => item.id === id);
  const alarmName = (id) => alarmPrefix + id;

  async function documentAt(tabId, origin, signal, expectedPath) {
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

  async function activeShared(tabId, panel, { own = false } = {}) {
    const tab = await browser.tab(tabId);
    const active = controller.stateFor(panel, tab).active;
    if (!active?.owner || (own && active.owner !== panel)) throw new Error('Share this tab with the sidebar first.');
    const url = webUrl(tab.url);
    if (!url || !await browser.hasAccess(url)) throw new Error('This site has not been shared.');
    return { tab, url };
  }

  async function start({ tabId, panel }) {
    const { url } = await activeShared(tabId, panel);
    if (recording || running.size) throw new Error('Finish the current workflow first.');
    if (url.search || url.hash) throw new Error('Open a starting page with no query or fragment before recording.');
    const draft = { id: crypto.randomUUID(), tabId, origin: url.origin, startPath: localPath(url.pathname), steps: [] };
    recording = draft;
    try {
      const entry = await documentAt(tabId, url.origin);
      await arm(draft, entry.documentId);
      if (recording !== draft) disarm(draft);
    } catch (error) {
      if (recording === draft) recording = undefined;
      throw error;
    } finally {
      onChange();
    }
  }

  function record(operation) {
    if (recording?.tabId !== operation.tabId || recording.origin !== operation.origin || recording.steps.length >= 20) return;
    const { action, role, label, option, path } = operation;
    if (typeof path !== 'string') return;
    const step = action === 'navigate' ? { action, path } : { action, path, role, label, option };
    if (action === 'navigate' && JSON.stringify(recording.steps.at(-1)) === JSON.stringify(step)) return;
    recording.steps.push(step);
    onChange();
  }

  async function arm(draft, documentId) {
    if (recording !== draft || draft.documentId === documentId) return;
    draft.documentId = documentId;
    await browser.run(draft.tabId, documentId, { kind: 'record-start', origin: draft.origin, recordingId: draft.id });
    if (recording !== draft) disarm(draft);
  }

  function disarm(draft) {
    if (draft?.documentId) {
      browser.run(draft.tabId, draft.documentId, { kind: 'record-stop', origin: draft.origin, recordingId: draft.id }).catch(() => {});
    }
  }

  function receive(message, sender) {
    const draft = recording;
    const url = webUrl(sender.url);
    if (!draft || draft.id !== message.id || draft.tabId !== sender.tab?.id || draft.documentId !== sender.documentId
      || sender.frameId !== 0 || url?.origin !== draft.origin || url.search || url.hash
      || !controller.stateFor('', sender.tab).active?.owner || !Object.hasOwn(actionTools, message.action)) return;
    if (typeof message.role !== 'string' || typeof message.label !== 'string'
      || !message.label || message.role.length > 80 || message.label.length > 160) return;
    if (message.action === 'select' && (typeof message.option !== 'string' || !message.option || message.option.length > 160)) return;
    record({ tabId: draft.tabId, origin: draft.origin, path: url.pathname, action: message.action, role: message.role, label: message.label, option: message.option });
  }

  async function pageLoaded(event) {
    const draft = recording;
    if (!draft || event.frameId !== 0 || event.tabId !== draft.tabId || draft.documentId === event.documentId) return;
    const url = webUrl(event.url);
    if (!url || url.origin !== draft.origin || url.search || url.hash) return;
    const tab = await browser.tab(draft.tabId);
    if (recording !== draft || !controller.stateFor('', tab).active?.owner || tab.url !== url.href) return;
    record({ tabId: draft.tabId, origin: draft.origin, action: 'navigate', path: localPath(url.pathname) });
    await arm(draft, event.documentId);
  }

  async function saveRecording(name) {
    const draft = recording;
    const title = shortText(name, 80, 'a workflow name');
    if (!draft?.steps.length) throw new Error('Record at least one action first.');
    const item = { id: crypto.randomUUID(), kind: 'recipe', name: title, origin: draft.origin, path: draft.startPath, steps: draft.steps };
    await mutate(() => {
      if (recording !== draft) throw new Error('Recording has already ended.');
      if (items.length >= 24) throw new Error('Remove an older workflow first.');
      items = [...items, item];
      recording = undefined;
      disarm(draft);
    });
  }

  function cancelRecording() {
    const draft = recording;
    recording = undefined;
    disarm(draft);
    onChange();
  }

  async function createCheck({ tabId, panel, name, phrase }) {
    const { url } = await activeShared(tabId, panel);
    if (url.search || url.hash) throw new Error('Choose a page with no query or fragment for a scheduled check.');
    const item = {
      id: crypto.randomUUID(), kind: 'check', name: shortText(name, 80, 'a check name'),
      phrase: shortText(phrase, 180, 'a phrase to look for'), origin: url.origin, path: localPath(url.pathname),
    };
    await mutate(() => {
      if (items.length >= 24) throw new Error('Remove an older workflow first.');
      items = [...items, item];
    });
  }

  async function replay({ id, tabId, panel, values = {}, signal }) {
    await ready;
    const item = get(id);
    if (item?.kind !== 'recipe') throw new Error('The recorded workflow was removed.');
    if (recording || running.size) throw new Error('Finish the current workflow first.');
    const { url } = await activeShared(tabId, panel, { own: true });
    if (url.origin !== item.origin || url.pathname !== item.path || url.search || url.hash) {
      throw new Error(`Open and share the recorded start page at ${item.origin}${item.path}.`);
    }
    const abort = new AbortController();
    running.set(id, abort);
    onChange();
    const currentSignal = AbortSignal.any(signal ? [signal, abort.signal] : [abort.signal]);
    let steps = 0;
    try {
      for (const [index, step] of item.steps.entries()) {
        currentSignal.throwIfAborted();
        if (step.action === 'navigate') {
          const next = new URL(localPath(step.path), item.origin);
          const page = await documentAt(tabId, item.origin, currentSignal);
          if (page.url.href !== next.href) {
            await controller.call(panel, 'browser_navigate', { tabId, url: next.href }, currentSignal);
            await documentAt(tabId, item.origin, currentSignal, next.pathname);
          }
        } else {
          const page = await documentAt(tabId, item.origin, currentSignal, step.path);
          if (page.url.search || page.url.hash) throw new Error('The tab is outside the recorded page.');
          const snapshot = await controller.call(panel, 'browser_snapshot', { tabId }, currentSignal);
          const matches = snapshot.frames.flatMap(({ elements }) => elements)
            .filter(({ role, label }) => role === step.role && label === step.label);
          if (matches.length !== 1 || snapshot.frames.some(({ omitted }) => omitted)) {
            throw new Error(`A unique target could not be verified for “${step.label}”.`);
          }
          const args = { tabId, ref: matches[0].ref };
          if (step.action === 'select') args.label = step.option;
          if (step.action === 'type') args.text = shortText(values[index], 2048, `text for “${step.label}”`);
          if (step.action === 'upload') {
            const { files } = await controller.call(panel, 'browser_list_attachments', { tabId }, currentSignal);
            if (!files.length) throw new Error('Select the files for this workflow in the sidebar.');
            args.fileIds = files.map(({ id }) => id);
          }
          const receipt = await controller.call(panel, actionTools[step.action], args, currentSignal);
          if (receipt.dispatched !== true) throw new Error('Delivery could not be confirmed. Check the page before continuing.');
        }
        steps++;
      }
      await storeOutcome(id, `Completed ${steps} steps.`);
      return { steps };
    } catch (error) {
      await storeOutcome(id, `Stopped after ${steps} steps. ${error.message}`);
      throw error;
    } finally {
      running.delete(id);
      onChange();
    }
  }

  function storeOutcome(id, status) {
    return mutate(() => {
      const item = get(id);
      if (item) {
        item.outcome = { at: Date.now(), status };
        item.due = false;
      }
    });
  }

  async function check(id, { scheduled = false } = {}) {
    await ready;
    const item = get(id);
    if (!item || item.kind !== 'check' || (scheduled && paused) || running.has(id)) return;
    const url = new URL(localPath(item.path), item.origin);
    const abort = new AbortController();
    running.set(id, abort);
    onChange();
    let tab;
    try {
      if (scheduled && running.size > 1) throw new Error('Another workflow was active.');
      if (!await browser.hasAccess(url)) throw new Error('The site permission was revoked.');
      abort.signal.throwIfAborted();
      tab = await browser.openBackgroundTab(url.href);
      const page = await documentAt(tab.id, url.origin, abort.signal);
      abort.signal.throwIfAborted();
      if (page.url.origin !== url.origin || page.url.pathname !== url.pathname || page.url.search || page.url.hash) {
        throw new Error('The page redirected away from the saved address.');
      }
      if (!await browser.hasAccess(page.url)) throw new Error('The site permission was revoked.');
      const result = await browser.run(tab.id, page.documentId, { kind: 'check', origin: url.origin, phrase: item.phrase });
      abort.signal.throwIfAborted();
      const status = result.matched ? 'Phrase found.' : 'Phrase not found in the first 80,000 page characters.';
      await storeOutcome(id, status);
      if (scheduled) await notify(item.name, status);
    } catch (error) {
      await storeOutcome(id, `Check stopped. ${error.message}`);
    } finally {
      if (tab?.id) await browser.closeTab(tab.id).catch(() => {});
      running.delete(id);
      onChange();
    }
  }

  async function schedule(id, minutes) {
    if (minutes !== 0 && !periods.has(minutes)) throw new Error('Choose hourly, daily or weekly.');
    await mutate(async () => {
      const item = get(id);
      if (!item) throw new Error('The workflow was removed.');
      if (minutes) {
        await alarms.create(alarmName(id), { delayInMinutes: minutes, periodInMinutes: minutes });
        item.minutes = minutes;
      } else {
        await alarms.clear(alarmName(id));
        delete item.minutes;
        item.due = false;
      }
    });
  }

  async function onAlarm({ name }) {
    if (!name.startsWith(alarmPrefix)) return;
    await ready;
    if (paused) return;
    const id = name.slice(alarmPrefix.length);
    const item = get(id);
    if (!item?.minutes) return;
    if (item.kind === 'check') return check(id, { scheduled: true });
    await mutate(() => { item.due = true; });
    await notify(item.name, 'Scheduled workflow is ready to run with your approval.');
  }

  async function restoreAlarms() {
    await ready;
    for (const { id, minutes } of items) {
      if (minutes && !await alarms.get(alarmName(id))) {
        await alarms.create(alarmName(id), { delayInMinutes: minutes, periodInMinutes: minutes });
      }
    }
  }

  function pause() {
    for (const abort of running.values()) abort.abort();
    cancelRecording();
    paused = true;
    return mutate(() => { paused = true; });
  }

  function remove(id) {
    running.get(id)?.abort();
    return mutate(async () => {
      await alarms.clear(alarmName(id));
      items = items.filter((item) => item.id !== id);
    });
  }

  function resume() {
    return mutate(() => { paused = false; });
  }

  async function state() {
    await ready;
    return { paused, items, running: [...running.keys()], recording: recording && { origin: recording.origin, tabId: recording.tabId, count: recording.steps.length } };
  }

  return { start, record, receive, pageLoaded, saveRecording, cancelRecording, createCheck, replay, check, schedule, onAlarm, restoreAlarms, pause, resume, remove, state };
}
