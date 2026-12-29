import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createArtifacts, artifactText } from '../../../../src/core/file-export.js';
import { batch } from '../../../../src/core/controller/composite.js';
import { childRef, controllerFixture, otherOrigin, owner, ref, tabId } from './fixture.mjs';

// Expires the short polls that wait for a page to load, and no other timer, until the call settles.
async function finishPageLoad(timers, running) {
  let settled = false;
  const settle = () => (settled = true);
  void running.then(settle, settle);
  for (let turn = 0; !settled && turn < 1_000; turn++) {
    await setImmediate();
    for (const [timer, expire] of [...timers]) {
      if (timer.delay !== 125) continue;
      timers.delete(timer);
      expire();
    }
  }
  assert.ok(settled, 'The navigation never finished loading.');
}

function runBatch(run, steps, options) {
  const context = { artifacts: createArtifacts(), now: Date.now };
  return batch(context, owner, { run, steps, ...options });
}

test('batch returns ordered successful receipts without optional hooks and stops before an aborted tool', async () => {
  const name = 'browser_list_tabs';
  const step = { name, arguments: {} };
  const result = { tabs: [] };
  assert.deepEqual(
    await runBatch(async () => result, [step]),
    { complete: true, entries: [{ name, result }] },
    'complete a batch without optional hooks',
  );
  const abort = new AbortController();
  const visited = [];
  const reason = 'cancel remainder';
  const stopped = await runBatch(
    async (tool) => {
      visited.push(tool);
      abort.abort(new Error(reason));
      return result;
    },
    [step, { name: 'browser_snapshot', arguments: { tabId } }],
    { signal: abort.signal },
  );
  assert.deepEqual(visited, [name], 'skip a step if cancellation happened after the previous receipt');
  assert.deepEqual(
    stopped,
    {
      complete: false,
      entries: [{ name, result }],
      failedTool: 'browser_snapshot',
      error: reason,
    },
    'preserve the receipt that preceded cancellation',
  );
});

test('form preflight rejects unknown refs and uses the granted document for embedded selection', async (t) => {
  const { browser, state, call, child } = await controllerFixture(t);
  await call('browser_snapshot');
  const unknown = ref.replace(':1', ':2');
  await assert.rejects(
    call('browser_fill_form', { fields: [{ ref: unknown, kind: 'text', text: 'Fixture' }] }),
    /Stale or unknown form reference/,
    'reject an unknown field before any page write',
  );
  const operations = [];
  browser.runInPage = async (_id, documentId, input) => {
    operations.push({ documentId, ...input });
    if (input.kind === 'inspect') return { role: 'combobox', label: 'Plan', signature: 'same' };
    if (input.kind === 'pointer-point') return { x: 1, y: 2 };
    return { dispatched: true, verified: true, observed: 'Selected' };
  };
  browser.frameGeometry = async (_id, _document, input) =>
    input.kind === 'parent-index' ? { index: 0 } : { x: 10, y: 20 };
  const fields = [{ ref: childRef, kind: 'select', label: 'Basic' }];
  const form = call('browser_fill_form', { fields }, new AbortController().signal);
  assert.deepEqual(
    await form,
    {
      tabId,
      complete: true,
      entries: [{ field: 1, dispatched: true, observed: 'Selected' }],
    },
    'finish only when the selection is verified',
  );
  assert.deepEqual(
    operations.map(({ kind }) => kind),
    ['inspect', 'inspect', 'pointer-point', 'act'],
    'preflight before the normal action inspection and dispatch',
  );
  assert.deepEqual(
    operations.map(({ documentId, origin, ref }) => [documentId, origin, ref]),
    [
      [child.documentId, otherOrigin, childRef],
      [child.documentId, otherOrigin, childRef],
      [child.documentId, otherOrigin, childRef],
      [child.documentId, otherOrigin, childRef],
    ],
    'bind each probe to the granted embedded reference and origin',
  );
  assert.equal(operations.at(-1).label, 'Basic', 'send the approved option to the page');
  assert.equal(state.reads.length, 2, 'only the two successful snapshot reads preceded selection');
  operations.length = 0;
  const labels = ['Basic', 'Plus'];
  const several = call('browser_fill_form', { fields: [{ ref: childRef, kind: 'select', labels }] });
  assert.equal((await several).complete, true);
  assert.deepEqual(
    operations.map((operation) => operation.labels),
    [labels, labels, labels, labels],
    'check and select the whole requested set',
  );
});

