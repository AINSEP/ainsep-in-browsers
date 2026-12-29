import assert from 'node:assert/strict';
import test from 'node:test';
import { englishWorkflowOutcome } from '../../../src/core/sidebar-check-copy.js';
import { createWorkflows } from '../../../src/core/workflows.js';

const origin = 'https://fixture.test';
const first = origin + '/start';
const storageKey = 'ainsepWorkflows';
const panel = 'panel:test';
const active = { id: 7, url: first, status: 'complete' };
const scheduleName = (id) => `ainsep.workflow.${id}`;

test('shortcut filters page through saved prompts and preserve prompt content for get and run', async () => {
  const prompts = Array.from({ length: 27 }, (_, index) => ({ id: `prompt-${index}`, kind: 'prompt', name: `Prompt ${index}`, prompt: `Content for ${index}` }));
  const check = { id: 'check', kind: 'check', name: 'Inventory', origin, path: '/start', phrase: 'ready' };
  const { workflows } = fixture({ [storageKey]: { items: [check, ...prompts] } });
  const invoke = (action, fields) => workflows.shortcut({ input: { action, ...fields }, owner: panel });
  const firstPage = await invoke('list', { kind: 'prompt' });
  assert.equal(firstPage.shortcuts.length, 25);
  const nextPage = await invoke('list', { kind: 'prompt', offset: firstPage.nextOffset });
  assert.deepEqual(nextPage.shortcuts.map(({ id }) => id), ['prompt-25', 'prompt-26']);
  assert.equal((await invoke('list', { offset: 0 })).shortcuts[0].id, 'check');
  assert.equal((await invoke('get', { shortcutId: 'prompt-25' })).prompt, 'Content for 25');
  assert.equal((await invoke('run', { shortcutId: 'prompt-25' })).prompt, 'Content for 25');
  const renamed = await invoke('edit', { shortcutId: 'check', name: 'x'.repeat(5_000) });
  assert.equal(renamed.name.length, 5_000, 'a renamed check keeps a long name');
});

test('a recorded action replays on a start page with a query', async () => {
  const item = { id: 'filtered', kind: 'recipe', name: 'Filtered', origin, path: '/start?filter=1', steps: [
    { action: 'click', path: '/start?filter=1', role: 'button', label: 'Go' },
  ] };
  const { workflows, tabs, state, calls } = fixture({ [storageKey]: { items: [item] } });
  tabs.get(7).url = first + '?filter=1';
  state.elements = [{ role: 'button', label: 'Go', ref: 'ref' }];
  await workflows.replay({ id: item.id, tabId: 7, panel });
  assert.equal(calls.length, 2, 'read the page, then act on it');
});

test('agent recordings keep queries and identify an interrupted recording to its owner', async () => {
  const { workflows, tabs } = fixture();
  const invoke = (action, fields) => workflows.shortcut({ input: { action, ...fields }, owner: panel });
  const handle = await invoke('record_start', { tabId: 7 });
  workflows.record({ tabId: 7, origin, action: 'click', path: '/start', role: 'button', label: 'Run' });
  const move = async (url) => {
    tabs.get(7).url = url;
    await workflows.pageLoaded({ tabId: 7, frameId: 0, url, documentId: 'replacement' });
  };
  await move(first + '?filter=example');
  const saved = await invoke('record_save', { recordingId: handle.recordingId, name: 'Fixture workflow' });
  assert.equal(saved.unsupported, undefined, 'a query is part of the address a workflow replays');
  await move(first);
  const next = await invoke('record_start', { tabId: 7 });
  await move('https://other.test/');
  assert.equal((await invoke('record_status', { recordingId: next.recordingId })).state, 'interrupted');
  await assert.rejects(invoke('record_save', { recordingId: next.recordingId, name: 'Fixture workflow' }), /ended/);
  const peer = await workflows.shortcut({ input: { action: 'record_status' }, owner: 'different-owner' });
  assert.deepEqual(peer, { state: 'idle' });
  await move(first);
  const opened = await invoke('record_start', { tabId: 7 });
  assert.equal((await invoke('record_discard', { recordingId: opened.recordingId })).state, 'discarded');
});

// The outline holds the same elements in an embedded frame and in the page itself.
function snapshotOf({ elements = [], frameOmitted = true, omitted = false }) {
  return { frames: [{ frameId: 1, elements, omitted: frameOmitted }, { frameId: 0, elements, omitted }] };
}

function fixture(data = {}, { setTimeout, withNotifications = true } = {}) {
  const stored = structuredClone(data);
  const tabs = new Map([[active.id, { ...active }]]);
  const alarmsByName = new Map();
  const probes = [];
  const notices = [];
  const closed = [];
  const calls = [];
  const state = { owner: panel, access: true, match: true };
  const browser = {
    async tab(id) { return tabs.get(id); },
    async hasAccess() { return state.access; },
    async frames(id) {
      return [{ frameId: 0, documentId: `document-${id}`, documentLifecycle: 'active', url: tabs.get(id).url }];
    },
    async runInPage(tabId, documentId, operation) {
      probes.push({ tabId, documentId, ...operation });
      return { matched: state.match };
    },
    async openBackgroundTab(url) {
      const tab = { id: 8, url, status: 'complete' };
      tabs.set(tab.id, tab);
      return tab;
    },
    async closeTab(id) { closed.push(id); tabs.delete(id); },
  };
  const controller = {
    stateFor: () => ({ active: { owner: state.owner } }),
    async call(owner, name, { args, signal } = {}) {
      assert.equal(owner, panel, 'replay calls stay with the owning panel');
      assert.equal(signal.aborted, false, 'replay passes a live cancellation signal');
      calls.push({ name, args });
      if (name === 'browser_navigate') tabs.get(args.tabId).url = args.url;
      if (name === 'browser_snapshot') return snapshotOf(state);
      if (name === 'browser_list_attachments') return { files: state.files ?? [] };
      return { dispatched: state.dispatched ?? true, ...(state.enter && { enter: state.enter }) };
    },
  };
  const alarms = {
    async get(key) { return alarmsByName.get(key); },
    async create(key, entry) { alarmsByName.set(key, entry); },
    async clear(key) { alarmsByName.delete(key); },
  };
  const workflows = createWorkflows({
    browser, alarms,
    storage: { local: { async get() { return {}; }, async remove() {} }, trusted: {
      async get(key) {
        if (state.loadError) throw state.loadError;
        return { [key]: stored[key] };
      },
      async set(change) {
        if (state.storageError) throw state.storageError;
        await state.beforeStore?.();
        Object.assign(stored, structuredClone(change));
      },
    } },
    notifications: withNotifications ? { async show(title, text, id) {
    if (state.noticeError) throw state.noticeError;
    state.lastNotificationId = id;
    notices.push([title, text]);
  } } : undefined,
  }, { controller, setTimeout, onChange() {} });
  return { workflows, stored, tabs, browser, state, probes, calls, notices, alarms, alarmsByName, closed };
}

