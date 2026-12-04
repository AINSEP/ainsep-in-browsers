import assert from 'node:assert/strict';
import test from 'node:test';
import { batch } from '../../../../src/core/controller/composite.js';
import { childRef, controllerFixture, otherOrigin, ref, tabId } from './fixture.mjs';

test('batch returns ordered successful receipts without optional hooks and stops before an aborted tool', async () => {
  const name = 'browser_list_tabs';
  const step = { name, arguments: {} };
  const result = { tabs: [] };
  assert.deepEqual(
    await batch(async () => result, [step]),
    { complete: true, entries: [{ name, result }] },
    'complete a batch without optional hooks',
  );
  const abort = new AbortController();
  const visited = [];
  const reason = 'cancel remainder';
  const stopped = await batch(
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
  const { controller, browser, state, call, approve, child } = await controllerFixture(t);
  const [frame] = await controller.embeddedFrames(tabId);
  await controller.shareEmbedded({ ...frame, tabId, enabled: true });
  await call('browser_snapshot');
  const unknown = ref.replace(':1', ':2');
  await assert.rejects(
    call('browser_fill_form', { fields: [{ ref: unknown, kind: 'text', text: 'Fixture' }] }),
    /Stale or unknown form reference/,
    'reject an unknown field before requesting approval',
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
  const review = await approve();
  assert.equal(review.origin, otherOrigin, 'review the field under its embedded origin');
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
    'preflight before normal action review and dispatch',
  );
  assert.ok(
    operations.every(({ documentId }) => documentId === child.documentId),
    'bind probes to the embedded document',
  );
  assert.equal(state.reads.length, 2, 'only the two successful snapshot reads preceded selection');
});