test('multi-field form fill continues through stale, guarded, and unconfirmed writes', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const snapshot = await call('browser_snapshot');
  const [
    {
      elements: [{ ref }],
    },
  ] = snapshot.frames;
  browser.fillField = async (_tabId, documentId, { label, value, origin }) => {
    assert.equal(documentId, 'root');
    assert.equal(origin, 'https://fixture.test');
    if (label === 'Password') throw Object.assign(new Error('Manual entry'), { name: 'PageOperationError' });
    if (label === 'Detached') throw new Error('Cannot reach page');
    return { dispatched: true, verified: value !== 'Rejected' };
  };
  const result = await call('browser_form_fill', {
    fields: [
      { ref, value: 'Success' },
      { ref: '00000000-0000-4000-8000-000000000077:1', value: 'Stale' },
      { label: 'Password', value: 'Protected' },
      { label: 'Detached', value: 'Uncertain' },
      { label: 'Field', value: 'Rejected' },
      { label: 'Last', value: 'Success' },
    ],
  });
  assert.equal(result.complete, false);
  assert.deepEqual(result.entries, [
    { field: 1, dispatched: true, verified: true },
    {
      field: 2,
      dispatched: false,
      error: 'Stale or unknown form reference.',
      errorDetails: { code: 'STALE_REF', retryable: true },
    },
    { field: 3, dispatched: false, error: 'Manual entry' },
    { field: 4, dispatched: 'unknown', error: 'Cannot reach page' },
    { field: 5, dispatched: true, verified: false },
    { field: 6, dispatched: true, verified: true },
  ]);
  assert.deepEqual(await call('browser_form_fill', { fields: [{ label: 'Last', value: 'Success' }] }), {
    tabId,
    complete: true,
    entries: [{ field: 1, dispatched: true, verified: true }],
  });
});

test('form fill writes an embedded ref in the granted document and checks the original page before each write', async (t) => {
  const { browser, call, child, share } = await controllerFixture(t);
  await call('browser_snapshot');
  browser.fillField = async (_tabId, documentId, operation) => {
    assert.equal(documentId, child.documentId);
    assert.equal(operation.origin, otherOrigin);
    assert.equal(operation.ref, childRef);
    await share();
    return { dispatched: true, verified: true };
  };
  const result = await call('browser_form_fill', {
    fields: [
      { ref: childRef, value: 'dispatch before change' },
      { label: 'Other', value: 'never dispatched' },
    ],
  });
  assert.equal(result.complete, false);
  assert.deepEqual(
    result.entries.map(({ dispatched }) => dispatched),
    ['unknown', false],
  );
});

test('a batch can report failure and continue to later steps, while cancellation ends the sequence', async () => {
  const step = { name: 'browser_click', arguments: {} };
  const controller = new AbortController();
  let visited = 0;
  const run = async () => {
    visited++;
    if (visited === 1) throw new Error('Failed');
    controller.abort();
    return { dispatched: true };
  };
  const result = await runBatch(run, [step, step, step], { continueOnError: true, signal: controller.signal });
  assert.equal(visited, 2);
  assert.equal(result.complete, false);
  assert.deepEqual(result.entries, [
    { name: step.name, error: 'Failed' },
    { name: step.name, result: { dispatched: true } },
  ]);
  visited = 0;
  const continued = await runBatch(run, [step, step], { continueOnError: true });
  assert.equal(continued.complete, false);
  assert.deepEqual(continued.entries, result.entries);
});