test('workflows bind recording to the current top document and persist only bounded replay data', async () => {
  const { workflows, tabs, state, probes, stored } = fixture();
  state.owner = undefined;
  await assert.rejects(workflows.start({ tabId: 7, panel }), /Share this tab/);
  state.owner = panel;
  await workflows.start({ tabId: 7, panel });
  await assert.rejects(workflows.start({ tabId: 7, panel }), /Finish the current workflow/);
  await assert.rejects(workflows.saveRecording(''), /name/);
  await assert.rejects(workflows.saveRecording('Empty'), /Record at least one/);
  const id = probes[0].recordingId;
  const sender = { tab: active, url: first, documentId: 'document-7', frameId: 0 };
  const step = { id, action: 'type', role: 'textbox', label: 'Display name', text: 'A value entered in the fixture' };
  for (const wrong of [
    { ...sender, tab: { id: 8 } }, { ...sender, tab: undefined }, { ...sender, documentId: 'stale' },
    { ...sender, frameId: 1 },
    { ...sender, url: 'https://other.test/start' }, { ...sender, url: 'about:blank' },
  ]) workflows.receive(step, wrong);
  for (const change of [
    { id: 'stale' }, { action: 'script' }, { role: null }, { label: null }, { label: '' },
    ...[null, ''].map((option) => ({ action: 'select', option })),
  ]) workflows.receive({ ...step, ...change }, sender);
  state.owner = undefined;
  workflows.receive(step, sender);
  assert.equal((await workflows.state()).recording.count, 0, 'only accept valid steps from a shared top document');
  state.owner = panel;
  workflows.receive(step, sender);
  workflows.receive({ ...step, action: 'select', role: 'combobox', label: 'Plan', option: 'Basic' }, sender);
  const path = '/second';
  tabs.get(7).url = origin + path;
  const navigation = { tabId: 7, documentId: 'second', frameId: 0, url: origin + path };
  await workflows.pageLoaded({ ...navigation, frameId: 1 });
  await workflows.pageLoaded({ ...navigation, tabId: 8 });
  await workflows.pageLoaded({ ...navigation, url: 'about:blank' });
  await workflows.pageLoaded({ ...navigation, url: origin + '/second#private' });
  await workflows.pageLoaded({ ...navigation, url: origin + '/inconsistent' });
  await workflows.pageLoaded(navigation);
  await workflows.pageLoaded(navigation);
  assert.equal((await workflows.state()).recording.count, 3, 'keep the typed target, selected option, and navigation');
  await workflows.saveRecording(' Save display name ');
  const [item] = stored[storageKey].items;
  assert.equal(item.name, 'Save display name');
  assert.deepEqual(item.steps, [
    { action: 'type', path: '/start', role: 'textbox', label: 'Display name', option: undefined },
    { action: 'select', path: '/start', role: 'combobox', label: 'Plan', option: 'Basic' },
    { action: 'navigate', path },
  ]);
  assert.deepEqual(probes.map(({ kind, documentId }) => [kind, documentId]), [
    ['record-start', 'document-7'], ['record-start', 'second'], ['record-stop', 'second'],
  ]);
  assert.equal((await workflows.state()).recording, undefined);
  workflows.receive(step, { ...sender, frameId: 1 });
  state.owner = undefined;
  workflows.receive(step, sender);
  assert.equal(probes.length, 3, 'ignore messages from a document whose tab share has ended');
  state.owner = panel;
  workflows.receive(step, sender);
  await workflows.pageLoaded(navigation);
  assert.equal(probes.at(-1).kind, 'record-stop', 'remove a stale recorder on the next eligible page message');
});

test('scheduled checks restore alarms, close their private tabs, and report only bounded outcomes', async () => {
  const original = fixture();
  await original.workflows.createCheck({ tabId: 7, panel, name: 'Inventory', phrase: 'in stock' });
  const id = (await original.workflows.state()).items[0].id;
  await assert.rejects(original.workflows.schedule(id, 1.5), /whole number/);
  await assert.rejects(original.workflows.schedule(id, -1), /whole number/);
  await original.workflows.schedule(id, 5);
  assert.deepEqual(original.alarmsByName.get(scheduleName(id)), { delayInMinutes: 5, periodInMinutes: 5 });
  await assert.rejects(original.workflows.schedule('missing', 60), /removed/);
  await original.workflows.schedule(id, 60);
  assert.deepEqual(original.alarmsByName.get(scheduleName(id)), { delayInMinutes: 60, periodInMinutes: 60 });

  const { workflows, probes, state, notices, alarmsByName, closed } = fixture(original.stored);
  await workflows.restoreAlarms();
  await workflows.restoreAlarms();
  assert.equal(alarmsByName.size, 1);
  await workflows.onAlarm({ name: 'unrelated' });
  await workflows.onAlarm({ name: scheduleName('missing') });
  await workflows.pause();
  await workflows.onAlarm({ name: scheduleName(id) });
  assert.deepEqual(probes, []);
  await workflows.resume();
  await workflows.onAlarm({ name: scheduleName(id) });
  assert.equal(probes[0].kind, 'check');
  assert.equal(probes[0].phrase, 'in stock');
  assert.deepEqual(notices, [['Inventory', { key: 'phraseFound' }]]);
  assert.match(state.lastNotificationId, /^ainsep\.sidebar\.current\./);
  assert.deepEqual(closed, [8]);
  assert.equal(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, 'Phrase found.');
  state.match = false;
  await workflows.check(id);
  assert.equal(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, 'Phrase not found.');
  state.access = false;
  await workflows.check(id);
  assert.match(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, /site permission was revoked/);
  assert.deepEqual(closed, [8, 8]);
  await workflows.schedule(id, 0);
  assert.equal(alarmsByName.has(scheduleName(id)), false);
  await workflows.remove(id);
  assert.deepEqual((await workflows.state()).items, []);
});

test('a new background check waits through the complete initial blank document', async () => {
  const item = { id: 'inventory', kind: 'check', name: 'Inventory', origin, path: '/start', phrase: 'in stock' };
  const { workflows, browser, probes, closed } = fixture({ [storageKey]: { items: [item] } }, { setTimeout: (ready) => ready() });
  const tab = browser.tab;
  let provisional = true;
  browser.tab = async (id) => {
    if (id !== 8 || !provisional) return tab(id);
    provisional = false;
    return { id, url: 'about:blank', status: 'complete' };
  };
  const result = await workflows.check(item.id);
  assert.equal(result.outcome.matched, true);
  assert.equal(probes.length, 1);
  assert.deepEqual(closed, [8]);
});

