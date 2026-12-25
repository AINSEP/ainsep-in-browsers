import assert from 'node:assert/strict';
import test from 'node:test';
import { batch } from '../../../src/core/controller/composite.js';
import { createController } from '../../../src/core/controller/index.js';

const owner = 'fixture-panel';
const tabId = 7;
const origin = 'https://fixture.test';
const approvedFile = { name: 'selected.txt', data: 'Zml4dHVyZQ==', mimeType: 'text/plain' };

async function fixture(t, extraPorts = {}) {
  const tab = { url: origin + '/', id: tabId, status: 'complete', windowId: 1 };
  const active = new Map([[tabId, tab]]);
  const state = { access: true, clock: 0 };
  const log = [];
  const recorded = [];
  const ports = {
    browser: {
      async tab(id) { return active.get(id); },
      async hasAccess() { return state.access; },
      async frames(id) { return [{ frameId: 0, documentId: `doc-${id}`, documentLifecycle: 'active', url: active.get(id).url }]; },
      async runInFrames(id, targets, operation) {
        return Promise.all(targets.map(async ({ documentId }) => ({
          documentId, result: await this.runInPage(id, documentId, operation),
        })));
      },
      async runInPage(id, documentId, operation) {
        assert.equal(id, tabId);
        assert.equal(documentId, 'doc-7');
        if (operation.kind === 'snapshot') {
          return { title: 'Fixture', text: 'example page text', elements: [{ ref: `${operation.snapshotId}:1`, label: 'Fixture button', role: 'button' }] };
        }
        log.push(operation);
        if (operation.kind === 'inspect') return { label: 'Fixture button', role: 'button', signature: 'same' };
        if (operation.kind === 'act') {
          if (state.actError) throw state.actError;
          return { dispatched: true };
        }
        if (operation.kind === 'rank-find') return { matches: state.findOversize
          ? Array.from({ length: 10 }, () => ({ value: 'a'.repeat(120) }))
          : [{ value: 'a', score: 3, ref: state.currentRef }, { value: 'b', score: 0 }], omitted: false };
        if (operation.kind === 'read-ref') return { role: 'button', enabled: true };
        if (operation.kind === 'wait-probe') return { matched: state.matched ?? false, omitted: state.scanLimited };
        assert.fail(`Unexpected ${operation.kind} page operation`);
      },
      async navigate(id, url) { log.push(['navigate', id, url]); active.get(id).url = url; },
      async focusTab(id) { log.push(['focus', id]); },
      async closeTab(id) { log.push(['close', id]); active.delete(id); },
    },
    async diagnostics({ documentId, detail }) { log.push(['diagnostics', documentId, detail]); return { requests: 3 }; },
    files: { async download({ documentId, url }) { log.push(['download', documentId, url]); return { saved: true }; }, async exportPdf({ documentId }) { log.push(['pdf', documentId]); return { saved: true }; } },
    ...extraPorts,
  };
  const control = createController(ports, {
    reviewActions: true,
    now: () => state.clock,
    setTimeout: (callback, delay) => setTimeout(() => {
      state.clock += delay;
      callback();
    }, delay),
    onOperation: (record) => recorded.push(record),
  });
  control.connect(owner, 'Fixture sidebar');
  t.after(() => control.stop());
  await control.share({ tabId, owner, panel: owner, origin });
  const call = (name, args = {}, signal) => control.call(owner, name, { args: { tabId, ...args }, signal });
  const snapshot = async () => {
    state.currentRef = (await call('browser_snapshot')).frames[0].elements[0].ref;
    return state.currentRef;
  };
  async function approval() {
    // A dispatched action may spend its short grace period waiting for a commit or child tab first.
    for (let attempt = 0; attempt < 100; attempt++) {
      const prompt = control.stateFor(owner, tab).approvals[0];
      if (prompt) return prompt;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('The action did not request approval.');
  }
  async function approve(allow = true) {
    const review = await approval();
    control.finishApproval(review.id, allow);
    return review;
  }
  return { state, tab, control, call, snapshot, approval, approve, log, recorded, ports };
}

test('the controller verifies current read refs and distinguishes a limited absence scan', async (t) => {
  const { state, call, snapshot, control } = await fixture(t);
  const ref = await snapshot();
  assert.deepEqual((await call('browser_find', { query: 'Fixture' })).matches, [{ value: 'a', score: 3, ref, frameId: 0 }, { value: 'b', score: 0, frameId: 0 }]);
  assert.equal((await call('browser_element', { ref })).element.enabled, true);
  state.scanLimited = true;
  const limited = await call('browser_wait', { query: 'Fixture', until: 'absent', timeoutMs: 50 });
  assert.deepEqual(limited, { tabId, conditionMet: false, until: 'absent', timedOut: true, scanLimited: true });
  state.scanLimited = false;
  assert.deepEqual(await call('browser_wait', { ref, until: 'absent', timeoutMs: 50 }), { tabId, conditionMet: true, until: 'absent' });
  control.tabChanged(tabId, { status: 'loading' });
  await assert.rejects(call('browser_element', { ref }), /Stale/);
  await assert.rejects(call('browser_wait', { ref }), /Stale/);
});

test('attachment bytes stay private until an exact current selection receives approval', async (t) => {
  const { call, control, snapshot, approval, approve, log } = await fixture(t);
  const ref = await snapshot();
  await assert.rejects(control.attachFiles(tabId, 'https://unshared.test', [approvedFile]), /Share this tab/);
  await control.attachFiles(tabId, origin, Array(5).fill(approvedFile));
  assert.equal((await call('browser_list_attachments')).files.length, 5);
  await assert.rejects(control.attachFiles(tabId, origin, [{ ...approvedFile, name: '../private' }]), /could not be read/);
  await assert.rejects(control.attachFiles(tabId, origin, [{ ...approvedFile, data: 'not base64' }]), /could not be read/);
  await control.attachFiles(tabId, origin, [approvedFile]);
  const [first] = (await call('browser_list_attachments')).files;
  assert.deepEqual(first, { id: first.id, name: approvedFile.name, mimeType: approvedFile.mimeType });
  const stale = assert.rejects(call('browser_upload', { ref, fileIds: [first.id] }), /attachments changed/);
  const review = await approval();
  assert.match(review.description, /selected.txt/);
  await control.attachFiles(tabId, origin, [{ ...approvedFile, name: 'replacement.txt' }]);
  control.finishApproval(review.id, true);
  await stale;
  assert.ok(log.every(({ kind }) => kind !== 'act'));
  assert.deepEqual(log.find(({ kind }) => kind === 'inspect').files, [{ name: approvedFile.name, mimeType: approvedFile.mimeType }]);
  await assert.rejects(call('browser_upload', { ref, fileIds: [first.id] }), /Select files again/);
  const [replacement] = (await call('browser_list_attachments')).files;
  const upload = call('browser_upload', { ref, fileIds: [replacement.id] });
  await approve();
  assert.equal((await upload).dispatched, true);
  assert.equal(log.at(-1).files[0].data, approvedFile.data);
  await control.attachFiles(tabId, origin, []);
  assert.deepEqual((await call('browser_list_attachments')).files, []);
});

test('attachment names reject every C0 control and both path separators', async (t) => {
  const { control, call } = await fixture(t);
  const attach = (name) => control.attachFiles(tabId, origin, [{ ...approvedFile, name }]);
  const forbidden = [...Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)), '/', '\\'];
  for (const character of forbidden) {
    await assert.rejects(
      attach('before' + character + 'after.txt'),
      { message: 'An attachment could not be read.' },
      'reject filename character U+' + character.charCodeAt(0).toString(16),
    );
  }
  const name = '\u0020\u007f\u0080\u009f📎.txt';
  await attach(name);
  const [attached] = (await call('browser_list_attachments')).files;
  assert.equal(attached.name, name, 'allow adjacent characters, DEL, C1 controls, and Unicode');
});

