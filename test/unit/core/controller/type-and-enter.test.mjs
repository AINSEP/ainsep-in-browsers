import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, ref, tabId } from './fixture.mjs';

function enterOperation(kind, { error, canUseNative = true, pageEnter, clearError }) {
  if (kind === 'typed-enter-check') {
    if (error) throw error;
    return { native: canUseNative, role: 'textbox' };
  }
  if (kind === 'typed-enter-clear') {
    if (clearError) throw clearError;
    return { cleared: true };
  }
  if (kind === 'typed-enter-page') {
    return pageEnter?.() ?? { dispatched: true, trusted: false, canceled: true };
  }
  assert.fail(`Unexpected page operation ${kind}.`);
}

async function typing(t, options = {}) {
  const probes = [];
  const { verified = true } = options;
  const runInPage = async (_tabId, documentId, operation) => {
    probes.push(operation);
    if (operation.kind === 'snapshot') {
      return {
        elements: documentId === 'root' ? [{ ref, label: 'Search term', role: 'textbox' }] : [],
        text: '',
        omitted: false,
      };
    }
    if (operation.kind === 'inspect') return { role: 'textbox', label: 'Search term', signature: 'original' };
    if (operation.kind === 'act') {
      options.afterType?.();
      return { dispatched: true, verified };
    }
    return enterOperation(operation.kind, options);
  };
  const keyboard = t.mock.fn(async ({ key, verify }) => {
    assert.equal(key, 'Enter');
    await verify();
    return { dispatched: true };
  });
  const enterTarget = t.mock.fn(async (target) => {
    assert.equal(target.documentId, 'root');
    assert.equal(target.ref, ref);
    return options.enterResult ?? { dispatched: 'unknown', trusted: false };
  });
  const fixture = await controllerFixture(t, {
    browser: { runInPage },
    dialogs: options.dialogs,
    nativeInput: { keyboard, ...(options.synthetic && { enterTarget }) },
  });
  await fixture.call('browser_snapshot');
  return { ...fixture, keyboard, enterTarget, probes };
}

test('a verified type uses one native Enter and retains the typing result', async (t) => {
  const { call, keyboard, probes, finishReceipt } = await typing(t);
  const pending = call('browser_type', { ref, text: 'orchids', append: true, enter: true });
  await finishReceipt();
  assert.deepEqual(await pending, {
    tabId,
    action: 'type',
    dispatched: true,
    verified: true,
    typed: true,
    enter: { dispatched: true, trusted: true },
  });
  assert.equal(keyboard.mock.callCount(), 1);
  const writes = probes.filter(({ kind }) => kind === 'act');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].append, true);
});

test('fallback is checked in the original document and reports synthetic cancellation', async (t) => {
  const { call, keyboard, probes, finishReceipt } = await typing(t, { canUseNative: false });
  const pending = call('browser_type', { ref, text: '<b>Note</b>', format: 'html', enter: true });
  await finishReceipt();
  const result = await pending;
  assert.deepEqual(result.enter, { dispatched: true, trusted: false, canceled: true });
  assert.equal(keyboard.mock.callCount(), 0);
  assert.equal(probes.find(({ kind }) => kind === 'act').format, 'html');
  assert.equal(probes.find(({ kind }) => kind === 'typed-enter-page').ref, ref);
});

test('a key blocked after verified typing reports which part succeeded', async (t) => {
  for (const message of ['The typed field was replaced.', 'The field lost focus.', 'Submit this form manually.']) {
    const { call, keyboard } = await typing(t, { error: new Error(message) });
    const result = await call('browser_type', { ref, text: 'note', enter: true });
    assert.equal(result.typed, true);
    assert.deepEqual(result.enter, { dispatched: false, error: message });
    assert.equal(result.status, 'inspect_before_continuing');
    assert.equal(keyboard.mock.callCount(), 0);
  }
});