test('pausing aborts a running workflow check and persists the paused state', async () => {
  const item = { id: 'inventory', kind: 'check', name: 'Inventory', origin, path: '/start', phrase: 'in stock' };
  const { workflows, stored, browser, closed } = fixture({ [storageKey]: { items: [item] } });
  const entered = Promise.withResolvers();
  const probe = Promise.withResolvers();
  browser.runInPage = () => {
    entered.resolve();
    return probe.promise;
  };

  const checking = workflows.check(item.id);
  await entered.promise;
  const running = await workflows.state();
  await workflows.pause();
  const paused = await workflows.state();
  probe.resolve({ matched: true });
  await checking;
  const finished = await workflows.state();

  assert.deepEqual(running.running, [item.id], 'have a check in progress before pausing');
  assert.equal(paused.paused, true, 'expose the paused state before the check settles');
  assert.equal(stored[storageKey].paused, true, 'persist the paused state');
  assert.equal(
    englishWorkflowOutcome(finished.items[0].outcome).status,
    'Check stopped. This operation was aborted',
    'record the abort instead of the completed probe result',
  );
  assert.deepEqual(finished.running, [], 'clear the aborted run from the running list');
  assert.deepEqual(closed, [8], 'close the check tab after aborting');
});

test('replay uses current unique control references and stops after uncertain delivery', async () => {
  const id = 'recipe';
  const steps = [
    { action: 'navigate', path: '/start' },
    { action: 'type', path: '/start', role: 'textbox', label: 'Name' },
    { action: 'select', path: '/start', role: 'combobox', label: 'Plan', option: 'Basic' },
    { action: 'upload', path: '/start', role: 'button', label: 'Attachment' },
  ];
  const { workflows, tabs, state, calls, notices } = fixture({ [storageKey]: {
    items: [{ id, kind: 'recipe', origin, path: '/start', name: 'Setup', minutes: 60, steps }],
  } });
  await workflows.onAlarm({ name: scheduleName(id) });
  assert.equal((await workflows.state()).items[0].due, true);
  assert.deepEqual(notices, [['Setup', { key: 'scheduledWorkflowReady' }]]);

  await assert.rejects(workflows.replay({ id: 'missing', tabId: 7, panel }), /removed/);
  state.owner = 'agent';
  await assert.rejects(workflows.replay({ id, tabId: 7, panel }), /Share this tab with the sidebar/);
  state.owner = panel;
  tabs.get(7).url = first + '?changed=1';
  await assert.rejects(workflows.replay({ id, tabId: 7, panel }), /recorded start page/);
  tabs.get(7).url = first;
  await assert.rejects(workflows.replay({ id, tabId: 7, panel }), /unique target/);
  assert.match(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, /Stopped after 1 step\./);
  state.elements = [
    { role: 'textbox', label: 'Name', ref: 'fresh-name' },
    { role: 'combobox', label: 'Plan', ref: 'fresh-plan' },
    { role: 'button', label: 'Attachment', ref: 'fresh-upload' },
  ];
  await assert.rejects(workflows.replay({ id, tabId: 7, panel }), /Enter text/);
  state.dispatched = false;
  await assert.rejects(workflows.replay({ id, tabId: 7, panel, values: { 1: 'Mina' } }), /Delivery could not be confirmed/);
  assert.equal(calls.at(-1).name, 'browser_type');
  state.dispatched = true;
  await assert.rejects(workflows.replay({ id, tabId: 7, panel, values: { 1: 'Mina' } }), /Select the files/);
  state.files = [{ id: 'explicit-attachment' }];
  assert.deepEqual(await workflows.replay({ id, tabId: 7, panel, values: { 1: 'Mina' } }), { steps: 4 });
  assert.deepEqual(calls.slice(-7), [
    { name: 'browser_snapshot', args: { tabId: 7 } },
    { name: 'browser_type', args: { tabId: 7, ref: 'fresh-name', text: 'Mina' } },
    { name: 'browser_snapshot', args: { tabId: 7 } },
    { name: 'browser_select', args: { tabId: 7, ref: 'fresh-plan', label: 'Basic' } },
    { name: 'browser_snapshot', args: { tabId: 7 } },
    { name: 'browser_list_attachments', args: { tabId: 7 } },
    { name: 'browser_upload', args: { tabId: 7, ref: 'fresh-upload', fileIds: ['explicit-attachment'] } },
  ]);
  assert.equal(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, 'Completed 4 steps.');
});

test('replay passes the saved inputs back and looks inside frames for a framed step', async () => {
  const step = (action, label, extra) => ({ action, path: '/start', role: 'textbox', label, ...extra });
  const steps = [
    step('press', 'Field', { input: { key: 'Escape', native: true } }),
    step('check', 'Field', { input: { checked: false }, framed: true }),
    step('select', 'Field', { input: { labels: ['North', 'South'] } }),
    step('type', 'Field', { input: { append: true, enter: true } }),
  ];
  const item = { id: 'inputs', kind: 'recipe', name: 'Inputs', origin, path: '/start', steps };
  const { workflows, state, calls } = fixture({ [storageKey]: { items: [item] } });
  state.elements = [{ role: 'textbox', label: 'Field', ref: 'fresh' }];
  const run = () => workflows.replay({ id: item.id, tabId: 7, panel, values: { 3: ' more' } });
  await assert.rejects(run(), /unique target/, 'a cut frame cannot prove the target is unique');
  state.frameOmitted = false;
  await assert.rejects(run(), /Delivery could not be confirmed/, 'Enter must be confirmed too');
  state.enter = { dispatched: true };
  calls.length = 0;
  assert.deepEqual(await run(), { steps: 4 });
  assert.deepEqual(calls.filter(({ name }) => name !== 'browser_snapshot'), [
    { name: 'browser_press', args: { tabId: 7, ref: 'fresh', key: 'Escape', native: true } },
    { name: 'browser_check', args: { tabId: 7, ref: 'fresh', checked: false } },
    { name: 'browser_select', args: { tabId: 7, ref: 'fresh', labels: ['North', 'South'] } },
    { name: 'browser_type', args: { tabId: 7, ref: 'fresh', append: true, enter: true, text: ' more' } },
  ]);
});

test('replay waits for the saved navigation and then resolves a fresh snapshot reference', async () => {
  const item = { id: 'route', kind: 'recipe', name: 'Route', origin, path: '/start', steps: [
    { action: 'navigate', path: '/next' },
    { action: 'click', path: '/next', role: 'button', label: 'Continue' },
  ] };
  const { workflows, browser, tabs, state, calls } = fixture(
    { [storageKey]: { items: [item] } }, { setTimeout: (ready) => ready() },
  );
  for (const url of [origin + '/different', first + '#private', 'https://other.test/start']) {
    tabs.get(7).url = url;
    await assert.rejects(workflows.replay({ id: item.id, tabId: 7, panel }),
      /Open and share the recorded start page/, 'require the recorded starting address');
  }
  assert.deepEqual(calls, [], 'reject a different address before dispatching a tool');
  tabs.get(7).url = first;
  state.elements = [{ role: 'button', label: 'Continue', ref: 'next-document-ref' }];
  const tab = browser.tab;
  let sawProvisionalPath = false;
  browser.tab = async (id) => {
    const current = await tab(id);
    if (current.url === origin + '/next' && !sawProvisionalPath) {
      sawProvisionalPath = true;
      return { ...current, url: origin + '/intermediate' };
    }
    return current;
  };
  assert.deepEqual(await workflows.replay({ id: item.id, tabId: 7, panel }), { steps: 2 }, 'complete both steps');
  assert.equal(sawProvisionalPath, true, 'wait through the intermediate same-site document');
  assert.deepEqual(calls, [
    { name: 'browser_navigate', args: { tabId: 7, url: origin + '/next' } },
    { name: 'browser_snapshot', args: { tabId: 7 } },
    { name: 'browser_click', args: { tabId: 7, ref: 'next-document-ref' } },
  ], 'navigate before obtaining and using a fresh element reference');
});

