import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createController } from '../../../../src/core/controller/index.js';

const tabId = 7;
const owner = 'sidebar';
const origin = 'https://fixture.test';
const tab = { id: tabId, url: origin + '/' };
const dialog = { id: 'dialog', type: 'prompt', message: 'Fixture prompt' };

function pagePort(actionStarted, pageResponse) {
  const frame = { frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: tab.url };
  return {
    tab: async () => tab,
    hasAccess: async () => true,
    frames: async () => [frame],
    async runInPage(_id, _documentId, { kind, snapshotId }) {
      if (kind === 'snapshot') {
        return { title: 'Fixture', elements: [{ ref: `${snapshotId}:1`, role: 'button', label: 'Open prompt' }] };
      }
      if (kind === 'inspect') return { role: 'button', label: 'Open prompt', signature: 'fixture' };
      assert.equal(kind, 'act');
      actionStarted.resolve();
      return pageResponse.promise;
    },
  };
}

async function fixture() {
  const actionStarted = Promise.withResolvers();
  const pageResponse = Promise.withResolvers();
  const browser = pagePort(actionStarted, pageResponse);
  const dialogs = { responses: [], opened: Promise.withResolvers(), observed: undefined, closed: 0 };
  const timers = new Map();
  const control = createController(
    {
      browser,
      dialogs: {
        watch: async () => ({ watching: true }),
        stop: async () => {},
        status: () => ({ watching: true, dialog: dialogs.observed }),
        observed: () => dialogs.observed,
        opening: () => ({ result: dialogs.opened.promise, close: () => dialogs.closed++ }),
        async respond(tabId, id, { accept, input }) {
          dialogs.responses.push([tabId, id, { accept, input }]);
          dialogs.observed = undefined;
          dialogs.opened.resolve();
          return { handled: true };
        },
      },
    },
    {
      reviewActions: true,
      setTimeout(callback, delay) {
        const timer = Symbol('timer');
        timers.set(timer, { callback, delay });
        return timer;
      },
      clearTimeout: (timer) => timers.delete(timer),
    },
  );
  const call = (name, args) => control.call(owner, name, { args: { tabId, ...args } });
  const manageDialog = (action, text) => call('browser_dialog', { action, ...(text && { text }) });
  control.connect(owner, 'Fixture sidebar');
  await control.share({ tabId, owner, panel: owner, origin });
  return { control, call, manageDialog, actionStarted, pageResponse, timers, dialogs, browser };
}

async function approval(control, description) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const [review] = control.stateFor(owner, tab).approvals;
    if (review) {
      assert.equal(review.description, description);
      return review;
    }
    await setImmediate();
  }
  assert.fail('The action did not request approval.');
}

test('dialog review bypasses a busy action and an expired decision leaves the dialog pending', async () => {
  const { control, call, manageDialog, actionStarted, pageResponse, timers, dialogs } = await fixture();
  const snapshot = await call('browser_snapshot');
  const [{ ref }] = snapshot.frames[0].elements;
  assert.deepEqual(await manageDialog('watch'), { tabId, watching: true });
  await assert.rejects(manageDialog('dismiss'), { message: 'There is no observed dialog in this tab.' });

  const click = call('browser_click', { ref });
  control.finishApproval((await approval(control, 'Click button “Open prompt”')).id, true);
  await actionStarted.promise;
  assert.equal(timers.size, 0);
  await assert.rejects(call('browser_snapshot'), { message: 'This tab already has a tool call in progress.' });

  dialogs.observed = dialog;
  await assert.rejects(call('browser_snapshot'), {
    message: 'Handle the Chrome dialog before using other tools in this tab.',
  });
  assert.deepEqual(await manageDialog('status'), { tabId, watching: true, dialog });
  const dismiss = assert.rejects(manageDialog('dismiss'), { message: 'Dialog action declined or cancelled.' });
  const expired = await approval(control, 'Dismiss prompt “Fixture prompt”');
  const [timer] = timers.values();
  assert.equal(timer.delay, 100_000);
  timer.callback();
  await dismiss;
  control.finishApproval(expired.id, true);
  assert.deepEqual(dialogs.responses, []);
  assert.deepEqual(control.stateFor(owner, tab).approvals, []);
  assert.equal(timers.size, 0);

  const accept = manageDialog('accept', 'Fixture reply');
  control.finishApproval((await approval(control, 'Accept prompt “Fixture prompt” with “Fixture reply”')).id, true);
  assert.deepEqual(await accept, { tabId, handled: true });
  assert.deepEqual(dialogs.responses, [[tabId, dialog.id, { accept: true, input: 'Fixture reply' }]]);
  assert.deepEqual(await click, {
    tabId,
    action: 'click',
    dispatched: 'queued',
    requiresDialog: true,
    observed: 'Chrome opened a JavaScript dialog. Handle it before continuing.',
  });
  pageResponse.resolve({ dispatched: true });
  assert.equal(dialogs.closed, 1);
  assert.deepEqual(await manageDialog('stop'), { tabId, watching: false });
  assert.equal((await call('browser_snapshot')).tabId, tabId);
});