test('an invalid attachment leaves the previous selection intact', async (t) => {
  const { control, call } = await fixture(t);
  const attach = (files) => control.attachFiles(tabId, origin, files);
  await attach([approvedFile]);
  const before = await call('browser_list_attachments');
  const invalid = [
    ['missing attachment', null],
    ['empty name', { ...approvedFile, name: '' }],
    ['long name', { ...approvedFile, name: 'a'.repeat(201) }],
    ['non-string data', { ...approvedFile, data: 42 }],
    ['misaligned data', { ...approvedFile, data: 'abc' }],
    ['non-string MIME type', { ...approvedFile, mimeType: null }],
    ['long MIME type', { ...approvedFile, mimeType: 'a'.repeat(121) }],
  ];
  for (const [caseName, file] of invalid) {
    await assert.rejects(attach([approvedFile, file]), { message: 'An attachment could not be read.' }, caseName);
  }
  const large = { ...approvedFile, data: 'A'.repeat(4 * 1024 * 1024 + 12) };
  await assert.rejects(
    attach([large, large]),
    { message: 'Attachments must total at most 6 MiB.' },
    'enforce the aggregate attachment size limit',
  );
  assert.deepEqual(await call('browser_list_attachments'), before, 'retain the selected attachment after rejection');
});

test('sharing checks the connection before and after browser access', async (t) => {
  const { control, ports } = await fixture(t);
  const share = { tabId, origin, owner: 'other', panel: owner, transfer: true };
  const lookedUp = [];
  const { tab } = ports.browser;
  ports.browser.tab = async (id) => {
    lookedUp.push(id);
    return tab(id);
  };
  await assert.rejects(control.share(share), { message: 'That connection is no longer waiting.' }, 'require a client');
  control.connect(share.owner, 'Other fixture');
  await assert.rejects(
    control.share(share),
    { message: 'That connection is no longer waiting.' },
    'require a request for shares from a different panel',
  );
  assert.deepEqual(lookedUp, [], 'check the connection before looking up the tab');
  await control.call(share.owner, 'browser_request_tab');
  ports.browser.hasAccess = async () => {
    control.disconnect(share.owner);
    return true;
  };
  await assert.rejects(control.share(share), { message: 'The connection closed.' }, 'recheck after browser access');
  assert.deepEqual(lookedUp, [tabId], 'verify browser access before the second connection check');
});