test('a fail-fast batch keeps its completed receipts and reports the failed tool at the top level', async () => {
  const read = { name: 'browser_list_tabs', arguments: {} };
  const click = { name: 'browser_click', arguments: {} };
  const result = { tabs: [] };
  const run = test.mock.fn(async (name) => {
    if (name === click.name) throw new Error('Failed');
    return result;
  });
  assert.deepEqual(await runBatch(run, [read, click, read]), {
    complete: false,
    entries: [{ name: read.name, result }],
    failedTool: click.name,
    error: 'Failed',
  });
  assert.equal(run.mock.callCount(), 2);
});

test('a dialog interrupts a typed field and stops the form fill before the next write', async (t) => {
  let opened = false;
  const dialog = Promise.withResolvers();
  const dialogs = {
    observed: () => opened,
    opening: () => ({
      result: dialog.promise,
      close: () => {
        opened = true;
      },
    }),
  };
  const { call, browser } = await controllerFixture(t, { dialogs });
  const frames = browser.frames;
  browser.frames = async (id) => {
    assert.equal(opened, false, 'do not probe the blocked page after a dialog opens');
    return frames(id);
  };
  browser.fillField = t.mock.fn(() => {
    dialog.resolve();
    return new Promise(() => {});
  });
  const result = await call('browser_form_fill', {
    fields: [
      { label: 'First', value: 'a' },
      { label: 'Last', value: 'b' },
    ],
  });
  assert.equal(browser.fillField.mock.callCount(), 1);
  assert.equal(result.requiresDialog, true, 'report the interruption to the batch layer');
  assert.deepEqual(
    result.entries.map((entry) => entry.dispatched),
    ['unknown'],
  );
  assert.match(result.entries[0].error, /dialog opened/);
});

test('an unanswered field write returns an uncertain receipt when a dialog may be blocking it', async (t) => {
  const { browser, call, timers } = await controllerFixture(t);
  browser.fillField = () => new Promise(() => {});
  const pending = call('browser_form_fill', { fields: [{ label: 'First', value: 'a' }] });
  await setImmediate();
  // The field bound is the only one-minute timer in this call.
  const timer = [...timers.keys()].find(({ delay }) => delay === 45_000);
  assert.ok(timer, 'the field write was not bounded');
  timers.get(timer)();
  assert.deepEqual(await pending, {
    tabId,
    complete: false,
    dispatched: 'unknown',
    entries: [
      {
        field: 1,
        dispatched: 'unknown',
        error: 'The field did not answer. A dialog may be open; inspect the field before continuing.',
        errorDetails: { code: 'TIMEOUT', retryable: false },
      },
    ],
  });
  assert.equal(timers.size, 0, 'the fired bound was cleared');
});

test('cancelling a form fill frees the field write and reports an interruption, not a dialog timeout', async (t) => {
  const { browser, call, timers } = await controllerFixture(t);
  browser.fillField = () => new Promise(() => {});
  const abort = new AbortController();
  const pending = call('browser_form_fill', { fields: [{ label: 'First', value: 'a' }] }, abort.signal);
  await setImmediate();
  abort.abort();
  assert.deepEqual(await pending, {
    tabId,
    complete: false,
    entries: [
      { field: 1, dispatched: 'unknown', error: 'Form entry was interrupted. Inspect the field before continuing.' },
    ],
  });
  assert.equal(timers.size, 0, 'the field bound was cleared after cancellation');
});

test('an unanswered scope check after the write is bounded and reports an uncertain entry', async (t) => {
  const { browser, call, timers } = await controllerFixture(t);
  const frames = browser.frames;
  let reads = 0;
  browser.frames = (id) => (++reads >= 4 ? new Promise(() => {}) : frames(id));
  browser.fillField = async () => ({ dispatched: true, verified: true });
  const pending = call('browser_form_fill', { fields: [{ label: 'First', value: 'a' }] });
  await setImmediate();
  const timer = [...timers.keys()].find(({ delay }) => delay === 45_000);
  assert.ok(timer, 'the post-write scope check was not bounded');
  timers.get(timer)();
  assert.deepEqual(await pending, {
    tabId,
    complete: false,
    dispatched: 'unknown',
    entries: [
      {
        field: 1,
        dispatched: 'unknown',
        error: 'The field did not answer. A dialog may be open; inspect the field before continuing.',
        errorDetails: { code: 'TIMEOUT', retryable: false },
      },
    ],
  });
  assert.equal(timers.size, 0, 'the fired bound was cleared');
});