test('a stale recorder after restart ignores a failed attempt to stop a disappearing document', async () => {
  const { workflows, browser } = fixture();
  const stopped = Promise.withResolvers();
  browser.runInPage = async (_tabId, _documentId, operation) => {
    stopped.resolve(operation);
    throw new Error('The recording document disappeared');
  };
  const event = { id: 'old-generation', action: 'click' };
  workflows.receive(event, { tab: active, url: first, documentId: 'document-7', frameId: 0 });
  assert.equal((await stopped.promise).recordingId, event.id);
  assert.equal((await workflows.state()).recording, undefined);
});

test('checks skip missing, paused, and active workflows and always close redirected pages', { timeout: 3000 }, async () => {
  const item = { id: 'check', kind: 'check', name: 'Check', origin, path: '/start', phrase: 'In stock' };
  const other = { ...item, id: 'other' };
  const { workflows, browser, probes, closed, notices } = fixture({
    [storageKey]: { items: [item, other, { id: 'recipe', kind: 'recipe' }], paused: true },
  });
  await workflows.check('missing');
  await workflows.check('recipe');
  await workflows.check(item.id, { scheduled: true });
  assert.deepEqual(probes, [], 'skip missing, other-kind, and paused scheduled checks');
  await workflows.resume();

  const open = browser.openBackgroundTab;
  for (const destination of [origin + '/changed', first + '?private=1', first + '#private']) {
    browser.openBackgroundTab = () => open(destination);
    await workflows.check(item.id);
    assert.match(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, /redirected away from the saved address/,
      'reject a redirect before reading page content');
  }
  assert.deepEqual(closed, [8, 8, 8], 'close each redirected background tab');
  assert.deepEqual(probes, [], 'make no page reads after a redirect');

  const opening = Promise.withResolvers();
  const started = Promise.withResolvers();
  browser.openBackgroundTab = async (url) => {
    started.resolve();
    await opening.promise;
    return open(url);
  };
  const initialCheck = workflows.check(item.id);
  await started.promise;
  await workflows.check(item.id);
  await workflows.check(other.id, { scheduled: true });
  assert.match(englishWorkflowOutcome((await workflows.state()).items[1].outcome).status, /Another workflow was active/,
    'stop a scheduled check when another check is active');
  opening.resolve();
  await initialCheck;
  assert.equal(probes.length, 1, 'skip the duplicate and finish the first check');
  assert.deepEqual(notices, [], 'omit notifications for skipped checks and manual runs');
});

test('recording keeps valid entries and ignores duplicate navigation and invalid operation paths', async () => {
  const { workflows, probes, tabs, state } = fixture();
  await workflows.start({ tabId: 7, panel });
  const entry = { tabId: 7, origin, path: '/start', action: 'click', role: 'button', label: 'Continue' };
  workflows.record({ ...entry, tabId: 8 });
  workflows.record({ ...entry, origin: 'https://other.test' });
  workflows.record({ ...entry, path: null });
  workflows.record({ ...entry, action: 'navigate' });
  workflows.record({ ...entry, action: 'navigate' });
  assert.equal((await workflows.state()).recording.count, 1, 'keep one copy of an identical navigation');
  const second = { tabId: 7, frameId: 0, documentId: 'second', url: origin + '/second' };
  tabs.get(7).url = second.url;
  state.owner = undefined;
  await workflows.pageLoaded(second);
  assert.equal(probes.length, 1, 'skip arming after ownership is lost');
  state.owner = panel;
  for (let count = 0; count < 21; count++) workflows.record(entry);
  assert.equal((await workflows.state()).recording.count, 22, 'keep every valid action');
  workflows.cancelRecording();
  assert.equal((await workflows.state()).recording, undefined, 'clear the active draft');
  assert.equal(probes.at(-1).kind, 'record-stop', 'disarm the draft document');
});

test('workflow lookup retries incomplete documents and clears failed recordings', async () => {
  const delayed = [];
  const { workflows, browser, tabs, probes, state } = fixture({}, {
    setTimeout(resolve, ms) {
      delayed.push(ms);
      resolve();
    },
  });
  const framesFor = browser.frames;
  const tabFor = browser.tab;
  let lookups = 0;
  browser.tab = (id) => (++lookups === 2 ? undefined : tabFor(id));
  let frameReads = 0;
  browser.frames = async (id) => {
    const [root] = await framesFor(id);
    return [undefined, [
      { ...root, frameId: 1 },
      { ...root, documentLifecycle: 'cached' },
      { ...root, documentId: '' },
      { ...root, url: origin + '/old' },
    ], [root]][frameReads++];
  };
  await workflows.start({ tabId: 7, panel });
  assert.deepEqual(delayed, [220, 220, 220], 'retry while the tab or its matching active document is unavailable');
  assert.equal(probes[0].kind, 'record-start', 'arm once the frame is available');
  workflows.cancelRecording();

  browser.tab = tabFor;
  tabs.get(7).status = 'loading';
  await assert.rejects(workflows.start({ tabId: 7, panel }), /did not finish loading/, 'bound the loading attempts');
  assert.equal(delayed.length, 139, 'wait exactly 136 additional attempts');
  assert.equal((await workflows.state()).recording, undefined, 'drop the draft after a failed load');

  tabs.get(7).status = 'complete';
  state.access = false;
  await assert.rejects(workflows.start({ tabId: 7, panel }), /site has not been shared/, 'require site access');
  tabs.get(7).url = 'about:blank';
  await assert.rejects(workflows.start({ tabId: 7, panel }), /site has not been shared/, 'reject a non-web tab');
});

test('workflow arming handles cancellation before and during its page probe', async () => {
  const { workflows, browser, probes } = fixture();
  const probe = browser.runInPage;
  const frames = browser.frames;
  const initial = Promise.withResolvers();
  const looking = Promise.withResolvers();
  browser.frames = async (id) => {
    looking.resolve();
    await initial.promise;
    return frames(id);
  };
  const starting = workflows.start({ tabId: 7, panel });
  await looking.promise;
  workflows.cancelRecording();
  initial.resolve();
  await assert.rejects(starting, /The workflow recording ended before it could start/);
  assert.deepEqual(probes, [], 'never arm after a cancelled document lookup');

  browser.frames = frames;
  const arming = Promise.withResolvers();
  const armed = Promise.withResolvers();
  browser.runInPage = async (id, document, operation) => {
    await probe(id, document, operation);
    if (operation.kind === 'record-stop') throw new Error('The recording document disappeared.');
    arming.resolve();
    await armed.promise;
    return {};
  };
  const pending = workflows.start({ tabId: 7, panel });
  await arming.promise;
  workflows.cancelRecording();
  armed.resolve();
  await assert.rejects(pending, /The workflow recording ended before it could start/);
  assert.deepEqual(probes.map(({ kind }) => kind), ['record-start', 'record-stop', 'record-stop', 'record-stop'],
    'disarm after cancellation and again after the in-flight arm settles');

  const failure = new Error('Arm failed after cancellation.');
  browser.frames = async () => {
    workflows.cancelRecording();
    throw failure;
  };
  await assert.rejects(workflows.start({ tabId: 7, panel }), failure, 'preserve a failed lookup after cancellation');
  assert.equal((await workflows.state()).recording, undefined, 'leave the cancelled draft cleared');
});