test('optional action reviews protect dispatch and scrub private URL parts', async (t) => {
  const { control, call, snapshot, approve, log, recorded } = await fixture(t);
  await assert.rejects(call('browser_download', { url: origin + '/archive#fragment' }), /omit fragments/);
  assert.deepEqual(log, []);
  assert.deepEqual(await call('browser_diagnostics'), { tabId, requests: 3 });
  const partial = assert.rejects(call('browser_diagnostics', { detail: true }), /declined/);
  await approve(false);
  await partial;
  const detailed = call('browser_diagnostics', { detail: true });
  await approve();
  assert.equal((await detailed).requests, 3);

  const downloadUrl = 'https://files.test/archive?token=test-fixture-only';
  const download = call('browser_download', { url: downloadUrl });
  const prompt = await approve();
  assert.match(prompt.description, /includes query parameters/);
  assert.ok(!prompt.description.includes('test-fixture-only'));
  assert.equal((await download).saved, true);
  assert.deepEqual(log.at(-1), ['download', 'doc-7', downloadUrl]);
  const pdf = call('browser_pdf');
  await approve();
  assert.equal((await pdf).saved, true);
  const focus = call('browser_tab', { action: 'focus' });
  await approve();
  assert.equal((await focus).focused, true);
  const ref = await snapshot();
  const navigation = call('browser_navigate', { url: origin + '/destination' });
  await approve();
  assert.equal((await navigation).dispatched, true);
  await assert.rejects(call('browser_element', { ref }), /Stale/);
  assert.deepEqual(recorded, [{ tabId, origin, action: 'navigate', path: '/destination' }]);
  const close = call('browser_tab', { action: 'close' });
  await approve();
  assert.equal((await close).disposed, true);
  assert.deepEqual((await control.call(owner, 'browser_list_tabs')).tabs, []);
  assert.deepEqual(log.filter(Array.isArray).map(([kind]) => kind), ['diagnostics', 'diagnostics', 'download', 'pdf', 'focus', 'navigate', 'close']);
});

test('waiting for presence accepts a match even when the scan was limited', async (t) => {
  const { state, call } = await fixture(t);
  state.scanLimited = true;
  const input = { query: 'Fixture', timeoutMs: 50 };
  assert.deepEqual(
    await call('browser_wait', input),
    { tabId, conditionMet: false, until: 'present', timedOut: true, scanLimited: true },
    'time out when the probe cannot find the query',
  );
  state.matched = true;
  assert.deepEqual(
    await call('browser_wait', input),
    { tabId, conditionMet: true, until: 'present' },
    'treat a found match as conclusive',
  );
});