test('a dialog opening during the post-write scope check interrupts the fill', async (t) => {
  let open;
  const opening = {
    result: new Promise((resolve) => {
      open = resolve;
    }),
    close() {},
  };
  const dialogs = { observed: () => undefined, opening: () => opening };
  const { browser, call } = await controllerFixture(t, { dialogs });
  const frames = browser.frames;
  let reads = 0;
  browser.frames = (id) => (++reads >= 4 ? new Promise(() => {}) : frames(id));
  browser.fillField = async () => ({ dispatched: true, verified: true });
  const pending = call('browser_form_fill', { fields: [{ label: 'First', value: 'a' }] });
  await setImmediate();
  open();
  const result = await pending;
  assert.equal(result.requiresDialog, true, 'report the dialog interruption after the write');
  assert.match(result.entries[0].error, /dialog opened/);
});

test('a dialog opening during the pre-write scope check stops the form and abandons that field', async (t) => {
  const dialog = Promise.withResolvers();
  const scopeCheck = Promise.withResolvers();
  const dialogs = { observed: () => undefined, opening: () => ({ result: dialog.promise, close() {} }) };
  const { browser, call } = await controllerFixture(t, { dialogs });
  const frames = browser.frames;
  let reads = 0;
  browser.frames = (id) => (++reads === 3 ? scopeCheck.promise : frames(id));
  browser.fillField = t.mock.fn(async () => ({ dispatched: true, verified: true }));
  const pending = call('browser_form_fill', { fields: [{ label: 'First', value: 'a' }] });
  await setImmediate();
  dialog.resolve();
  const result = await pending;
  assert.equal(result.requiresDialog, true);
  assert.equal(result.entries[0].dispatched, false);
  scopeCheck.resolve(await frames(tabId));
  await setImmediate();
  assert.equal(browser.fillField.mock.callCount(), 0);
});

test('a dialog already observed between fields stops the form before the next write', async (t) => {
  let fields = 0;
  const dialogs = {
    observed: () => fields === 2,
    opening() {
      fields += 1;
      return { result: new Promise(() => {}), close() {} };
    },
  };
  const { browser, call } = await controllerFixture(t, { dialogs });
  browser.fillField = t.mock.fn(async () => ({ dispatched: true, verified: true }));
  const result = await call('browser_form_fill', {
    fields: [
      { label: 'First', value: 'a' },
      { label: 'Second', value: 'b' },
      { label: 'Third', value: 'c' },
    ],
  });
  assert.equal(result.requiresDialog, true);
  assert.deepEqual(
    result.entries.map(({ dispatched }) => dispatched),
    [true, false],
  );
  assert.equal(browser.fillField.mock.callCount(), 1);
});

test('typed form failures preserve page recovery details', async (t) => {
  const { browser, call } = await controllerFixture(t);
  browser.fillField = async () => {
    throw Object.assign(new Error('Gone. Take a fresh snapshot.'), { name: 'PageOperationError' });
  };
  const { entries } = await call('browser_form_fill', { fields: [{ label: 'First', value: 'a' }] });
  assert.deepEqual(entries[0].errorDetails, { code: 'STALE_REF', retryable: true });
});

test('a batch keeps compact change reports and stores results that still do not fit', async () => {
  const click = { name: 'browser_click', arguments: { tabId: 7 } };
  const receipt = { tabId: 7, dispatched: true, changes: { shown: ['x'.repeat(200_000)] } };
  const { entries } = await runBatch(async () => receipt, [click]);
  assert.deepEqual(entries, [
    {
      name: 'browser_click',
      result: { ...receipt, changes: 'Too long for a batch. Take a snapshot to see the page.' },
    },
  ]);
  const large = { ...receipt, note: 'x'.repeat(200_000) };
  const context = { artifacts: createArtifacts(), now: () => 100 };
  const saved = await batch(context, owner, { run: async () => large, steps: [click] });
  const [entry] = saved.entries;
  assert.equal(entry.name, click.name);
  assert.equal(entry.result.omitted, true);
  assert.equal(entry.result.tabId, 7);
  assert.equal(entry.result.dispatched, true);
  assert.equal(entry.result.file.filename, 'browser_click-100.json');
  assert.deepEqual(JSON.parse(artifactText(context.artifacts.get(owner, entry.result.file.fileId))), large);
});

