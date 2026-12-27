import assert from 'node:assert/strict';
import test from 'node:test';
import { bindPanelConnections } from '../../../src/core/panel-router.js';
import { createPageSharing } from '../../../src/core/page-sharing.js';
import { createController } from '../../../src/core/controller/index.js';
import { capabilityProfile } from '../../../src/protocol/capabilities.js';
import { keyStore, sampleEntry } from '../../fixtures/model-keys.mjs';

const tab = { id: 7, url: 'https://fixture.test/' };
const panel = 'panel:fixture';

function endpoint(t) {
  let onMessage;
  let onClose;
  let nextId = 0;
  const post = t.mock.fn();
  return {
    post,
    disconnect: t.mock.fn(),
    onMessage: (listener) => {
      onMessage = listener;
    },
    onClose: (listener) => {
      onClose = listener;
    },
    async request(type, fields = {}, id = ++nextId) {
      await onMessage({ type, id, ...fields });
      const replies = post.mock.calls.map(({ arguments: [message] }) => message).filter((message) => message.id === id);
      assert.ok(replies.length <= 1, `Received duplicate replies for request ${id}`);
      return replies[0];
    },
    close: () => onClose(),
  };
}

function fixture(t, { recording = true, setup } = {}) {
  const methods = (...names) => Object.fromEntries(names.map((name) => [name, t.mock.fn()]));
  const controller = {
    ...methods(
      'connect',
      'disconnect',
      'call',
      'waitForTask',
      'share',
      'attachFiles',
      'stop',
      'release',
      'finishApproval',
      'resumeHandoff',
    ),
    stateFor: t.mock.fn((owner, active) => ({ owner, active })),
  };
  const workflows = {
    ...methods('start', 'saveRecording', 'cancelRecording', 'createCheck', 'schedule', 'remove', 'resume', 'pause'),
    replay: t.mock.fn(async () => ({ steps: 2 })),
    check: t.mock.fn(async () => ({ checked: true })),
    state: t.mock.fn(async () => ({ paused: false })),
  };
  const visual = recording
    ? {
        ...methods('start', 'frame', 'stopOwned', 'stopPanel', 'stopAll'),
        active: t.mock.fn(() => true),
      }
    : undefined;
  const native = {
    ...methods('setEnabled', 'setProfile', 'stopClient'),
    status: 'Disconnected',
    enabled: false,
    profile: t.mock.fn(async () => 'fixture'),
  };
  const browser = { activeTab: t.mock.fn(async () => tab), hasAccess: t.mock.fn(async () => true) };
  const notifications = { allowed: t.mock.fn(async () => true) };
  const capabilities = { validateCall: t.mock.fn((_name, args) => args) };
  const services = {
    panels: new Set(),
    newId: () => 'fixture',
    controller,
    workflows,
    visual,
    native,
    browser,
    notifications,
    capabilities,
  };
  setup?.(services);
  const port = endpoint(t);
  bindPanelConnections({ onPanelConnect: (listener) => listener(port) }, services);
  return { ...services, port };
}

test('panel state includes the active tab and recovers independently from read failures', async (t) => {
  const { port, workflows, native, browser, notifications, visual } = fixture(t);
  assert.deepEqual(
    (await port.request('state', { windowId: 5 })).result,
    {
      owner: panel,
      active: tab,
      running: { tasks: 0, agents: 0, workflows: 0, recordings: 1 },
      nativeStatus: 'Disconnected',
      nativeEnabled: false,
      companionProfile: 'fixture',
      hasSiteAccess: true,
      alerts: true,
      visualActive: true,
      workflows: { paused: false },
    },
    'assemble all panel state',
  );
  assert.deepEqual(browser.activeTab.mock.calls[0].arguments, [5], 'read the panel window');
  for (const fn of [workflows.state, native.profile, browser.hasAccess, notifications.allowed]) {
    fn.mock.mockImplementation(async () => {
      throw new Error('unavailable');
    });
  }
  visual.active.mock.mockImplementation(() => undefined);
  assert.deepEqual(
    (await port.request('state')).result,
    {
      owner: panel,
      active: tab,
      running: { tasks: 0, agents: 0, workflows: 0, recordings: 0 },
      nativeStatus: 'Disconnected',
      nativeEnabled: false,
      companionProfile: undefined,
      hasSiteAccess: false,
      alerts: false,
      visualActive: false,
      workflows: undefined,
    },
    'fall back only for unavailable services',
  );
  browser.activeTab.mock.mockImplementation(async () => ({ ...tab, url: 'chrome://newtab/' }));
  assert.equal((await port.request('state')).result.hasSiteAccess, false, 'skip site permission on browser pages');
  browser.activeTab.mock.mockImplementation(async () => undefined);
  assert.equal(
    (await port.request('state')).result.hasSiteAccess,
    false,
    'report no site permission without an active tab',
  );
});