test('workflow saves grow past the old caps and preserve the draft on quota errors', async () => {
  const items = Array.from({ length: 24 }, (_, id) => ({ id }));
  const { workflows, stored, tabs, state } = fixture({ [storageKey]: { items } });
  const details = { tabId: 7, panel, name: 'Check', phrase: 'Match' };
  for (const url of [first + '?filter=1', first + '#section']) {
    tabs.get(7).url = url;
    await workflows.createCheck(details);
  }
  assert.deepEqual(stored[storageKey].items.slice(-2).map(({ path }) => path), ['/start?filter=1', '/start#section'],
    'a saved check reopens the same address');
  tabs.get(7).url = first;
  await assert.rejects(workflows.createCheck({ ...details, name: null }), /Enter a check name/, 'require a text title');
  await assert.rejects(workflows.createCheck({ ...details, phrase: ' ' }), /Enter a phrase/, 'require a phrase');
  await Promise.all([workflows.createCheck(details), workflows.createCheck(details)]);
  assert.equal(stored[storageKey].items.length, 28);
  await workflows.start({ tabId: 7, panel });
  for (let index = 0; index < 21; index++) {
    workflows.record({ tabId: 7, origin, path: '/start', action: 'click' });
  }
  const quota = new Error('QUOTA_BYTES quota exceeded');
  state.storageError = quota;
  await assert.rejects(workflows.createCheck(details), quota);
  await assert.rejects(workflows.saveRecording('Full'), quota);
  assert.equal((await workflows.state()).items.length, 28);
  assert.equal((await workflows.state()).recording.count, 21);
  delete state.storageError;
  await workflows.saveRecording('Retried');
  assert.equal(stored[storageKey].items.at(-1).steps.length, 21);
  assert.equal((await workflows.state()).recording, undefined);

  await workflows.start({ tabId: 7, panel });
  workflows.record({ tabId: 7, origin, path: '/start', action: 'click' });
  const saving = workflows.saveRecording('Cancelled');
  workflows.cancelRecording();
  await assert.rejects(saving, /Recording has already ended/, 'revalidate a queued save after cancellation');
  await workflows.remove(0);
  assert.equal(stored[storageKey].items.length, 28, 'process later changes after a queued write fails');
});

test('replay rejects unsafe stored paths and stops when the current page cannot be verified', async () => {
  const step = { action: 'navigate', path: '/start' };
  const recipe = { id: 'recipe', kind: 'recipe', name: 'Recipe', origin, path: '/start' };
  for (const path of [null, 'relative', '//other.test/', '/\\path', '/\\path?query']) {
    const { workflows, calls } = fixture({ [storageKey]: { items: [{ ...recipe, steps: [{ ...step, path }] }] } });
    await assert.rejects(workflows.replay({ id: 'recipe', tabId: 7, panel }), /cannot be saved/, 'reject an unsafe path');
    assert.deepEqual(calls, [], 'avoid opening an unverified destination');
  }
  const action = { action: 'click', path: '/start', role: 'button', label: 'Go' };
  const { workflows, calls, state, browser, tabs } = fixture(
    { [storageKey]: { items: [{ ...recipe, steps: [action] }] } }, { setTimeout: (ready) => ready() },
  );
  await workflows.start({ tabId: 7, panel });
  await assert.rejects(workflows.replay({ id: 'recipe', tabId: 7, panel }), /Finish the current workflow/,
    'block replay while a draft is active');
  workflows.cancelRecording();
  state.elements = [{ role: 'button', label: 'Go', ref: 'ref' }];
  state.omitted = true;
  await assert.rejects(workflows.replay({ id: 'recipe', tabId: 7, panel }), /unique target/,
    'treat truncated snapshots as ambiguous');
  state.elements.push({ role: 'button', label: 'Other', ref: 'other' });
  const read = browser.tab;
  let reads = 0;
  browser.tab = async (id) => {
    if (++reads === 2) tabs.get(id).url = first + '?private=1';
    return read(id);
  };
  await assert.rejects(workflows.replay({ id: 'recipe', tabId: 7, panel }), /did not finish loading/,
    'wait for the recorded address when a query appears after checking the start');
  tabs.get(7).url = first;
  reads = 0;
  browser.tab = async (id) => {
    if (++reads === 2) tabs.get(id).url = 'https://other.test/';
    return read(id);
  };
  await assert.rejects(workflows.replay({ id: 'recipe', tabId: 7, panel }), /outside the saved site/,
    'reject an origin change during lookup');
  assert.equal(calls.length, 1, 'stop at the one permitted snapshot');
});

test('scheduled checks handle absent notifications, close errors, revocation and concurrent removal', async () => {
  const item = { id: 'check', kind: 'check', name: 'Inventory', origin, path: '/start', phrase: 'Match', minutes: 60 };
  const { workflows, browser, notices, probes } = fixture({ [storageKey]: { items: [item] } }, { withNotifications: false });
  const close = browser.closeTab;
  browser.closeTab = async (id) => {
    await close(id);
    throw new Error('The tab closed independently.');
  };
  await workflows.onAlarm({ name: scheduleName(item.id) });
  assert.deepEqual(notices, [], 'operate without the optional notification port');
  assert.equal(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, 'Phrase found.', 'preserve the completed check');

  let permissions = 0;
  browser.hasAccess = async () => ++permissions === 1;
  await workflows.check(item.id);
  assert.equal(probes.length, 1, 'recheck permission before probing the loaded page');
  assert.match(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, /permission was revoked/, 'record final revocation');

  browser.hasAccess = async () => true;
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  browser.runInPage = () => {
    entered.resolve();
    return waiting.promise;
  };
  const checking = workflows.check(item.id);
  await entered.promise;
  await workflows.remove(item.id);
  waiting.resolve({ matched: true });
  await checking;
  const { items, running } = await workflows.state();
  assert.deepEqual(items, [], 'do not restore the removed check when it settles');
  assert.deepEqual(running, [], 'clear the running marker even on removal');
});