test('an oversized batch result with no tab keeps its omission marker and has a checkpoint-safe summary', async () => {
  const name = 'browser_list_tabs';
  const result = { tabs: [{ url: 'https://fixture.test/' + 'x'.repeat(200_000) }] };
  const checkpoint = test.mock.fn();
  const report = await runBatch(async () => result, [{ name, arguments: {} }], { checkpoint });
  const [entry] = report.entries;
  assert.equal(entry.omitted, true);
  assert.equal(Object.hasOwn(entry, 'tabId'), false);
  assert.deepEqual(checkpoint.mock.calls[0].arguments, [1, { name, result: entry.result }]);
});

test('large results share the room of one batch', async () => {
  const step = { name: 'browser_list_tabs', arguments: {} };
  const result = { note: 'x'.repeat(100_000) };
  const { entries } = await runBatch(async () => result, [step, step, step, step, step]);
  assert.deepEqual(
    entries.map(({ omitted = false }) => omitted),
    [false, false, false, true, true],
    'keep results inline until the shared room is used',
  );
  assert.ok(Buffer.byteLength(JSON.stringify(entries)) < 340 * 1024);
});

test('a batch waits for a navigation to load and goes on with the next step', async (t) => {
  const { browser, controller, state, tab, timers } = await controllerFixture(t);
  tab.status = 'complete';
  const visited = [];
  browser.navigate = async () => {
    state.frames = [{ ...state.frames[0], documentId: 'next' }];
  };
  const steps = [
    { name: 'browser_navigate', arguments: { tabId, url: 'https://fixture.test/next' } },
    { name: 'browser_list_tabs', arguments: {} },
  ];
  const running = controller.call(owner, 'browser_batch', {
    args: { steps },
    checkpoint: (progress, entry) => visited.push(entry.name),
  });
  await finishPageLoad(timers, running);
  const report = await running;
  assert.equal(report.complete, true);
  assert.deepEqual(visited, ['browser_navigate', 'browser_list_tabs']);
});

test('a form inside a batch keeps its field receipts and stops later calls if incomplete', async (t) => {
  const { browser, controller } = await controllerFixture(t);
  const written = [];
  browser.fillField = async (_tabId, _document, { value }) => {
    written.push(value);
    return { dispatched: true, verified: value !== 'Rejected' };
  };
  const name = 'browser_form_fill';
  const followUp = { name, arguments: { tabId, fields: [{ label: 'Next', value: 'Later' }] } };
  const steps = (value) => [
    {
      name,
      arguments: {
        tabId,
        fields: [
          { label: 'First', value },
          { label: 'Second', value: 'Second' },
        ],
      },
    },
    followUp,
  ];
  const run = (value) => controller.call(owner, 'browser_batch', { args: { steps: steps(value) } });
  assert.equal((await run('Accepted')).complete, true);
  assert.deepEqual(written.splice(0), ['Accepted', 'Second', 'Later']);
  assert.deepEqual(await run('Rejected'), {
    complete: false,
    status: 'inspect_before_continuing',
    entries: [
      {
        name,
        result: {
          tabId,
          complete: false,
          entries: [
            { field: 1, dispatched: true, verified: false },
            { field: 2, dispatched: true, verified: true },
          ],
        },
      },
    ],
  });
  assert.deepEqual(written, ['Rejected', 'Second']);
});

