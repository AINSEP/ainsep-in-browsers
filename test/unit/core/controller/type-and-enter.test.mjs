import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, ref, tabId } from './fixture.mjs';

async function typing(t, options = {}) {
  const probes = [];
  const { error, verified = true, canUseNative = true } = options;
  const kind = ({ kind }) => kind;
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
    if (operation.kind === 'typed-enter-check') {
      if (error) throw error;
      return { native: canUseNative, role: 'textbox' };
    }
    if (operation.kind === 'typed-enter-page') return { dispatched: true, trusted: false, canceled: true };
    assert.fail(`Unexpected page operation ${kind(operation)}.`);
  };
  const keyboard = t.mock.fn(async ({ key, verify }) => {
    assert.equal(key, 'Enter');
    await verify();
    return { dispatched: true };
  });
  const enterTarget = t.mock.fn(async (target) => {
    assert.equal(target.documentId, 'root');
    assert.equal(target.ref, ref);
    return { dispatched: 'unknown', trusted: false };
  });
  const fixture = await controllerFixture(
    t,
    {
      browser: { runInPage },
      nativeInput: { keyboard, ...(options.synthetic && { enterTarget }) },
    },
    { reviewActions: false },
  );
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
  assert.equal(unverified.enter, undefined);
  assert.equal(keyboard.mock.callCount(), 0);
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