test('workflow defaults load empty state, and a cancelled replay waits for no more documents', async () => {
  const { workflows: empty } = fixture();
  assert.deepEqual(await empty.state(), { items: [], paused: false, running: [], recording: undefined },
    'load empty default workflow state');

  const item = {
    id: 'recipe', kind: 'recipe', name: 'Route', origin, path: '/start',
    steps: [{ action: 'navigate', path: '/next' }],
  };
  const { workflows, browser, tabs } = fixture({ [storageKey]: { items: [item] } }, {
    setTimeout: (resolve) => resolve(),
  });
  await workflows.restoreAlarms();
  await workflows.onAlarm({ name: scheduleName(item.id) });
  const abort = new AbortController();
  const before = browser.frames;
  const blocked = Promise.withResolvers();
  const checking = Promise.withResolvers();
  browser.frames = async (id) => {
    if (tabs.get(id).url === origin + '/next') {
      checking.resolve();
      await blocked.promise;
      return [];
    }
    return before(id);
  };
  const cancelled = assert.rejects(workflows.replay({ id: item.id, tabId: 7, panel, signal: abort.signal }),
    /cancel replay/, 'forward cancellation during navigation');
  await checking.promise;
  abort.abort(new Error('cancel replay'));
  blocked.resolve();
  await cancelled;
  assert.match(englishWorkflowOutcome((await workflows.state()).items[0].outcome).status, /Stopped after 0 steps/,
    'record cancellation without counting the unfinished navigation');
});

test('concurrent navigation completion arms one workflow document and discards a cancelled draft', async () => {
  const { workflows, browser, probes, tabs } = fixture();
  await workflows.start({ tabId: 7, panel });
  tabs.get(7).url = origin + '/next';
  const next = { tabId: 7, frameId: 0, documentId: 'next', url: tabs.get(7).url };
  const tab = tabs.get(7);
  const reading = Promise.withResolvers();
  browser.tab = () => reading.promise;
  const both = [workflows.pageLoaded(next), workflows.pageLoaded(next)];
  reading.resolve(tab);
  await Promise.all(both);
  assert.equal(probes.filter(({ documentId }) => documentId === next.documentId).length, 1,
    'arm each completed document only once');
  assert.equal((await workflows.state()).recording.count, 1, 'deduplicate the recorded navigation');

  const pending = Promise.withResolvers();
  browser.tab = () => pending.promise;
  tab.url = origin + '/last';
  const interrupted = workflows.pageLoaded({ ...next, documentId: 'last', url: tab.url });
  workflows.cancelRecording();
  pending.resolve(tab);
  await interrupted;
  assert.equal(probes.at(-1).kind, 'record-stop', 'do not arm a next document after cancellation');
});

test('saved prompts and recipes share durable workflow storage and enforce replay ownership', async () => {
  const items = [{ id: 'check', kind: 'check', origin, path: '/start', name: 'Check', phrase: 'Found' }];
  const { workflows, state, stored } = fixture({ [storageKey]: { items } });
  const call = (action, fields, signal) => workflows.shortcut({ input: { action, ...fields }, owner: panel, signal });
  const { id } = await call('save', { name: ' Read fixture ', prompt: 'Read and report.' });
  assert.deepEqual((await call('list')).shortcuts, [
    { id: 'check', kind: 'check', name: 'Check', url: first, phrase: 'Found', minutes: 0, due: false, paused: false, running: false },
    { id, kind: 'prompt', name: 'Read fixture' },
  ]);
  await call('edit', { shortcutId: id, prompt: 'Read twice.' });
  await call('edit', { shortcutId: id, name: 'Read fixture again' });
  assert.equal((await call('run', { shortcutId: id })).prompt, 'Read twice.');
  assert.equal((await call('run', { shortcutId: 'check' }, new AbortController().signal)).outcome.status, 'Phrase found.');
  const { shortcuts } = await call('list');
  assert.equal(shortcuts.find(({ id }) => id === 'check').outcome.status, 'Phrase found.');

  const recipe = { url: first, steps: [{ action: 'click', path: '/start', label: 'Apply', role: 'button' }] };
  const saved = await call('save', { name: 'Test replay', recipe });
  await call('edit', { shortcutId: saved.id, name: 'Edited replay', recipe });
  await assert.rejects(call('run', { shortcutId: saved.id }), /Choose a shared tab/);
  state.owner = 'other';
  await assert.rejects(call('run', { shortcutId: saved.id, tabId: 7 }), /Share this tab/);
  state.owner = panel;
  state.elements = [{ ref: 'fixture-ref', label: 'Apply', role: 'button' }];
  assert.deepEqual(await call('run', { shortcutId: saved.id, tabId: 7 }), { steps: 1 });

  await assert.rejects(call('edit', { shortcutId: saved.id, prompt: 'wrong kind' }), /existing shortcut kind/);
  await assert.rejects(call('edit', { shortcutId: id, recipe }), /existing shortcut kind/);
  await assert.rejects(call('save', { name: ' ', prompt: 'text' }), /shortcut name/);
  await assert.rejects(call('edit', { shortcutId: id, prompt: ' ' }), /Enter a prompt/);
  await assert.rejects(call('save', { name: 'Bad recipe', recipe: { ...recipe, url: 'javascript:alert(0)' } }),
    /start page the browser allows/);
  await assert.rejects(workflows.schedule(id, 60), /workflow was removed/);
  assert.deepEqual(await call('delete', { shortcutId: id }), { deleted: true });
  await assert.rejects(call('edit', { shortcutId: id, name: 'Missing' }), /shortcut was removed/);
  await assert.rejects(call('run', { shortcutId: id }), /shortcut was removed/);
  assert.deepEqual(stored[storageKey].items.map(({ name }) => name), ['Check', 'Edited replay']);

  const restarted = fixture(stored).workflows;
  const listed = await restarted.shortcut({ input: { action: 'list' }, owner: panel });
  assert.equal(listed.shortcuts[1].name, 'Edited replay');
  assert.deepEqual(await call('delete', { shortcutId: saved.id }), { deleted: true });
});


test('a successful in-flight save does not clear a newer recording', async () => {
  const { workflows, state, stored } = fixture();
  await workflows.state();
  await workflows.start({ tabId: 7, panel });
  workflows.record({ tabId: 7, origin, path: '/start', action: 'click' });
  const writing = Promise.withResolvers();
  const written = Promise.withResolvers();
  state.beforeStore = () => { writing.resolve(); return written.promise; };
  const saving = workflows.saveRecording('Original');
  await writing.promise;
  workflows.cancelRecording();
  await workflows.start({ tabId: 7, panel });
  written.resolve();
  await saving;
  assert.equal((await workflows.state()).recording.count, 0);
  assert.equal(stored[storageKey].items[0].steps.length, 1);
});

test('workflow storage retries the load after a transient read failure', async () => {
  const item = { id: 'check', kind: 'check', origin, path: '/start', name: 'Check', phrase: 'Found' };
  const { workflows, state } = fixture({ [storageKey]: { items: [item], paused: true } });
  state.loadError = new Error('Workflow storage unavailable');
  await assert.rejects(workflows.state(), /Workflow storage unavailable/);
  state.loadError = undefined;
  assert.deepEqual(await workflows.state(), { items: [item], paused: true, running: [], recording: undefined });
});

