import assert from 'node:assert/strict';
import test from 'node:test';
import { childRef, controllerFixture, otherOrigin, owner, tabId } from './fixture.mjs';

const field = { name: 'rows', kind: 'records', item: 'li', columns: [{ name: 'title' }] };
const still = { records: [], more: false, moved: false, hidden: false };

// Plays back the page's answers to each step. The last answer repeats.
async function collecting(t, { steps, stop = () => ({ omissions: [] }), clock = { time: 0 } }) {
  const operations = [];
  const browser = {
    async runInPage(_id, documentId, operation) {
      const { kind } = operation;
      if (kind === 'snapshot') {
        const element = { ref: childRef, role: 'button', label: 'Open' };
        return { title: documentId, elements: documentId === 'child' ? [element] : [] };
      }
      operations.push([kind, documentId, operation]);
      if (kind === 'collect-start') return { ready: true };
      if (kind === 'collect-stop') return stop();
      assert.equal(kind, 'collect-step');
      const step = steps.length > 1 ? steps.shift() : steps[0];
      return typeof step === 'function' ? step() : step;
    },
  };
  const { call, controller } = await controllerFixture(t, { browser }, { now: () => clock.time });
  const readFile = (args) => controller.call(owner, 'browser_artifact', { args: { action: 'read', ...args } });
  const collect = (args, signal) => call('browser_extract', { fields: [field], scroll: true, ...args }, signal);
  return { call, collect, readFile, operations };
}

const kinds = (operations) => operations.map(([kind]) => kind.slice('collect-'.length));

test('a scrolled list is read until three rounds bring nothing new', async (t) => {
  const steps = [
    { ...still, records: [{ title: 'One' }], more: true },
    { ...still, records: [{ title: 'Two' }], moved: true },
    still,
    { ...still, moved: true },
    still,
  ];
  const omissions = [{ reason: 'hidden', count: 1 }];
  const { collect, readFile, operations } = await collecting(t, { steps, stop: () => ({ omissions }) });
  const { fileId, ...result } = await collect();
  const rows = [{ title: 'One' }, { title: 'Two' }];
  assert.deepEqual(result, {
    tabId,
    fields: { rows },
    omitted: [],
    omissions: { rows: omissions },
    scroll: { collected: 2, stopped: 'end' },
    untrustedPageContent: true,
  });
  assert.deepEqual(kinds(operations), ['start', ...Array(7).fill('step'), 'stop']);
  assert.deepEqual(operations[1][2], { kind: 'collect-step', field, origin: 'https://fixture.test', ref: undefined });
  const saved = await readFile({ fileId, format: 'csv' });
  assert.match(saved.text, /One[^]*Two/);
});

test('a scrolled list in an embedded frame runs in that frame, and a background tab cannot confirm the end', async (t) => {
  const { call, collect, operations } = await collecting(t, { steps: [{ ...still, hidden: true }] });
  await call('browser_snapshot');
  const { scroll } = await collect({ ref: childRef });
  assert.deepEqual(scroll, { collected: 0, stopped: 'background' });
  assert.deepEqual(
    operations.map(([kind, documentId, { origin }]) => [kind, documentId, origin]),
    ['collect-start', 'collect-step', 'collect-step', 'collect-step', 'collect-stop'].map((kind) => [
      kind,
      'child',
      otherOrigin,
    ]),
  );
});

test('a long list stops at its time, and the reply holds a part of what the file keeps', async (t) => {
  const clock = { time: 0 };
  const records = Array.from({ length: 40 }, (_, index) => ({ title: String(index).padEnd(2000, 'x') }));
  const step = () => {
    clock.time += 1000;
    return { ...still, records: clock.time === 1000 ? records : [], moved: true };
  };
  const missing = { column: 'title', reason: 'missing' };
  const omissions = [
    { reason: 'hidden', count: 1 },
    { ...missing, records: [0, 39] },
    { column: 'title', reason: 'type', text: 'x', records: [39] },
  ];
  const { readFile, collect, operations } = await collecting(t, { steps: [step], stop: () => ({ omissions }), clock });
  const result = await collect({ timeoutMs: 3000 });
  assert.equal(kinds(operations).filter((kind) => kind === 'step').length, 3);
  assert.deepEqual(result.scroll, { collected: 40, stopped: 'time' });
  const shown = result.fields.rows.length;
  assert.ok(shown > 20 && shown < 40, `The reply holds ${shown} records.`);
  assert.deepEqual(result.omitted, ['rows']);
  assert.deepEqual(result.omissions.rows, [
    { reason: 'hidden', count: 1 },
    { ...missing, records: [0] },
    { reason: 'limit', count: 40 - shown },
  ]);
  const { text } = await readFile({ fileId: result.fileId, offset: 78_000 });
  assert.match(text, /"39x/, 'the file holds the last record');
});

test('a failed or cancelled read restores the page and reports the first error', async (t) => {
  const failed = await collecting(t, {
    steps: [
      () => {
        throw new Error('The list is gone.');
      },
    ],
    stop() {
      throw new Error('The page is gone too.');
    },
  });
  await assert.rejects(failed.collect(), /The list is gone/);
  assert.deepEqual(kinds(failed.operations), ['start', 'step', 'stop']);

  const cancel = new AbortController();
  const cancelled = await collecting(t, {
    steps: [
      () => {
        cancel.abort(new Error('Stopped by the user.'));
        return { ...still, moved: true };
      },
    ],
  });
  await assert.rejects(cancelled.collect({}, cancel.signal));
  assert.deepEqual(kinds(cancelled.operations), ['start', 'step', 'stop']);
});

test('a large omission report is shortened with the rows and the full extraction is saved', async (t) => {
  const records = Array.from({ length: 1200 }, (_, index) => ({ title: `Row ${index}` }));
  const omissions = records.map(({ title }, index) => ({
    column: 'amount',
    reason: 'type',
    text: `${title} `.padEnd(160, 'x'),
    records: [index],
  }));
  const steps = [{ ...still, records }, still];
  const { collect, readFile } = await collecting(t, { steps, stop: () => ({ omissions }) });
  const result = await collect();
  assert.ok(result.fileId);
  const count = result.fields.rows.length;
  assert.ok(count > 0 && count < records.length);
  assert.deepEqual(result.fields.rows, records.slice(0, count));
  assert.deepEqual(result.omissions.rows, [
    ...omissions.slice(0, count),
    { reason: 'limit', count: records.length - count },
  ]);
  const { text } = await readFile({ fileId: result.fileId, offset: 270_000 });
  assert.match(text, /Row 1199 x/);
});