test('plain downloads omit the query notice and a declined save never reaches the file port', async (t) => {
  const { call, approve, log } = await fixture(t);
  await assert.rejects(
    call('browser_download', { url: 'file:///tmp/example' }),
    { message: 'Download URLs must use HTTP(S) and omit fragments.' },
    'reject a non-web URL before approval',
  );
  const url = origin + '/archive';
  const denied = assert.rejects(
    call('browser_download', { url }),
    { message: 'Save declined or cancelled.' },
    'reject a declined download',
  );
  const prompt = await approve(false);
  await denied;
  assert.equal(prompt.description, 'Save the file from ' + url, 'omit the query notice for plain URLs');
  assert.deepEqual(log, [], 'leave the file port untouched');
});

test('screenshot approval after pointer expiry returns the image without a pointer ID', async (t) => {
  let capturedId;
  const { call, approval, control, state } = await fixture(t, {
    nativeInput: { pointer: async () => assert.fail('The pointer should never run.') },
    capture: {
      async screenshot({ pictureId }) {
        capturedId = pictureId;
        return { mimeType: 'image/jpeg', data: 'masked', pointerReady: true };
      },
    },
  });
  const screenshot = call('browser_screenshot');
  const review = await approval();
  assert.equal(review.preview, 'data:image/jpeg;base64,masked', 'review the captured image');
  state.clock += 120_000;
  control.finishApproval(review.id, true);
  const result = await screenshot;
  // Picture IDs use the same UUID shape exposed by the screenshot protocol.
  assert.match(capturedId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
  assert.equal(result.screenshotId, undefined, 'omit the expired pointer ID');
  assert.deepEqual(result.image, { mimeType: 'image/jpeg', data: 'masked' }, 'return the approved image');
});

test('a child tab with a committed web URL can share before it finishes loading', async (t) => {
  const { control, ports, call, approve, tab } = await fixture(t);
  const child = { id: tabId + 1, url: origin + '/child', status: 'loading' };
  const originalTab = ports.browser.tab;
  const operations = [];
  Object.assign(ports.browser, {
    async tab(id) {
      if (id !== child.id) return originalTab(id);
      operations.push('lookup');
      return child;
    },
    async openTab(url, parent) {
      operations.push('open');
      assert.equal(url, child.url, 'open the approved URL');
      assert.equal(parent, tab, 'use the shared tab as the parent');
      return { id: child.id };
    },
  });
  const opened = call('browser_tab', { action: 'open', url: child.url });
  await approve();
  assert.deepEqual(await opened, { tabId: child.id, opened: true, shared: true, grouped: false }, 'return the share receipt');
  assert.deepEqual(operations, ['open', 'lookup', 'lookup'], 'look up the child and recheck access before sharing');
  const shared = await control.call(owner, 'browser_list_tabs');
  assert.deepEqual(shared.tabs, [{ tabId, url: tab.url }, { tabId: child.id, url: child.url }], 'share both tabs');
});

test('a child tab is left unshared after a failed lookup or expired polling window', async (t) => {
  const { control, ports, state, call, approve, tab } = await fixture(t);
  const childId = tabId + 1;
  const originalTab = ports.browser.tab;
  ports.browser.openTab = async () => ({ id: childId });
  ports.browser.groupTab = t.mock.fn();
  const lookups = [
    async () => { throw new Error('Tab disappeared'); },
    async () => {
      state.clock += 4500;
      return { id: childId, url: 'about:blank', status: 'loading' };
    },
  ];
  for (const lookup of lookups) {
    ports.browser.tab = async (id) => id === childId ? lookup() : originalTab(id);
    const opened = call('browser_tab', { action: 'open', url: origin + '/child' });
    await approve();
    assert.deepEqual(await opened, {
      tabId: childId,
      opened: true,
      shared: false,
      observed: 'The browser opened the tab but could not share it. Share the tab directly if access is still needed.',
    }, 'return an unshared receipt when polling cannot authorize the child');
    assert.deepEqual((await control.call(owner, 'browser_list_tabs')).tabs, [{ tabId, url: tab.url }], 'retain only the parent grant');
    assert.equal(ports.browser.groupTab.mock.callCount(), 0, 'never group an unshared child');
  }
});

test('opening a child tab rechecks the parent before opening and before committing the grant', async (t) => {
  const { control, ports, call, approval, approve } = await fixture(t);
  const input = { action: 'open', url: origin + '/child' };
  const invalidateParentRefs = () => control.frameChanged({ tabId, frameId: 0, documentId: 'doc-7' });
  ports.browser.openTab = () => assert.fail('The parent changed before opening.');
  const stale = assert.rejects(
    call('browser_tab', input),
    { message: 'The parent tab changed before the action.' },
    'reject an approval made against the previous parent refs',
  );
  const review = await approval();
  invalidateParentRefs();
  control.finishApproval(review.id, true);
  await stale;

  const child = { id: tabId + 1, url: input.url, status: 'complete' };
  const originalTab = ports.browser.tab;
  ports.browser.openTab = async () => ({ id: child.id });
  ports.browser.tab = async (id) => id === child.id ? child : originalTab(id);
  ports.browser.hasAccess = async (url) => {
    if (url.href === child.url) invalidateParentRefs();
    return true;
  };
  ports.browser.groupTab = t.mock.fn();
  const opened = call('browser_tab', input);
  await approve();
  assert.equal((await opened).shared, false, 'leave the child unshared when the parent changes during access');
  assert.equal(ports.browser.groupTab.mock.callCount(), 0, 'do not group a child whose grant was interrupted');
});

test('scroll uses the inspected target on the current document', async (t) => {
  const { ports, call, snapshot, approve, log } = await fixture(t);
  const originalRun = ports.browser.runInPage;
  const responses = {
    'scroll-inspect': { label: 'Fixture pane' },
    scroll: { dispatched: true },
  };
  ports.browser.runInPage = async (id, documentId, operation) => {
    if (!Object.hasOwn(responses, operation.kind)) return originalRun(id, documentId, operation);
    assert.equal(documentId, 'doc-7', 'run the operation in the original document');
    log.push(operation);
    return responses[operation.kind];
  };
  const ref = await snapshot();
  const args = { direction: 'down', pixels: 300 };
  await assert.rejects(
    call('browser_scroll', { ...args, ref: ref.replace(/:1$/, ':2') }),
    { message: 'Stale or unknown element reference. Take a fresh snapshot.' },
    'reject a stale scroll reference before probing',
  );
  for (const target of [undefined, ref]) {
    const scroll = call('browser_scroll', { ...args, ...(target && { ref: target }) });
    const prompt = await approve();
    assert.equal(prompt.description, 'Scroll Fixture pane down by 300 pixels', 'describe what was inspected');
    assert.deepEqual(await scroll, { tabId, dispatched: true }, 'dispatch the approved scroll');
    assert.deepEqual(log.splice(0), [
      { origin, ref: target, ...args, kind: 'scroll-inspect' },
      { origin, ref: target, ...args, kind: 'scroll', label: 'Fixture pane' },
    ], 'send the inspected scroll target and label to the page');
  }
});

test('browser history uses the tab port and keeps sharing across origins', async (t) => {
  const { ports, call, snapshot, approve, tab, control, log } = await fixture(t);
  const elsewhere = 'https://elsewhere.test/previous';
  const history = [
    ['back', 'goBack', elsewhere],
    ['forward', 'goForward', tab.url],
    ['reload', 'reload', tab.url],
  ];
  for (const [direction, method, landed] of history) {
    const from = tab.url;
    ports.browser[method] = t.mock.fn(async (id) => {
      assert.equal(id, tabId);
      tab.url = landed;
    });
    const ref = await snapshot();
    const pending = call('browser_history', { direction });
    const prompt = await approve();
    assert.equal(prompt.description, direction === 'reload' ? 'Reload ' + from : `Go ${direction} from ${from}`);
    assert.equal((await pending).dispatched, true);
    assert.equal(ports.browser[method].mock.callCount(), 1);
    assert.deepEqual((await control.call(owner, 'browser_list_tabs')).tabs, [{ tabId, url: landed }]);
    await assert.rejects(call('browser_element', { ref }), /Stale/);
  }
  assert.deepEqual(log, [], 'use no history probes in the page');
});

test('batches retain oversized observations and stop when a pending write has an uncertain receipt', async (t) => {
  const { state, control, snapshot, approve, log } = await fixture(t);
  const ref = await snapshot();
  state.findOversize = true;
  state.actError = new Error('Fixture transport disconnected');
  const checkpoints = [];
  const batch = control.call(owner, 'browser_batch', {
    args: { steps: [
      { name: 'browser_find', arguments: { tabId, query: 'a' } },
      { name: 'browser_click', arguments: { tabId, ref } },
      { name: 'browser_click', arguments: { tabId, ref } },
    ] },
    checkpoint: (progress, entry) => checkpoints.push([progress, entry]),
  });
  await approve();
  const result = await batch;
  assert.equal(result.complete, false);
  const [find] = result.entries;
  assert.equal(find.name, 'browser_find');
  assert.equal(find.omitted, true);
  assert.equal(find.tabId, tabId);
  assert.equal(find.result.omitted, true);
  assert.equal(find.result.tabId, tabId);
  assert.equal(find.result.untrustedPageContent, true);
  const recovered = await control.call(owner, 'browser_artifact', {
    args: { action: 'read', fileId: find.result.file.fileId },
  });
  const original = await control.call(owner, 'browser_find', { args: { tabId, query: 'a' } });
  assert.deepEqual(JSON.parse(recovered.text), original);
  assert.ok(Buffer.byteLength(JSON.stringify(find.result)) <= 1100);
  assert.equal(result.entries[1].result.dispatched, 'unknown');
  assert.equal(result.status, 'inspect_before_continuing');
  assert.equal(log.filter(({ kind }) => kind === 'act').length, 1);
  assert.deepEqual(checkpoints, [[1, { name: find.name, result: find.result }], [2, result.entries[1]]]);
});

for (const outcome of ['decline', 'cancel']) {
  test(`batch checkpoints only completed steps before a second-step ${outcome}`, async (t) => {
    const { tab, control, snapshot, approve, approval, log } = await fixture(t);
    const ref = await snapshot();
    const click = { name: 'browser_click', arguments: { tabId, ref } };
    const type = { name: 'browser_type', arguments: { tabId, ref, text: 'fixture' } };
    const signal = new AbortController();
    const checkpoints = [];
    const batch = control.call(owner, 'browser_batch', {
      args: { steps: [click, type, click] }, signal: signal.signal, checkpoint: (progress, entry) => checkpoints.push([progress, entry]),
    });
    await approve();
    assert.match((await approval()).description, /Replace text/);
    const entries = [{ name: click.name, result: { tabId, action: 'click', dispatched: true } }];
    assert.deepEqual(checkpoints, [[1, entries[0]]]);
    if (outcome === 'cancel') signal.abort();
    else await approve(false);
    assert.deepEqual(await batch, { complete: false, entries, failedTool: type.name,
      error: 'Action declined, cancelled, or timed out.' });
    assert.deepEqual(checkpoints, [[1, entries[0]]]);
    assert.deepEqual(control.stateFor(owner, tab).approvals, []);
    assert.equal(log.filter(({ kind }) => kind === 'act').length, 1);
  });
}

test('batches checkpoint a stopping receipt and leave later steps untouched', async () => {
  for (const [name, result] of [
    ['browser_check', { checked: false }],
    ['browser_navigate', { dispatched: true }],
    ['browser_history', { dispatched: true }],
    ['browser_click', { dispatched: 'queued' }],
    ['browser_wait', { conditionMet: false }],
    ['browser_click', { requiresDialog: true }],
  ]) {
    const step = { name, arguments: { checked: true } };
    const visited = [];
    const checkpoints = [];
    const run = async (name) => { visited.push(name); return result; };
    const entries = [{ name, result }];
    assert.deepEqual(await batch({ now: Date.now }, owner, { run, steps: [step, step], checkpoint: (progress, entry) => checkpoints.push([progress, entry]) }),
      { complete: false, entries, status: 'inspect_before_continuing' });
    assert.deepEqual(visited, [name]);
    assert.deepEqual(checkpoints, [[1, entries[0]]]);
  }
});