test('a failed record-start does not accept steps from that document and can retry it', async () => {
  const { workflows, browser, probes, tabs } = fixture();
  await workflows.start({ tabId: 7, panel });
  const id = probes[0].recordingId;
  tabs.get(7).url = origin + '/next';
  const next = { tabId: 7, documentId: 'next', frameId: 0, url: tabs.get(7).url };
  const run = browser.runInPage;
  browser.runInPage = async () => { throw new Error('Recording injection failed'); };
  await assert.rejects(workflows.pageLoaded(next), /Recording injection failed/);
  const message = { id, action: 'click', role: 'button', label: 'Apply' };
  const sender = { ...next, tab: tabs.get(7) };
  const before = (await workflows.state()).recording.count;
  workflows.receive(message, sender);
  assert.equal((await workflows.state()).recording.count, before, 'ignore steps from a document that failed to arm');
  browser.runInPage = run;
  await workflows.pageLoaded(next);
  assert.equal(probes.at(-1).documentId, next.documentId);
  workflows.receive(message, sender);
  assert.equal((await workflows.state()).recording.count, before + 1, 'accept steps after retry succeeds');
});

test('a rejected scheduled notification preserves the successful check outcome', async () => {
  const items = [{ id: 'check', kind: 'check', origin, path: '/start', name: 'Check', phrase: 'Found', minutes: 60 }];
  const { workflows, state, stored, closed } = fixture({ [storageKey]: { items } });
  state.noticeError = new Error('Notification unavailable');
  await assert.rejects(workflows.check('check', { scheduled: true }), /Notification unavailable/);
  assert.deepEqual(stored[storageKey].items[0].outcome.copy, { key: 'phraseFound' });
  assert.equal(stored[storageKey].items[0].outcome.status, undefined);
  assert.deepEqual((await workflows.state()).running, []);
  assert.deepEqual(closed, [8]);
});

test('a record-start that settles after a newer document cannot replace the armed document', async () => {
  const { workflows, browser, probes, tabs } = fixture();
  await workflows.start({ tabId: 7, panel });
  const id = probes[0].recordingId;
  const entered = Promise.withResolvers();
  const first = Promise.withResolvers();
  const run = browser.runInPage;
  browser.runInPage = async (...args) => {
    if (args[1] === 'older' && args[2].kind === 'record-start') {
      entered.resolve();
      await first.promise;
    }
    return run(...args);
  };
  const tab = tabs.get(7);
  tab.url = origin + '/older';
  const older = workflows.pageLoaded({ tabId: 7, documentId: 'older', frameId: 0, url: tab.url });
  await entered.promise;
  tab.url = origin + '/newer';
  await workflows.pageLoaded({ tabId: 7, documentId: 'newer', frameId: 0, url: tab.url });
  first.resolve();
  await older;

  assert.equal(probes.at(-1).kind, 'record-stop', 'clean up the superseded recorder');
  assert.equal(probes.at(-1).documentId, 'older');
  const message = { id, action: 'click', role: 'button', label: 'Apply' };
  const sender = { tab, frameId: 0, url: tab.url };
  workflows.receive(message, { ...sender, documentId: 'older' });
  workflows.receive(message, { ...sender, documentId: 'newer' });
  await workflows.saveRecording('Only the latest recorder');
  assert.deepEqual((await workflows.state()).items[0].steps, [
    { action: 'navigate', path: '/older' },
    { action: 'navigate', path: '/newer' },
    { action: 'click', path: '/newer', role: 'button', label: 'Apply', option: undefined },
  ]);
});

test('a replay reserves the workflow while checking the active share and release stops its recording', async () => {
  const item = { id: 'w', kind: 'recipe', origin, path: '/start', steps: [] };
  const { workflows } = fixture({ [storageKey]: { items: [item] } });
  const args = { id: 'w', tabId: 7, panel };
  const first = workflows.replay(args);
  await assert.rejects(workflows.replay(args), /Finish the current workflow/);
  assert.deepEqual(await first, { steps: 0 });
  await workflows.start(args);
  workflows.tabReleased(8);
  assert.equal(workflows.runningCounts().recordings, 1);
  workflows.tabReleased(7);
  assert.equal(workflows.runningCounts().recordings, 0);
});

test('a rejected schedule write leaves the current alarm and visible schedule unchanged', async () => {
  const item = { id: 'w', kind: 'recipe', origin, path: '/start', steps: [] };
  const { workflows, state, alarmsByName } = fixture({ [storageKey]: { items: [item] } });
  await workflows.schedule('w', 60);
  state.storageError = new Error('disk full');
  await assert.rejects(workflows.schedule('w', 0), /disk full/);
  assert.equal((await workflows.state()).items[0].minutes, 60);
  assert.equal(alarmsByName.get(scheduleName('w')).periodInMinutes, 60);
});

test('a queued alarm cannot revive a recipe that was just unscheduled', async () => {
  const item = { id: 'w', kind: 'recipe', origin, path: '/start', steps: [], minutes: 60 };
  const { workflows, notices } = fixture({ [storageKey]: { items: [item] } });
  await workflows.state();
  await Promise.all([workflows.schedule('w', 0), workflows.onAlarm({ name: scheduleName('w') })]);
  assert.equal((await workflows.state()).items[0].due, false);
  assert.deepEqual(notices, []);
});

test('restoring a missing alarm cannot resurrect a schedule removed during startup', async () => {
  const item = { id: 'w', kind: 'recipe', origin, path: '/start', steps: [], minutes: 60 };
  const { workflows, alarms, alarmsByName } = fixture({ [storageKey]: { items: [item] } });
  const entered = Promise.withResolvers();
  const lookup = Promise.withResolvers();
  alarms.get = () => {
    entered.resolve();
    return lookup.promise;
  };
  const restored = workflows.restoreAlarms();
  await entered.promise;
  const unscheduled = workflows.schedule('w', 0);
  // Allow an unschedule outside the restoration queue to finish before the missing alarm is reported.
  await new Promise((resolve) => setImmediate(resolve));
  lookup.resolve(undefined);
  await Promise.all([restored, unscheduled]);
  assert.equal((await workflows.state()).items[0].minutes, undefined);
  assert.equal(alarmsByName.has(scheduleName('w')), false);
});

test('agent check creation persists its initial schedule in one write and duplicate runs return running', async () => {
  const { workflows, state, browser, alarmsByName, stored } = fixture();
  const call = (action, input) => workflows.shortcut({ input: { action, ...input }, owner: panel });
  await workflows.state();
  let writes = 0;
  state.beforeStore = () => { writes++; };
  const check = await call('create_check', { tabId: 7, name: 'Ready', phrase: 'Complete', minutes: 60 });
  assert.equal(check.phrase, 'Complete');
  assert.equal(check.minutes, 60);
  assert.equal(writes, 1);
  assert.equal(stored[storageKey].items[0].minutes, 60);
  assert.equal(alarmsByName.get(scheduleName(check.id)).periodInMinutes, 60);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  browser.runInPage = () => { started.resolve(); return pending.promise; };
  const run = call('run', { shortcutId: check.id });
  await started.promise;
  const duplicate = await call('run', { shortcutId: check.id });
  assert.equal(duplicate.running, true);
  assert.equal(duplicate.outcome, undefined);
  pending.resolve({ matched: false });
  const result = await run;
  assert.equal(result.outcome.matched, false);
  assert.equal((await call('get', { shortcutId: check.id })).running, false);
  assert.equal((await call('list', { kind: 'recipe' })).shortcuts.length, 0);
  assert.equal((await call('schedule', { shortcutId: check.id, minutes: 0 })).minutes, 0);
  assert.equal(alarmsByName.has(scheduleName(check.id)), false);
  await workflows.pause();
  assert.equal((await call('resume_schedules')).paused, false);
});