test('a batch retains each masked screenshot and forwards only the last preview', async () => {
  const context = { artifacts: createArtifacts(), now: () => 100 };
  const name = 'browser_screenshot';
  const steps = [
    { name, arguments: { tabId } },
    { name, arguments: { tabId } },
  ];
  const beforeFile = context.artifacts.add(owner, {
    name: 'shown.png',
    mimeType: 'image/png',
    source: 'generated',
    chunks: [new Uint8Array([7])],
  });
  const first = { mimeType: 'image/png', data: 'Bw==' };
  const second = { mimeType: 'image/webp', data: 'CQ==' };
  const responses = [
    { tabId, width: 2, height: 4, screenshotId: 'first', image: first, file: { fileId: beforeFile.id } },
    { tabId, width: 3, height: 4, screenshotId: 'second', regionsMasked: 1, image: second },
  ];
  const checkpoint = test.mock.fn();
  const result = await batch(context, owner, { steps, run: async () => responses.shift(), checkpoint });
  assert.deepEqual(result.image, second);
  assert.equal(result.entries[0].result.artifactId, beforeFile.id);
  assert.equal(result.entries[1].result.screenshotId, 'second');
  assert.equal(result.entries[1].result.regionsMasked, 1);
  assert.equal(context.artifacts.get(owner, result.entries[1].result.artifactId).mimeType, 'image/webp');
  assert.equal(context.artifacts.list(owner).length, 2);
  assert.equal(checkpoint.mock.calls.length, 2);
  assert.equal(checkpoint.mock.calls[1].arguments[1].result.image, undefined);
});

test('a batch leaves a very large last image available through its artifact', async () => {
  const name = 'browser_screenshot';
  const image = { mimeType: 'image/png', data: 'A'.repeat(1_100_000) };
  const result = await runBatch(
    async () => ({ tabId, image, width: 10, height: 10 }),
    [{ name, arguments: { tabId } }],
  );
  assert.equal(result.image, undefined);
  assert.ok(result.entries[0].result.artifactId);
});

test('batch dispatch retains screenshot steps at their requested scale and honors explicit file output', async (t) => {
  const modes = [];
  const screenshot = async ({ settings }) => {
    modes.push(settings);
    const retained = { bytes: Uint8Array.of(5), width: 2, height: 2 };
    return { regionsMasked: 0, mimeType: 'image/png', data: 'BQ==', width: 2, height: 2, retained };
  };
  const saveGenerated = t.mock.fn(async () => ({ complete: true, fileId: 'saved' }));
  const { controller } = await controllerFixture(t, { capture: { screenshot }, files: { saveGenerated } });
  const step = (output) => ({
    name: 'browser_screenshot',
    arguments: { tabId, format: 'png', scale: 'css', ...(output && { output }) },
  });
  const args = { steps: [step(), step('file')] };
  const receipt = await controller.call(owner, 'browser_batch', { args });
  assert.equal(receipt.complete, true);
  assert.equal(receipt.entries[1].result.artifactId, 'saved');
  assert.equal(saveGenerated.mock.callCount(), 1);
  assert.ok(modes.every(({ retain, scale }) => retain === true && scale === 'css'));
});

test('a stopped batch cancels its own press and leaves a prior standalone hold alone', async (t) => {
  const close = t.mock.fn(async () => {});
  const beginPointer = async () => ({ receipt: { dispatched: true }, close });
  const pointer = t.mock.fn();
  const { controller, call } = await controllerFixture(t, { nativeInput: { beginPointer, pointer } });
  const step = (action) => ({
    name: 'browser_mouse',
    arguments: { tabId, action, ...(action !== 'release' && { point: { x: 1, y: 2 } }) },
  });
  const batch = (steps) => controller.call(owner, 'browser_batch', { args: { steps } });
  const stopped = await batch([step('press'), step('click'), step('release')]);
  assert.equal(stopped.complete, false);
  assert.match(stopped.error, /browser_mouse action release/u);
  assert.equal(close.mock.callCount(), 1);
  const standalone = await call('browser_mouse', { action: 'press', point: { x: 1, y: 2 } });
  assert.equal(standalone.held, true);
  assert.equal((await batch([step('click'), step('release')])).complete, false);
  assert.equal(close.mock.callCount(), 1);
});