test('panel state forwards the direction of a companion mismatch', async (t) => {
  const { native, port } = fixture(t);
  Object.assign(native, { status: 'Companion version mismatch', newerCompanion: true });
  assert.equal((await port.request('state')).result.newerCompanion, true);
});

test('panel commands forward ownership, active tab, and boolean choices', async (t) => {
  const { port, controller, native } = fixture(t);
  const files = [{ name: 'fixture.txt' }];
  const details = { tabId: tab.id, origin: 'https://fixture.test' };
  const calls = [
    [
      'share',
      { ...details, owner: 'agent' },
      controller.share,
      [{ id: 1, type: 'share', ...details, owner: 'agent', panel }],
    ],
    ['share', details, controller.share, [{ id: 1, type: 'share', ...details, owner: panel, panel }]],
    ['attachments', { ...details, files }, controller.attachFiles, [tab.id, details.origin, files]],
    ['release', { tabId: tab.id }, controller.release, [tab.id]],
    ['review', { approvalId: 'approval', allow: true }, controller.finishApproval, ['approval', true]],
    ['review', { approvalId: 'approval', allow: 1 }, controller.finishApproval, ['approval', false]],
    ['resume-handoff', { tabId: tab.id, handoffId: 'handoff' }, controller.resumeHandoff, ['handoff', tab.id]],
    ['connect', {}, native.setEnabled, [true]],
    ['disconnect', {}, native.setEnabled, [false]],
    ['companion-profile', { profile: 'fixture' }, native.setProfile, ['fixture']],
  ];
  for (const [offset, [command, fields, handler, args]] of calls.entries()) {
    const id = offset + 1;
    const count = handler.mock.callCount();
    assert.deepEqual(await port.request(command, fields), { id, result: undefined }, `acknowledge ${command}`);
    const expected = command === 'share' ? [{ ...args[0], id }] : args;
    assert.deepEqual(
      handler.mock.calls.slice(count).map(({ arguments: forwarded }) => forwarded.slice(0, args.length)),
      [expected],
    );
  }
  const behind = await port.request('resume-handoff', { tabId: tab.id + 1, handoffId: 'behind' });
  assert.equal(behind.error, undefined, 'resume a tab that is not in front');
  assert.deepEqual(controller.resumeHandoff.mock.calls.at(-1).arguments, ['behind', tab.id + 1]);
  controller.resumeHandoff = undefined;
  assert.equal(
    (await port.request('resume-handoff', { tabId: tab.id })).error,
    'noPendingHandoff',
    'report unavailable handoff support',
  );
  for (const type of [null, 'toString']) {
    assert.equal((await port.request(type)).error, 'unknownPanelRequest', 'reject invalid commands');
  }
});