test('a cancelled call after typing and an unverified type do not press Enter', async (t) => {
  const cancel = new AbortController();
  const aborted = await typing(t, { afterType: () => cancel.abort(new Error('Cancelled.')) });
  const result = await aborted.call('browser_type', { ref, text: 'note', enter: true }, cancel.signal);
  assert.deepEqual([result.typed, result.enter.dispatched], [true, false]);
  const { call, keyboard } = await typing(t, { verified: false });
  const unverified = await call('browser_type', { ref, text: 'note', enter: true });
  assert.equal(unverified.verified, false);
  assert.equal(unverified.enter.dispatched, false);
  assert.equal(unverified.status, 'inspect_before_continuing');
  assert.equal(keyboard.mock.callCount(), 0);
});

test('navigation can end the proof’s document before cleanup answers', async (t) => {
  const { call, probes, finishReceipt } = await typing(t, { clearError: new Error('Original document gone.') });
  const pending = call('browser_type', { ref, text: 'note', enter: true });
  await finishReceipt();
  assert.deepEqual((await pending).enter, { dispatched: true, trusted: true });
  assert.equal(probes.at(-1).kind, 'typed-enter-clear');
});

test('Firefox selects its exact-document synthetic key adapter even when native keys are unavailable', async (t) => {
  const { call, keyboard, enterTarget, finishReceipt } = await typing(t, { synthetic: true, canUseNative: false });
  const pending = call('browser_type', { ref, text: 'note', enter: true });
  await finishReceipt();
  const result = await pending;
  assert.equal(result.enter.dispatched, 'unknown');
  assert.equal(result.typed, true);
  assert.equal(keyboard.mock.callCount(), 0);
  assert.equal(enterTarget.mock.callCount(), 1);
});

test('Enter retains activation results separately from the successful type', async (t) => {
  const result = {
    dispatched: true,
    navigated: true,
    url: 'https://fixture.test/next',
    childTabId: 8,
    openerTabId: 7,
    download: { downloadId: 5 },
  };
  const { call, finishReceipt } = await typing(t, { synthetic: true, enterResult: result });
  const pending = call('browser_type', { ref, text: 'typed once', enter: true });
  await finishReceipt();
  const reply = await pending;
  assert.deepEqual(reply.enter, { dispatched: true });
  assert.equal(reply.openerTabId, 7);
  assert.deepEqual([reply.navigated, reply.url, reply.childTabId, reply.download.downloadId], [true, result.url, 8, 5]);
});

test('fallback Enter distinguishes transport loss, checked refusal and a dialog', async (t) => {
  for (const [name, expected] of [
    ['PageOperationError', false],
    ['Error', 'unknown'],
  ]) {
    const failure = new Error('The document did not answer.');
    failure.name = name;
    const fixture = await typing(t, {
      canUseNative: false,
      pageEnter: () => {
        throw failure;
      },
    });
    const pending = fixture.call('browser_type', { ref, text: 'one', enter: true });
    await fixture.finishReceipt();
    const result = await pending;
    assert.equal(result.typed, true);
    assert.equal(result.enter.dispatched, expected);
  }
  const close = t.mock.fn();
  const dialogs = { observed: () => undefined, opening: () => ({ result: Promise.resolve({}), close }) };
  const { call } = await typing(t, { canUseNative: false, dialogs, pageEnter: () => new Promise(() => {}) });
  const result = await call('browser_type', { ref, text: 'one', enter: true });
  assert.equal(result.enter.requiresDialog, true);
  assert.equal(result.enter.dispatched, 'queued');
  assert.equal(close.mock.callCount(), 2);
});

test('a batch stops at an unverified type-and-Enter before any later step runs', async (t) => {
  const { controller, probes } = await typing(t, { verified: false });
  const steps = [
    { name: 'browser_type', arguments: { tabId, ref, text: 'first', enter: true } },
    { name: 'browser_type', arguments: { tabId, ref, text: 'must not run' } },
  ];
  const result = await controller.call('owner', 'browser_batch', { args: { steps } });
  assert.equal(result.complete, false);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].result.enter.dispatched, false);
  assert.equal(probes.filter(({ kind }) => kind === 'act').length, 1);
});
