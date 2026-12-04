import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkflows } from '../../../src/core/workflows.js';

const origin = 'https://fixture.test';
const first = origin + '/start';
const storageKey = 'ainsepWorkflows';
const panel = 'panel:test';
const active = { id: 7, url: first, status: 'complete' };
const scheduleName = (id) => `ainsep.workflow.${id}`;

function fixture(data = {}) {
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
      if (name === 'browser_snapshot') return { frames: [{ elements: state.elements ?? [], omitted: state.omitted ?? false }] };
      if (name === 'browser_list_attachments') return { files: state.files ?? [] };
      return { dispatched: state.dispatched ?? true };
    },
  };
  const alarms = {
    async get(key) { return alarmsByName.get(key); },
    async create(key, entry) { alarmsByName.set(key, entry); },
    async clear(key) { alarmsByName.delete(key); },
  };
  const workflows = createWorkflows({
    browser, alarms,
    storage: { local: {
      async get(key) { return { [key]: stored[key] }; },
      async set(change) { Object.assign(stored, structuredClone(change)); },
    } },
    notifications: { show: (title, text) => notices.push([title, text]) },
  }, { controller, onChange() {} });
  return { workflows, stored, tabs, browser, state, probes, calls, notices, alarmsByName, closed };
}

test('workflows bind recording to the current top document and persist only bounded replay data', async () => {
  const { workflows, tabs, state, probes, stored } = fixture();
  state.owner = undefined;
  await assert.rejects(workflows.start({ tabId: 7, panel }), /Share this tab/);
  state.owner = panel;
  tabs.get(7).url = first + '?private=fixture';
  await assert.rejects(workflows.start({ tabId: 7, panel }), /no query/);
  tabs.get(7).url = first;
  await workflows.start({ tabId: 7, panel });
  await assert.rejects(workflows.start({ tabId: 7, panel }), /Finish the current workflow/);
  await assert.rejects(workflows.saveRecording(''), /name/);
  await assert.rejects(workflows.saveRecording('Empty'), /Record at least one/);
  const id = probes[0].recordingId;
  const sender = { tab: active, url: first, documentId: 'document-7', frameId: 0 };
  const step = { id, action: 'type', role: 'textbox', label: 'Display name', text: 'A value entered in the fixture' };
  for (const wrong of [
    { ...sender, tab: { id: 8 } }, { ...sender, tab: undefined }, { ...sender, documentId: 'stale' },
    { ...sender, frameId: 1 }, { ...sender, url: first + '#private' }, { ...sender, url: first + '?private=1' },
    { ...sender, url: 'https://other.test/start' }, { ...sender, url: 'about:blank' },
  ]) workflows.receive(step, wrong);
  for (const change of [
    { id: 'stale' }, { action: 'script' }, { role: null }, { label: null }, { label: '' },
    { role: 'r'.repeat(81) }, { label: 'l'.repeat(161) },
    ...[null, '', 'o'.repeat(161)].map((option) => ({ action: 'select', option })),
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
  workflows.receive(step, sender);
  await workflows.pageLoaded(navigation);
  assert.equal(probes.length, 3, 'ignore document messages after the draft ends');
});

test('scheduled checks restore alarms, close their private tabs, and report only bounded outcomes', async () => {
  const original = fixture();
  await original.workflows.createCheck({ tabId: 7, panel, name: 'Inventory', phrase: 'in stock' });
  const id = (await original.workflows.state()).items[0].id;
  await assert.rejects(original.workflows.schedule(id, 5), /hourly/);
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
  assert.deepEqual(notices, [['Inventory', 'Phrase found.']]);
  assert.deepEqual(closed, [8]);
  assert.equal((await workflows.state()).items[0].outcome.status, 'Phrase found.');
  state.match = false;
  await workflows.check(id);
  assert.equal((await workflows.state()).items[0].outcome.status, 'Phrase not found in the first 80,000 page characters.');
  state.access = false;
  await workflows.check(id);
  assert.match((await workflows.state()).items[0].outcome.status, /site permission was revoked/);
  assert.deepEqual(closed, [8, 8]);
  await workflows.schedule(id, 0);
  assert.equal(alarmsByName.has(scheduleName(id)), false);
  await workflows.remove(id);
  assert.deepEqual((await workflows.state()).items, []);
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
  assert.deepEqual(notices, [['Setup', 'Scheduled workflow is ready to run with your approval.']]);

  await assert.rejects(workflows.replay({ id: 'missing', tabId: 7, panel }), /removed/);
  state.owner = 'agent';
  await assert.rejects(workflows.replay({ id, tabId: 7, panel }), /Share this tab with the sidebar/);
  state.owner = panel;
  tabs.get(7).url = first + '?changed=1';
  await assert.rejects(workflows.replay({ id, tabId: 7, panel }), /recorded start page/);
  tabs.get(7).url = first;
  await assert.rejects(workflows.replay({ id, tabId: 7, panel }), /unique target/);
  assert.match((await workflows.state()).items[0].outcome.status, /Stopped after 1 steps/);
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
  assert.equal((await workflows.state()).items[0].outcome.status, 'Completed 4 steps.');
});

test('replay waits for the saved navigation and then resolves a fresh snapshot reference', async () => {
  const item = { id: 'route', kind: 'recipe', name: 'Route', origin, path: '/start', steps: [
    { action: 'navigate', path: '/next' },
    { action: 'click', path: '/next', role: 'button', label: 'Continue' },
  ] };
  const { workflows, tabs, state, calls } = fixture({ [storageKey]: { items: [item] } });
  for (const url of [origin + '/different', first + '#private', 'https://other.test/start']) {
    tabs.get(7).url = url;
    await assert.rejects(workflows.replay({ id: item.id, tabId: 7, panel }),
      /Open and share the recorded start page/, 'require the recorded starting address');
  }
  assert.deepEqual(calls, [], 'reject a different address before dispatching a tool');
  tabs.get(7).url = first;
  state.elements = [{ role: 'button', label: 'Continue', ref: 'next-document-ref' }];
  assert.deepEqual(await workflows.replay({ id: item.id, tabId: 7, panel }), { steps: 2 }, 'complete both steps');
  assert.deepEqual(calls, [
    { name: 'browser_navigate', args: { tabId: 7, url: origin + '/next' } },
    { name: 'browser_snapshot', args: { tabId: 7 } },
    { name: 'browser_click', args: { tabId: 7, ref: 'next-document-ref' } },
  ], 'navigate before obtaining and using a fresh element reference');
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
    assert.match((await workflows.state()).items[0].outcome.status, /redirected away from the saved address/,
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
  assert.match((await workflows.state()).items[1].outcome.status, /Another workflow was active/,
    'stop a scheduled check when another check is active');
  opening.resolve();
  await initialCheck;
  assert.equal(probes.length, 1, 'skip the duplicate and finish the first check');
  assert.deepEqual(notices, [], 'omit notifications for skipped checks and manual runs');
});