test('a large sidebar selection arrives in parts and is attached once', async (t) => {
  const { port, controller } = fixture(t);
  const file = { id: '1', index: 0 };
  await port.request('attachment-part', {
    part: { ...file, type: 'upload-file', name: 'large.txt', mimeType: 'text/plain' },
  });
  for (const data of ['Zml4', 'dHVyZQ=='])
    await port.request('attachment-part', { part: { ...file, type: 'upload-chunk', data } });
  await port.request('attachments', { tabId: tab.id, origin: 'https://fixture.test', upload: '1' });
  assert.deepEqual(controller.attachFiles.mock.calls[0].arguments, [
    tab.id,
    'https://fixture.test',
    [{ name: 'large.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }],
  ]);
});

test('workflow and recording commands pass only the requested settings to their ports', async (t) => {
  const { port, workflows, visual, controller } = fixture(t);
  const tabId = tab.id;
  const workflowId = 'recipe';
  const values = { 0: 'fixture' };
  const commands = [
    ['workflow-record', { tabId }, workflows.start, [{ tabId, panel }]],
    ['workflow-save', { name: 'recipe' }, workflows.saveRecording, ['recipe']],
    ['workflow-cancel', {}, workflows.cancelRecording, []],
    [
      'workflow-check-create',
      { tabId, name: 'check', phrase: 'match' },
      workflows.createCheck,
      [{ tabId, panel, name: 'check', phrase: 'match' }],
    ],
    ['workflow-check', { workflowId }, workflows.check, [workflowId]],
    ['workflow-schedule', { workflowId, minutes: 60 }, workflows.schedule, [workflowId, 60]],
    ['workflow-remove', { workflowId }, workflows.remove, [workflowId]],
    ['workflow-resume', {}, workflows.resume, []],
    ['visual-frame', { recordingId: 'clip' }, visual.frame, [panel, 'clip']],
    ['visual-stop', { recordingId: 'clip' }, visual.stopOwned, [panel, 'clip']],
    ['stop', {}, controller.stop, []],
  ];
  for (const [command, fields, handler, args] of commands) {
    assert.equal((await port.request(command, fields)).error, undefined, `accept ${command}`);
    assert.deepEqual(handler.mock.calls[0].arguments, args, `forward ${command}`);
  }
  assert.deepEqual(
    (await port.request('workflow-run', { workflowId, tabId, values })).result,
    { steps: 2 },
    'return the replay receipt',
  );
  const [replay] = workflows.replay.mock.calls[0].arguments;
  assert.deepEqual(
    { ...replay, signal: replay.signal.aborted },
    { id: workflowId, panel, tabId, values, signal: false },
    'pass the panel lifetime to workflow replay',
  );
  for (const enabled of [true, false]) {
    const choice = enabled ? true : 'true';
    await port.request('visual-start', { tabId, windowId: 5, followNavigation: choice, pointerOverlay: choice });
    assert.deepEqual(
      visual.start.mock.calls.at(-1).arguments,
      [{ panel, tabId, windowId: 5, followNavigation: enabled, pointerOverlay: enabled }],
      'require explicit true for recording options',
    );
  }
  assert.equal(workflows.pause.mock.callCount(), 1, 'pause workflows on Stop');
  assert.equal(visual.stopAll.mock.callCount(), 1, 'stop all recordings on Stop');
  port.close();
  assert.deepEqual(visual.stopPanel.mock.calls[0].arguments, [panel], 'close recordings owned by the panel');
  assert.equal(replay.signal.aborted, true, 'abort replay on panel close');
});

test('the panel aborts individual calls and suppresses both success and error replies after close', async (t) => {
  const { port, controller, capabilities, panels } = fixture(t, { recording: false });
  const operations = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  let index = 0;
  controller.call.mock.mockImplementation(() => operations[index++].promise);
  const fields = { name: 'browser_list_tabs', args: {} };
  const request = port.request('call', fields, 10);
  const [, , options] = controller.call.mock.calls[0].arguments;
  assert.deepEqual(capabilities.validateCall.mock.calls[0].arguments, [fields.name, fields.args], 'validate the call');
  const uncancelled = port.request('call', fields, 11);
  const nextSignal = controller.call.mock.calls[1].arguments[2].signal;
  await port.request('cancel', { callId: 10 });
  assert.equal(options.signal.aborted, true, 'cancel the requested call');
  assert.equal(nextSignal.aborted, false, 'a concurrent call retains its own signal');
  operations[0].resolve({ tabs: [] });
  assert.deepEqual(await request, { id: 10, result: { tabs: [] } }, 'send completed call replies while connected');
  await port.request('cancel', { callId: 10 });

  const failed = port.request('call', fields, 12);
  await port.request('stop');
  const count = port.post.mock.callCount();
  port.close();
  operations[1].resolve({});
  operations[2].reject(new Error('late failure'));
  assert.deepEqual(await Promise.all([uncancelled, failed]), [undefined, undefined]);
  assert.equal(port.post.mock.callCount(), count, 'skip all replies after disconnect');
  assert.equal(panels.size, 0, 'remove the closed panel');
  assert.deepEqual(controller.disconnect.mock.calls[0].arguments, [panel], 'disconnect the owning session');
  assert.equal(controller.call.mock.calls[1].arguments[2].signal.aborted, true, 'abort outstanding calls');
});

test('a panel whose session cannot connect is disconnected without being registered', (t) => {
  const { port, panels } = fixture(t, {
    setup({ controller }) {
      controller.connect.mock.mockImplementation(() => {
        throw new Error('session limit');
      });
    },
  });
  assert.equal(port.disconnect.mock.callCount(), 1, 'disconnect the refused connection');
  assert.equal(panels.size, 0, 'leave refused panels out of the notification set');
});

test('a reopened sidebar rejoins its running task and sends chat commands to the background', async (t) => {
  const owner = 'panel:previous';
  const tasks = {
    ready: Promise.resolve(),
    owner: t.mock.fn((id) => (id === 7 ? owner : undefined)),
    hasOwner: t.mock.fn((id) => id === owner),
    runningCount: () => 1,
    state: t.mock.fn((id) => (id === 7 ? { running: true, messages: [] } : undefined)),
    start: t.mock.fn(),
    clear: t.mock.fn(),
    stop: t.mock.fn(),
  };
  const taskHistory = { list: t.mock.fn(async () => [{ prompt: 'Fixture' }]), disconnect: t.mock.fn() };
  const { port, controller } = fixture(t, {
    setup: (services) => Object.assign(services, { tasks, taskHistory, panelOwners: new Map([[owner, 1]]) }),
  });
  const state = await port.request('state', { windowId: 7 });
  assert.deepEqual(state.result.chat, { running: true, messages: [] });
  assert.deepEqual(state.result.tasks, [{ prompt: 'Fixture' }]);
  assert.equal(state.result.owner, owner);
  assert.equal(controller.disconnect.mock.calls[0].arguments[0], panel);
  taskHistory.list.mock.mockImplementationOnce(async () => {
    throw new Error('Offline');
  });
  assert.deepEqual((await port.request('state', { windowId: 7 })).result.tasks, []);
  await port.request('start-chat', { windowId: 7, prompt: 'Fixture' });
  assert.deepEqual(tasks.start.mock.calls[0].arguments, [{ windowId: 7, owner, prompt: 'Fixture', keyId: undefined }]);
  await port.request('clear-chat', { windowId: 7 });
  assert.deepEqual(tasks.clear.mock.calls[0].arguments, [7]);
  await port.request('stop');
  assert.equal(tasks.stop.mock.callCount(), 1);
  port.close();
  assert.equal(controller.disconnect.mock.callCount(), 1, 'an overlapping panel remains connected');
});

test('closed ports ignore queued requests while sidebar tasks are restored', async (t) => {
  let restored;
  const ready = new Promise((resolve, reject) => {
    restored = reject;
  });
  const tasks = { ready, owner: t.mock.fn(), hasOwner: () => false };
  const { port, controller } = fixture(t, {
    setup: (services) => {
      services.tasks = tasks;
    },
  });
  const pending = port.request('state');
  port.close();
  restored(new Error('Session storage is unavailable'));
  assert.equal(await pending, undefined);
  assert.equal(tasks.owner.mock.callCount(), 0);
  assert.equal(controller.disconnect.mock.calls[0].arguments[0], panel);
});

test('closing a sidebar preserves its running task grant until the task owner disconnects', async (t) => {
  const tasks = {
    ready: Promise.resolve(),
    owner: (id) => (id === 7 ? panel : undefined),
    hasOwner: (id) => id === panel,
    state: () => ({ running: true }),
    runningCount: () => 1,
  };
  const browser = {
    tab: async () => tab,
    activeTab: async () => tab,
    frames: async () => [],
    hasAccess: async () => true,
  };
  const controller = createController({ browser });
  t.after(() => controller.stop());
  const { port, panels } = fixture(t, {
    setup: (services) => Object.assign(services, { browser, controller, tasks, capabilities: capabilityProfile() }),
  });
  assert.equal((await port.request('share', { tabId: tab.id, origin: new URL(tab.url).origin })).error, undefined);
  assert.equal((await port.request('state', { windowId: 7 })).result.active.owner, panel);
  assert.deepEqual(
    (await port.request('call', { name: 'browser_list_tabs' })).result.tabs.map(({ tabId }) => tabId),
    [tab.id],
  );
  assert.equal((await port.request('call', { name: 'browser_snapshot', args: { tabId: 0 } })).error, 'Invalid tabId.');
  port.close();
  assert.equal(panels.size, 0);
  assert.deepEqual(
    (await controller.call(panel, 'browser_list_tabs')).tabs.map(({ tabId }) => tabId),
    [tab.id],
  );
  controller.disconnect(panel);
  await assert.rejects(controller.call(panel, 'browser_list_tabs'), /disconnected/i);
});

test('Stop all includes connected idle and waiting sessions, and single Stop targets its session', async (t) => {
  const agents = [
    { id: 'agent:active', acting: true },
    { id: 'agent:idle', acting: false },
    { id: 'agent:waiting', acting: false },
  ];
  const { port, native, controller, visual } = fixture(t, {
    setup({ workflows, controller }) {
      workflows.runningCounts = () => ({ workflows: 2, recordings: 1 });
      controller.stateFor.mock.mockImplementation(() => ({ agents }));
    },
  });
  const counts = { tasks: 0, agents: 3, workflows: 2, recordings: 2 };
  assert.deepEqual((await port.request('state')).result.running, counts);
  await port.request('stop-agent', { owner: 'agent:idle' });
  assert.equal(native.stopClient.mock.calls[0].arguments[0], 'agent:idle');
  assert.equal(controller.stop.mock.callCount(), 0);
  assert.deepEqual((await port.request('stop')).result, counts);
  assert.deepEqual(
    native.stopClient.mock.calls.slice(1).map(({ arguments: [owner] }) => owner),
    agents.map(({ id }) => id),
  );
  assert.equal(controller.stop.mock.callCount(), 1);
  assert.equal(visual.stopAll.mock.callCount(), 1);
});

test('Follow routes the selected owner and pressed state', async (t) => {
  const setFollow = t.mock.fn((_owner, enabled) => ({ enabled }));
  const { port } = fixture(t, { setup: ({ controller }) => Object.assign(controller, { setFollow }) });
  const owner = 'agent:fixture';
  assert.deepEqual((await port.request('follow-agent', { owner, enabled: true })).result, { enabled: true });
  assert.deepEqual((await port.request('follow-agent', { owner })).result, { enabled: false });
  assert.deepEqual(
    setFollow.mock.calls.map(({ arguments: args }) => args),
    [
      [owner, true],
      [owner, false],
    ],
  );
});

test('Agents page controls route delivery to the selected recipient in the sidebar’s window', async (t) => {
  const send = t.mock.fn(async () => ({ id: 'page' }));
  const takeNotice = t.mock.fn(() => 'pageSendComplete');
  const { port } = fixture(t, { setup: (services) => Object.assign(services, { pageSharing: { send, takeNotice } }) });
  const fields = { windowId: 7, owner: 'agent:chosen' };
  for (const [type, mode] of [
    ['send-selection', 'selection'],
    ['pick-element', 'pick'],
    ['send-page-picture', 'picture'],
  ]) {
    assert.deepEqual((await port.request(type, fields)).result, { id: 'page' });
    const [{ signal, ...request }] = send.mock.calls.at(-1).arguments;
    assert.deepEqual(request, { ...fields, mode });
    assert.equal(signal instanceof AbortSignal, mode !== 'selection');
  }
  const { result } = await port.request('state', fields);
  assert.equal(result.pageSendNotice, 'pageSendComplete');
  assert.deepEqual(takeNotice.mock.calls[0].arguments, [7]);
});

test('a sidebar follows successive task owners and unregisters each previous owner', async (t) => {
  let owner = 'panel:second';
  const tasks = {
    ready: Promise.resolve(),
    owner: () => owner,
    hasOwner: () => false,
    state() {},
    runningCount: () => 0,
  };
  const { port, controller } = fixture(t, { setup: (services) => Object.assign(services, { tasks }) });
  assert.equal((await port.request('state', { windowId: 7 })).result.owner, owner);
  owner = 'panel:third';
  assert.equal((await port.request('state', { windowId: 7 })).result.owner, owner);
  port.close();
  assert.deepEqual(
    controller.disconnect.mock.calls.map(({ arguments: [id] }) => id),
    [panel, 'panel:second', owner],
  );
});

test('a detached panel cannot cause a second rejection on a failed request', async (t) => {
  const { port } = fixture(t);
  port.post.mock.mockImplementation(() => {
    throw new Error('detached');
  });
  assert.equal((await port.request('unknown')).error, 'unknownPanelRequest');
  assert.equal(port.post.mock.callCount(), 1);
});

test('the sidebar posts a profile receipt before running its reconnect effect', async (t) => {
  const { port, native } = fixture(t);
  const receipt = { profile: 'fixture', saved: true, reconnecting: true };
  const reconnect = t.mock.fn(() => {
    assert.deepEqual(port.post.mock.calls.at(-1).arguments[0].result, receipt);
  });
  native.setProfile.mock.mockImplementation((_profile, afterReply) => {
    afterReply(reconnect);
    return receipt;
  });
  assert.deepEqual((await port.request('companion-profile', { profile: 'fixture' })).result, receipt);
  assert.equal(reconnect.mock.callCount(), 1);
});

test('accepted sidebar stops still close their sessions if the workflow pause stalls', async (t) => {
  const timers = new Map();
  let nextTimer = 0;
  const { port, native, workflows, controller } = fixture(t, {
    setup(services) {
      services.timers = {
        setTimeout(run, delay) {
          assert.equal(delay, 1000);
          timers.set(++nextTimer, run);
          return nextTimer;
        },
        clearTimeout(timer) {
          timers.delete(timer);
        },
      };
    },
  });
  const pending = Promise.withResolvers();
  workflows.pause.mock.mockImplementation(() => pending.promise);
  controller.stateFor.mock.mockImplementation(() => ({ agents: [{ id: 'agent:idle' }] }));
  const close = t.mock.fn();
  native.stopClient.mock.mockImplementation((_owner, afterReply) => {
    afterReply(close);
    return true;
  });
  const request = port.request('stop');
  assert.equal(close.mock.callCount(), 0);
  port.close();
  for (const run of timers.values()) run();
  assert.equal(close.mock.callCount(), 1);
  pending.resolve();
  assert.equal(await request, undefined);
  assert.equal(close.mock.callCount(), 1);
});

test('panel state names a profile change that failed, including one to the default profile', async (t) => {
  const { port, native } = fixture(t);
  native.profileFailure = '';
  assert.equal((await port.request('state')).result.companionProfileFailed, '');
});

test('cancelling a waiting element picker stops it on the page', async (t) => {
  const owner = 'agent:recipient';
  const page = { id: 7, windowId: 2, url: 'https://fixture.test/' };
  const frame = { frameId: 0, documentId: 'main', documentLifecycle: 'active', url: page.url };
  const runInPage = t.mock.fn(async (_id, _document, { kind }) =>
    kind === 'share-pick-stop' ? { closed: true } : new Promise(() => {}),
  );
  const sendPage = t.mock.fn();
  const pageSharing = createPageSharing(
    {
      browser: { activeTab: async () => page, frames: async () => [frame], runInPage },
      controller: { stateFor: () => ({ agents: [{ id: owner }] }) },
      agentChat: { sendPage },
      notify() {},
    },
    { newId: () => 'picker' },
  );
  const { port } = fixture(t, {
    setup: (services) => {
      services.pageSharing = pageSharing;
    },
  });
  const picking = port.request('pick-element', { windowId: 2, owner }, 41);
  await new Promise((resolve) => setImmediate(resolve));
  const kinds = () => runInPage.mock.calls.map(({ arguments: [, , { kind }] }) => kind);
  assert.equal(kinds().includes('share-pick-stop'), false);
  await port.request('cancel', { callId: 41 });
  assert.equal((await picking).result, null);
  assert.equal(kinds().includes('share-pick-stop'), true);
  assert.equal(sendPage.mock.callCount(), 0);
});

test('the panel manages saved keys and no reply carries a key value', async (t) => {
  const { keys } = keyStore();
  const { port } = fixture(t, { setup: (services) => Object.assign(services, { modelKeys: keys }) });
  const first = (await port.request('key-save', sampleEntry)).result.keyId;
  const second = (await port.request('key-save', { ...sampleEntry, name: 'Home' })).result.keyId;
  await port.request('key-default', { keyId: second });
  const state = (await port.request('state', { windowId: 5 })).result;
  assert.equal(state.keys.defaultId, second);
  assert.deepEqual(
    state.keys.entries.map(({ name }) => name),
    ['Work', 'Home'],
  );
  await port.request('key-delete', { keyId: first });
  assert.equal((await keys.list()).entries.length, 1);
  assert.equal((await port.request('key-delete', { keyId: 'gone' })).error, undefined);
  assert.equal((await port.request('key-default', { keyId: 'gone' })).error, 'That saved key no longer exists.');
  assert.doesNotMatch(JSON.stringify(port.post.mock.calls), /sample-secret/);
  t.mock.method(keys, 'list', async () => {
    throw new Error('Storage unavailable');
  });
  assert.equal('keys' in (await port.request('state', { windowId: 5 })).result, false);
});
