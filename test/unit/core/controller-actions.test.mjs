import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { batch } from '../../../src/core/controller/composite.js';
import { createController } from '../../../src/core/controller/index.js';

const owner = 'fixture-panel';
const tabId = 7;
const origin = 'https://fixture.test';
const approvedFile = { name: 'selected.txt', data: 'Zml4dHVyZQ==', mimeType: 'text/plain' };

async function fixture(t) {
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
        if (operation.kind === 'read-find') return { matches: state.findOversize
          ? Array.from({ length: 10 }, () => ({ value: 'a'.repeat(120) }))
          : [{ value: 'a', ref: state.currentRef }, { value: 'b', ref: 'invalid' }], omitted: false };
        if (operation.kind === 'read-ref') return { role: 'button', enabled: true };
        if (operation.kind === 'wait-probe') return { matched: false, omitted: state.scanLimited };
        assert.fail(`Unexpected ${operation.kind} page operation`);
      },
      async navigate(id, url) { log.push(['navigate', id, url]); active.get(id).url = url; },
      async focusTab(id) { log.push(['focus', id]); },
      async closeTab(id) { log.push(['close', id]); active.delete(id); },
    },
    async diagnostics({ documentId, detail }) { log.push(['diagnostics', documentId, detail]); return { requests: 3 }; },
    files: { async download({ documentId, url }) { log.push(['download', documentId, url]); return { saved: true }; }, async exportPdf({ documentId }) { log.push(['pdf', documentId]); return { saved: true }; } },
  };
  const control = createController(ports, { now: () => { state.clock += 50; return state.clock; }, onOperation: (record) => recorded.push(record) });
  control.connect(owner, 'Fixture sidebar');
  t.after(() => control.stop());
  await control.share({ tabId, owner, panel: owner, origin });
  const call = (name, args = {}, signal) => control.call(owner, name, { tabId, ...args }, signal);
  const snapshot = async () => {
    state.currentRef = (await call('browser_snapshot')).frames[0].elements[0].ref;
    return state.currentRef;
  };
  async function approval() {
    for (let attempt = 0; attempt < 50; attempt++) {
      const prompt = control.stateFor(owner, tab).approvals[0];
      if (prompt) return prompt;
      await setImmediate();
    }
    assert.fail('The action did not request approval.');
  }
  async function approve(allow = true) {
    const review = await approval();
    control.finishApproval(review.id, allow);
    return review;
  }
  return { state, tab, control, call, snapshot, approval, approve, log, recorded };
}

test('the controller verifies current read refs and distinguishes a limited absence scan', async (t) => {
  const { state, call, snapshot, control } = await fixture(t);
  const ref = await snapshot();
  assert.deepEqual((await call('browser_find', { query: 'Fixture' })).matches, [{ value: 'a', ref }, { value: 'b' }]);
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
  await assert.rejects(control.attachFiles(tabId, origin, Array(5).fill(approvedFile)), /up to four/);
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

test('exports, tab changes, and navigations preserve approval and shared-origin rules', async (t) => {
  const { control, call, snapshot, approve, log, recorded } = await fixture(t);
  await assert.rejects(call('browser_download', { url: 'https://other.test/archive' }), /shared origin/);
  await assert.rejects(call('browser_download', { url: origin + '/archive#fragment' }), /omit fragments/);
  await assert.rejects(call('browser_navigate', { url: 'https://other.test/' }), /limited to the shared site/);
  await assert.rejects(call('browser_tab', { action: 'open', url: 'https://other.test/' }), /shared origin/);
  assert.deepEqual(log, []);
  assert.deepEqual(await call('browser_diagnostics'), { tabId, requests: 3 });
  const partial = assert.rejects(call('browser_diagnostics', { detail: true }), /declined/);
  await approve(false);
  await partial;
  const detailed = call('browser_diagnostics', { detail: true });
  await approve();
  assert.equal((await detailed).requests, 3);

  const download = call('browser_download', { url: origin + '/archive?token=test-fixture-only' });
  const prompt = await approve();
  assert.match(prompt.description, /includes query parameters/);
  assert.ok(!prompt.description.includes('test-fixture-only'));
  assert.equal((await download).saved, true);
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

test('batches omit oversized observations and stop when a pending write has an uncertain receipt', async (t) => {
  const { state, control, snapshot, approve, log } = await fixture(t);
  const ref = await snapshot();
  state.findOversize = true;
  state.actError = new Error('Fixture transport disconnected');
  const checkpoints = [];
  const batch = control.call(owner, 'browser_batch', { steps: [
    { name: 'browser_find', arguments: { tabId, query: 'a' } },
    { name: 'browser_click', arguments: { tabId, ref } },
    { name: 'browser_click', arguments: { tabId, ref } },
  ] }, undefined, (entries) => checkpoints.push(entries));
  await approve();
  const result = await batch;
  assert.equal(result.complete, false);
  assert.deepEqual(result.entries[0], { name: 'browser_find', omitted: true, tabId });
  assert.equal(result.entries[1].result.dispatched, 'unknown');
  assert.equal(result.status, 'inspect_before_continuing');
  assert.equal(log.filter(({ kind }) => kind === 'act').length, 1);
  assert.deepEqual(checkpoints, [result.entries.slice(0, 1), result.entries]);
});

for (const outcome of ['decline', 'cancel']) {
  test(`batch checkpoints only completed steps before a second-step ${outcome}`, async (t) => {
    const { tab, control, snapshot, approve, approval, log } = await fixture(t);
    const ref = await snapshot();
    const click = { name: 'browser_click', arguments: { tabId, ref } };
    const type = { name: 'browser_type', arguments: { tabId, ref, text: 'fixture' } };
    const signal = new AbortController();
    const checkpoints = [];
    const batch = control.call(owner, 'browser_batch', { steps: [click, type, click] },
      signal.signal, (entries) => checkpoints.push(entries));
    await approve();
    assert.match((await approval()).description, /Replace text/);
    const entries = [{ name: click.name, result: { tabId, action: 'click', dispatched: true } }];
    assert.deepEqual(checkpoints, [entries]);
    if (outcome === 'cancel') signal.abort();
    else await approve(false);
    assert.deepEqual(await batch, { complete: false, entries, failedTool: type.name,
      error: 'Action declined, cancelled, or timed out.' });
    assert.deepEqual(checkpoints, [entries]);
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
    assert.deepEqual(await batch(run, [step, step], undefined, (items) => checkpoints.push(items)),
      { complete: false, entries, status: 'inspect_before_continuing' });
    assert.deepEqual(visited, [name]);
    assert.deepEqual(checkpoints, [entries]);
  }
});