test('an agent records one shared draft, deduplicates trusted actions and cannot save a newer draft by stale ID', async () => {
  const { workflows, probes, tabs, stored } = fixture();
  const call = (action, input, owner = panel) => workflows.shortcut({ input: { action, ...input }, owner });
  const start = await call('record_start', { tabId: 7 });
  const draft = await call('record_status', {});
  assert.equal(draft.recordingId, start.recordingId);
  assert.equal((await call('record_status', {}, 'other')).state, 'idle');
  const event = { id: start.recordingId, action: 'type', role: 'textbox', label: 'Note', text: 'discard this value' };
  const sender = { tab: active, url: first, documentId: 'document-7', frameId: 0 };
  workflows.receive(event, sender);
  workflows.record({ tabId: 7, origin, path: '/start', action: 'type', role: 'textbox', label: 'Note' });
  workflows.record({ tabId: 7, origin, path: '/start', action: 'check', role: 'checkbox', label: 'Agree',
    framed: true, input: { checked: true } });
  const status = await call('record_status', { recordingId: start.recordingId });
  assert.equal(status.steps, 2);
  const saved = await call('record_save', { recordingId: start.recordingId, name: 'Type a note' });
  assert.equal(saved.state, 'saved');
  assert.deepEqual(saved.valueSteps, [0]);
  const recipe = await call('get', { shortcutId: saved.id });
  assert.equal(recipe.steps[0].label, 'Note');
  assert.deepEqual([recipe.steps[1].framed, recipe.steps[1].input], [true, { checked: true }]);
  assert.ok(!JSON.stringify(stored).includes('discard this value'));
  const next = await call('record_start', { tabId: 7 });
  await assert.rejects(call('record_save', { recordingId: start.recordingId, name: 'Stale' }), /ended/);
  tabs.get(7).url = 'https://other.test/';
  await workflows.pageLoaded({ tabId: 7, frameId: 0, documentId: 'other-document', url: tabs.get(7).url });
  assert.equal((await call('record_status', { recordingId: next.recordingId })).state, 'interrupted');
  assert.equal(probes.at(-1).kind, 'record-stop');
});

test('a check deleted during an agent run still returns the identity of that run', async () => {
  const { workflows, browser } = fixture();
  const call = (action, input) => workflows.shortcut({ input: { action, ...input }, owner: panel });
  const check = await call('create_check', { tabId: 7, name: 'Ready', phrase: 'Complete' });
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  browser.runInPage = () => {
    started.resolve();
    return pending.promise;
  };
  const run = call('run', { shortcutId: check.id });
  await started.promise;
  await call('delete', { shortcutId: check.id });
  pending.resolve({ matched: true });
  const result = await run;
  assert.equal(result.id, check.id);
  assert.equal((await call('list', {})).shortcuts.length, 0);
});


function migrationStore({ legacy, migrated } = {}) {
  const data = { legacy, migrated };
  const calls = [];
  const storage = {
    local: {
      async get(key) {
        calls.push('read local');
        return { [key]: structuredClone(data.legacy) };
      },
      async remove(key) {
        assert.equal(key, storageKey);
        calls.push('remove local');
        await data.beforeRemove?.();
        delete data.legacy;
      },
    },
    trusted: {
      async get(key) {
        calls.push('read trusted');
        return { [key]: structuredClone(data.migrated) };
      },
      async set(change) {
        calls.push('write trusted');
        await data.beforeWrite?.();
        data.migrated = structuredClone(change[storageKey]);
      },
    },
  };
  const load = () => createWorkflows({ storage });
  return { data, calls, load };
}

const legacyRecord = {
  items: [
    { id: 'prompt', kind: 'prompt', name: 'Report', prompt: 'Summarize the report' },
    { id: 'recipe', kind: 'recipe', name: 'Open report', origin, path: '/start', steps: [] },
    { id: 'check', kind: 'check', name: 'Report ready', origin, path: '/start', phrase: 'Ready', minutes: 60 },
  ],
  paused: true,
};

test('migration copies the entire local record before deleting it and shares one load', async () => {
  const { data, calls, load } = migrationStore({ legacy: legacyRecord });
  const workflows = load();
  const [first, second] = await Promise.all([workflows.state(), workflows.state()]);
  assert.deepEqual(first, { ...legacyRecord, running: [], recording: undefined });
  assert.deepEqual(second, first);
  assert.deepEqual(calls, ['read trusted', 'read local', 'write trusted', 'remove local']);
  assert.deepEqual(data.migrated, legacyRecord);
  assert.equal(data.legacy, undefined);
});

test('a failed trusted write leaves the local workflow record intact and the next load retries', async () => {
  const { data, calls, load } = migrationStore({ legacy: legacyRecord });
  data.beforeWrite = () => { throw new Error('Trusted disk unavailable'); };
  const workflows = load();
  await assert.rejects(workflows.state(), /Trusted disk unavailable/u);
  assert.deepEqual(calls, ['read trusted', 'read local', 'write trusted']);
  assert.deepEqual(data.legacy, legacyRecord);
  assert.equal(data.migrated, undefined);
  delete data.beforeWrite;
  assert.deepEqual((await workflows.state()).items, legacyRecord.items);
  assert.deepEqual(data.migrated, legacyRecord);
  assert.equal(data.legacy, undefined);
});

test('an empty migration prevents a later planted local record from being read', async () => {
  const { data, calls, load } = migrationStore();
  await load().state();
  assert.deepEqual(data.migrated, { items: [], paused: false });
  data.legacy = legacyRecord;
  calls.length = 0;
  assert.deepEqual(await load().state(), { items: [], paused: false, running: [], recording: undefined });
  assert.deepEqual(calls, ['read trusted', 'remove local']);
  assert.equal(data.legacy, undefined);
});

test('a restart after the trusted write removes the leftover local record without reading it', async () => {
  const { data, calls, load } = migrationStore({ legacy: legacyRecord });
  data.beforeRemove = () => { throw new Error('Background stopped during cleanup'); };
  assert.deepEqual((await load().state()).items, legacyRecord.items);
  assert.deepEqual(data.migrated, legacyRecord);
  assert.deepEqual(data.legacy, legacyRecord);
  delete data.beforeRemove;
  calls.length = 0;
  assert.deepEqual((await load().state()).items, legacyRecord.items);
  assert.deepEqual(calls, ['read trusted', 'remove local']);
  assert.equal(data.legacy, undefined);
});


test('a trusted workflow record from an older shape can omit its items', async () => {
  const { workflows } = fixture({ [storageKey]: { paused: true } });
  assert.deepEqual(await workflows.state(), { items: [], paused: true, running: [], recording: undefined });
});