test('an embedded action rejects a dialog observed during point mapping', async () => {
  const { control, call, manageDialog, dialogs, browser } = await fixture();
  const [root] = await browser.frames();
  const childOrigin = 'https://embedded.test';
  const child = {
    frameId: 1,
    parentFrameId: root.frameId,
    parentDocumentId: root.documentId,
    documentId: 'embedded',
    documentLifecycle: 'active',
    url: childOrigin + '/',
  };
  browser.frames = async () => [root, child];
  const point = { x: 10, y: 20 };
  const requests = [];
  const { runInPage } = browser;
  browser.runInPage = async (id, documentId, operation) => {
    requests.push(operation.kind);
    if (operation.kind === 'pointer-point') return point;
    if (operation.kind === 'act') return { dispatched: true };
    return runInPage(id, documentId, operation);
  };
  browser.frameGeometry = async (id, documentId, operation) => {
    assert.equal(id, tabId);
    if (documentId === child.documentId) {
      assert.deepEqual(operation, { kind: 'parent-index', origin: childOrigin });
      return { index: 0 };
    }
    assert.equal(documentId, root.documentId);
    assert.deepEqual(operation, { kind: 'owner-point', origin, index: 0, point });
    assert.equal(dialogs.observed, undefined);
    dialogs.observed = dialog;
    return { x: 30, y: 50 };
  };
  await manageDialog('watch');
  const { frames } = await call('browser_snapshot');
  const [{ ref }] = frames.find(({ frameId }) => frameId === child.frameId).elements;

  const rejected = assert.rejects(call('browser_click', { ref }), {
    message: 'Handle the Chrome dialog before using other tools in this tab.',
  });
  control.finishApproval((await approval(control, 'Click button “Open prompt”')).id, true);
  await rejected;
  assert.equal(dialogs.observed, dialog);
  assert.deepEqual(
    requests.filter((kind) => kind !== 'change-start'),
    ['snapshot', 'snapshot', 'inspect', 'pointer-point'],
  );
});

test('listing tabs releases a grant whose tab lookup fails and rejects disconnected calls', async () => {
  const { control, browser } = await fixture();
  const failed = new Error('The tab disappeared.');
  const original = browser.tab;
  browser.tab = async () => {
    throw failed;
  };
  assert.deepEqual(
    await control.call(owner, 'browser_list_tabs'),
    { tabs: [], paused: false },
    'omit inaccessible tabs',
  );
  browser.tab = original;
  assert.equal(control.stateFor(owner, tab).active.owner, undefined, 'release the grant on a failed lookup');
  await assert.rejects(
    control.call(owner, 'browser_list_tabs', { signal: AbortSignal.abort() }),
    { name: 'AbortError' },
    'reject an already aborted tool call',
  );
  control.disconnect(owner);
  await assert.rejects(control.call(owner, 'browser_list_tabs'), /disconnected/, 'require a connected session');
});

