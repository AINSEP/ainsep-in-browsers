import assert from 'node:assert/strict';
import test from 'node:test';
import { changeHighlight } from '../../../../src/core/controller/highlight.js';
import { withPageOverlaysHidden } from '../../../../src/core/controller/agent-glow.js';
import { createTabFeatures } from '../../../../src/core/controller/tab-features.js';
import { controllerFixture, childRef, ref, tabId } from './fixture.mjs';

test('one highlight follows its validated frame and yields to capture, replacement and a fresh snapshot', async (t) => {
  const screenshot = async () => ({ mimeType: 'image/jpeg', data: 'bm90LWFuLWltYWdl', width: 20, height: 20 });
  const { browser, call } = await controllerFixture(t, { capture: { screenshot } }, { reviewActions: false });
  const original = browser.runInPage;
  const probes = [];
  let includeRef = true;
  browser.runInPage = async (id, documentId, operation) => {
    const { kind, hidden } = operation;
    if (kind === 'snapshot' && !includeRef) return { elements: [], text: '' };
    if (kind === 'read-ref') return { role: 'button' };
    if (kind.startsWith('highlight-')) {
      probes.push({ id, documentId, kind, hidden });
      if (kind === 'highlight-visibility' && hidden) throw new Error('The overlay document stopped answering.');
      return { highlighted: kind !== 'highlight-clear' };
    }
    if (kind === 'agent-glow') return {};
    return original(id, documentId, operation);
  };
  await call('browser_snapshot');
  assert.equal((await call('browser_element', { ref: childRef, highlight: 'show' })).highlighted, true);
  assert.deepEqual(probes[0], { id: tabId, documentId: 'child', kind: 'highlight-show', hidden: false });
  await call('browser_screenshot');
  assert.deepEqual(
    probes.slice(1).map(({ kind, hidden }) => [kind, hidden]),
    [
      ['highlight-visibility', true],
      ['highlight-visibility', false],
    ],
  );
  assert.equal((await call('browser_element', { ref, highlight: 'hide' })).highlighted, false);
  assert.equal(probes.length, 3, 'hiding another ref leaves the active outline in place');
  await call('browser_element', { ref, highlight: 'show' });
  assert.deepEqual(
    probes.slice(3).map(({ kind, documentId }) => [kind, documentId]),
    [
      ['highlight-clear', 'child'],
      ['highlight-show', 'root'],
    ],
  );
  includeRef = false;
  await call('browser_snapshot');
  assert.equal(probes.at(-1).kind, 'highlight-clear');
});

test('a failed highlight unwinds the overlay and a manual result makes hide idempotent', async (t) => {
  const { browser, call } = await controllerFixture(t, {}, { reviewActions: false });
  const original = browser.runInPage;
  let cleanup = 0;
  browser.runInPage = async (id, documentId, operation) => {
    if (operation.kind === 'read-ref') return { manual: true };
    if (operation.kind === 'highlight-show') {
      if (operation.color) throw new Error('Invalid fixture color');
      return { highlighted: false };
    }
    if (operation.kind === 'highlight-clear') {
      cleanup++;
      return {};
    }
    return original(id, documentId, operation);
  };
  await call('browser_snapshot');
  await assert.rejects(call('browser_element', { ref, highlight: 'show', color: 'bad' }), /fixture color/u);
  assert.equal(cleanup, 1);
  assert.equal((await call('browser_element', { ref, highlight: 'show' })).highlighted, false);
  assert.equal((await call('browser_element', { ref, highlight: 'hide' })).highlighted, false);
});

test('a complete computed declaration is saved with its CSS property names intact', async (t) => {
  const { browser, call, controller } = await controllerFixture(t);
  const original = browser.runInPage;
  const styles = { '--fixture-theme': 'é'.repeat(80_000), display: 'grid' };
  browser.runInPage = async (id, documentId, operation) => {
    if (operation.kind !== 'read-ref') return original(id, documentId, operation);
    assert.equal(operation.pseudo, '::before');
    assert.equal(operation.styles, true);
    return { styles, element: { tag: 'button' } };
  };
  await call('browser_snapshot');
  const receipt = await call('browser_element', { ref, styles: true, pseudo: '::before' });
  assert.deepEqual(receipt.element, { tag: 'button' });
  assert.equal(receipt.omitted, true);
  assert.ok(receipt.file.bytes > 160_000);
  const reply = await controller.call('owner', 'browser_artifact', {
    args: { action: 'read', fileId: receipt.file.fileId },
  });
  assert.ok(reply.nextOffset > 0);
  assert.match(reply.text, /--fixture-theme/u);
});

test('an active highlight can be hidden and removed even when its original document rejects cleanup', async (t) => {
  const { browser, call } = await controllerFixture(t, {}, { reviewActions: false });
  const original = browser.runInPage;
  const clear = t.mock.fn(async () => {});
  browser.runInPage = async (id, documentId, operation) => {
    if (operation.kind === 'read-ref') return { role: 'button' };
    if (operation.kind === 'highlight-show') {
      if (operation.color) throw new Error('Cannot mount');
      return { highlighted: true };
    }
    if (operation.kind === 'highlight-clear') return clear();
    return original(id, documentId, operation);
  };
  await call('browser_snapshot');
  await call('browser_element', { ref, highlight: 'show' });
  assert.equal((await call('browser_element', { ref, highlight: 'hide' })).highlighted, false);
  clear.mock.mockImplementationOnce(async () => {
    throw new Error('Old document gone');
  });
  await assert.rejects(call('browser_element', { ref, highlight: 'show', color: 'pink' }), /Cannot mount/u);
  assert.equal(clear.mock.callCount(), 2);
});

test('capture can overlap a highlight that fails during mounting', async (t) => {
  const mounted = Promise.withResolvers();
  const showing = Promise.withResolvers();
  const browser = {
    async runInPage(_tabId, _documentId, operation) {
      if (operation.kind === 'highlight-show') {
        showing.resolve();
        return mounted.promise;
      }
      if (operation.kind === 'highlight-clear') return {};
      assert.fail('A failed highlight should not enter the capture overlay sequence.');
    },
  };
  const state = { hiddenGlow: 0 };
  const tabs = new Map([[tabId, state]]);
  const context = { browser, tabs, newId: () => 'fixture-highlight' };
  const signal = new AbortController().signal;
  const main = { tabId, features: createTabFeatures(signal), pageSignal: signal };
  const target = { main, scope: { check: async () => {} }, entry: { documentId: 'exact', origin: 'fixture' } };
  const failure = assert.rejects(
    changeHighlight(context, target, { input: { ref, highlight: 'show' } }),
    /Mount refused/u,
  );
  await showing.promise;
  const capture = t.mock.fn(async () => 'masked');
  const pending = withPageOverlaysHidden(context, tabId, capture);
  mounted.reject(new Error('Mount refused'));
  await failure;
  assert.equal(await pending, 'masked');
  assert.equal(capture.mock.callCount(), 1);
});