test('a successful batch checkpoints distinct tool receipts in execution order', async () => {
  const { control } = await fixture();
  const name = 'browser_list_tabs';
  const steps = [
    { name, arguments: {} },
    { name: 'browser_snapshot', arguments: { tabId } },
  ];
  const checkpoints = [];
  const receipt = await control.call(owner, 'browser_batch', {
    args: { steps },
    checkpoint: (progress, entry) => checkpoints.push([progress, entry]),
  });
  const listed = { name, result: { paused: false, tabs: [{ tabId, url: tab.url }] } };
  const snapshot = receipt.entries[1];
  assert.equal(snapshot.name, 'browser_snapshot');
  assert.deepEqual(
    snapshot.result.frames.map(({ frameId, title }) => [frameId, title]),
    [[0, 'Fixture']],
  );
  assert.deepEqual(receipt, { complete: true, entries: [listed, snapshot] }, 'finish both steps in order');
  assert.deepEqual(
    checkpoints,
    [
      [1, listed],
      [2, snapshot],
    ],
    'publish the matching receipt at each boundary',
  );
  assert.notEqual(checkpoints[0][1], checkpoints[1][1], 'checkpoints own a distinct receipt for each step');
});

test('a batch executes and checkpoints each step when the same tool is requested twice', async (t) => {
  const { control, browser } = await fixture();
  const lookup = t.mock.method(browser, 'tab');
  const name = 'browser_list_tabs';
  const checkpoints = [];
  const receipt = await control.call(owner, 'browser_batch', {
    args: {
      steps: [
        { name, arguments: {} },
        { name, arguments: {} },
      ],
    },
    checkpoint: (progress, entry) => checkpoints.push([progress, entry]),
  });
  const entry = { name, result: { paused: false, tabs: [{ tabId, url: tab.url }] } };
  assert.deepEqual(receipt, { complete: true, entries: [entry, entry] });
  assert.deepEqual(
    lookup.mock.calls.map(({ arguments: args }) => args),
    [[tabId], [tabId]],
  );
  assert.deepEqual(checkpoints, [
    [1, entry],
    [2, entry],
  ]);
  assert.notEqual(checkpoints[0][1], checkpoints[1][1]);
});

test('extension dispatch keeps all browser routing in the MCP session', async () => {
  const { control } = await fixture();
  for (const name of ['list_connected_browsers', 'select_browser', 'switch_browser']) {
    const args = name === 'list_connected_browsers' ? {} : { browser: 'chrome' };
    await assert.rejects(control.call(owner, name, { args }), {
      message: 'Browser selection belongs to the MCP session.',
    });
  }
  assert.deepEqual((await control.call(owner, 'browser_list_tabs')).tabs, [{ tabId, url: tab.url }]);
  control.stop();
});

test('controller uses the injected browser schema before any tool runs', async () => {
  const { capabilityProfile } = await import('../../../../src/protocol/capabilities.js');
  const control = createController({ browser: {} }, { validateCall: capabilityProfile('firefox').validateCall });
  control.connect(owner, 'Fixture sidebar');
  await assert.rejects(
    control.call(owner, 'browser_upload', {
      args: { tabId, ref: '00000000-0000-4000-8000-000000000000:1', chooser: false, screenshot: true },
    }),
    /"chooser" is unavailable/,
  );
  await assert.rejects(
    control.call(owner, 'browser_dialog', { args: { tabId, action: 'watch' } }),
    /unavailable in Firefox/,
  );
});

test('controller rejects a name without a handler before reaching a page', async () => {
  const control = createController({ browser: {} }, { validateCall: (_name, args) => args });
  control.connect(owner, 'Fixture sidebar');
  await assert.rejects(
    control.call(owner, 'browser_unregistered', { args: { tabId } }),
    /No controller handler for "browser_unregistered"/,
  );
});

test('browser_settings reaches its service with the reply hook, and shared tabs are counted', async (t) => {
  const service = { call: t.mock.fn(async () => ({ saved: true })) };
  const control = createController({ browser: {}, settings: service });
  control.connect(owner, 'Fixture sidebar');
  const args = { action: 'stop_all' };
  const afterReply = () => {};
  await control.call(owner, 'browser_settings', { args });
  await control.call(owner, 'browser_settings', { args, afterReply });
  const [plain, deferred] = service.call.mock.calls.map(({ arguments: [request] }) => request);
  assert.equal(Object.hasOwn(plain, 'afterReply'), false);
  assert.equal(deferred.afterReply, afterReply);
  assert.equal(control.sharedTabs(), 0);
});
