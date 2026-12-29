import assert from 'node:assert/strict';
import test from 'node:test';
import { childRef, controllerFixture, otherOrigin, ref, tabId } from './fixture.mjs';

const newRef = '00000000-0000-4000-8000-00000000000a:1';
const inPlace = 'No immediate page change was observed.';

const target = { role: 'textbox', label: 'Open', signature: 'fixture' };
const probes = {
  inspect: target,
  'pointer-point': { x: 1, y: 1 },
  'focus-sensitive': { sensitive: false, editable: true },
};

// Answers the action's own page calls and lets each test decide what a document reports before and after it.
async function reportingFixture(
  t,
  { answers = {}, outcome = { dispatched: true, observed: inPlace }, ports = {} } = {},
) {
  const watched = [];
  const defaults = { start: { ready: true }, report: { changes: {}, hidden: false } };
  const reply = (part, documentId, operation) => {
    const answer = answers[`${documentId}-${part}`] ?? answers[part] ?? defaults[part];
    return typeof answer === 'function' ? answer(operation) : answer;
  };
  const browser = {
    async runInPage(_id, documentId, operation) {
      const { kind } = operation;
      if (kind === 'snapshot') {
        const element = { ref: documentId === 'root' ? ref : childRef, role: 'button', label: 'Open' };
        return { title: documentId, elements: [element] };
      }
      if (kind === 'change-start' || kind === 'change-report') {
        watched.push([kind, documentId, ...(kind === 'change-report' ? [operation.settle] : [])]);
        return reply(kind.slice('change-'.length), documentId, operation);
      }
      if (kind === 'coordinate-point') return operation.point;
      if (Object.hasOwn(probes, kind)) return probes[kind];
      assert.equal(kind, 'act');
      return typeof outcome === 'function' ? outcome() : outcome;
    },
    frameGeometry: async (_id, _document, { kind }) => (kind === 'parent-index' ? { index: 0 } : { x: 1, y: 1 }),
    ...ports.browser,
  };
  const fixture = await controllerFixture(t, { ...ports, browser }, { reportChanges: true });
  await fixture.call('browser_snapshot');
  const type = (args) => fixture.call('browser_type', { ref, text: 'Desk', ...args });
  return { ...fixture, watched, type };
}

test('a receipt says what changed and registers refs for the changed controls', async (t) => {
  const control = { ref: newRef, role: 'option', label: 'Desk' };
  const changes = {
    title: 'Search',
    url: 'https://fixture.test/start?q=desk',
    controls: [control],
    shown: ['1 result'],
    gone: ['No results'],
  };
  const { call, type, watched } = await reportingFixture(t, {
    answers: { report: { changes, hidden: false } },
  });
  assert.deepEqual(await type(), {
    tabId,
    action: 'type',
    dispatched: true,
    observed: 'The page changed after the action.',
    changes,
    untrustedPageContent: true,
  });
  assert.deepEqual(watched, [
    ['change-start', 'root'],
    ['change-report', 'root', true],
  ]);
  assert.equal(
    (await call('browser_type', { ref: newRef, text: 'Desk' })).dispatched,
    true,
    'the new ref works at once',
  );
});

test('a receipt distinguishes no change from a page that nobody can see or that was not read in full', async (t) => {
  const report = { changes: {}, hidden: false };
  const { type } = await reportingFixture(t, { answers: { report } });
  const plain = { tabId, action: 'type', dispatched: true, observed: inPlace };
  assert.deepEqual(await type(), { ...plain, changes: 'None' });
  report.hidden = true;
  assert.deepEqual(await type(), {
    ...plain,
    changes:
      'None yet. The tab is in the background, so the action may have worked. Check the page before repeating it.',
  });
  report.changes = { omitted: true };
  assert.deepEqual(await type(), { ...plain, changes: 'None found, but the page was too large to compare in full.' });
});

test('an action in an embedded frame reports both the frame and the page around it', async (t) => {
  const shown = Array.from({ length: 12 }, (_, index) => `Line ${index}`);
  const answers = {
    'child-report': { changes: { title: 'Frame', url: `${otherOrigin}/next`, shown: ['Saved'] }, hidden: false },
    'root-report': { changes: { shown }, hidden: false },
  };
  const { type, watched } = await reportingFixture(t, { answers });
  const { changes } = await type({ ref: childRef });
  assert.deepEqual(
    changes,
    { shown, omitted: true },
    'the page comes first and its own title and address stand for the tab',
  );
  assert.deepEqual(
    watched.map(([kind, documentId]) => [kind, documentId]),
    [
      ['change-start', 'root'],
      ['change-start', 'child'],
      ['change-report', 'root'],
      ['change-report', 'child'],
    ],
  );
});

test('a receipt stays as it was when a document does not answer', async (t) => {
  const answers = {
    'child-report': () => {
      throw new Error('The frame navigated.');
    },
  };
  const { type } = await reportingFixture(t, { answers });
  const plain = { tabId, action: 'type', dispatched: true, observed: inPlace };
  assert.deepEqual(await type({ ref: childRef }), plain, 'an unread frame could hold a change');
  answers['root-report'] = answers['child-report'];
  answers['child-report'] = { changes: { title: 'Frame', gone: ['Draft'] }, hidden: false };
  assert.deepEqual(
    (await type({ ref: childRef })).changes,
    { gone: ['Draft'] },
    'a change that was found still counts',
  );
  delete answers['root-report'];
  answers['child-start'] = {};
  const partly = await reportingFixture(t, { answers });
  assert.deepEqual(
    await partly.type({ ref: childRef }),
    plain,
    'a frame that was not read before the action counts too',
  );
  const silent = await reportingFixture(t, { answers: { start: {} } });
  assert.deepEqual(await silent.type(), plain);
  assert.deepEqual(silent.watched, [['change-start', 'root']], 'a page without a first reading is not asked again');
});

test('an unanswered report ends after its deadline', async (t) => {
  const asked = Promise.withResolvers();
  const report = () => {
    asked.resolve();
    return new Promise(() => {});
  };
  const { type, timers } = await reportingFixture(t, { answers: { report } });
  const typed = type();
  await asked.promise;
  const [[{ delay }, expire]] = timers;
  assert.equal(delay, 2000);
  expire();
  assert.deepEqual(await typed, { tabId, action: 'type', dispatched: true, observed: inPlace });
});

test('a tab that is released during the report keeps the plain receipt', async (t) => {
  let release;
  const { type, controller } = await reportingFixture(t, {
    answers: {
      report: () => {
        release();
        return { changes: { shown: ['Saved'] }, hidden: false };
      },
    },
  });
  release = () => controller.release(tabId);
  assert.deepEqual(await type(), { tabId, action: 'type', dispatched: true, observed: inPlace });
});

test('an action that was not delivered or that opened a dialog has no report', async (t) => {
  const observed = { dialog: undefined };
  const dialogs = {
    observed: () => observed.dialog,
    opening: () => ({ result: new Promise(() => {}), close() {} }),
  };
  const outcomes = [
    { dispatched: false, observed: 'Nothing was sent.' },
    { dispatched: true, requiresDialog: true, observed: 'A dialog opened.' },
  ];
  const { type, watched } = await reportingFixture(t, { outcome: () => outcomes.shift(), ports: { dialogs } });
  await type();
  await type();
  assert.equal(watched.filter(([kind]) => kind === 'change-report').length, 0);

  const cancel = new AbortController();
  const late = await reportingFixture(t, {
    outcome: () => {
      cancel.abort();
      return { dispatched: true, observed: inPlace };
    },
  });
  assert.deepEqual(await late.call('browser_type', { ref, text: 'Desk' }, cancel.signal), {
    tabId,
    action: 'type',
    dispatched: true,
    observed: inPlace,
  });
  assert.deepEqual(late.watched, [['change-start', 'root']]);

  const opened = await reportingFixture(t, {
    ports: { dialogs },
    outcome: () => {
      observed.dialog = { id: 'dialog' };
      return { dispatched: true, observed: inPlace };
    },
  });
  await opened.type();
  assert.deepEqual(opened.watched, [['change-start', 'root']]);
});

test('coordinate and keyboard input watch every readable document, and scrolling watches none', async (t) => {
  const receipt = async () => ({ dispatched: true });
  const nativeInput = { pointer: receipt, wheel: receipt, keys: receipt, insertText: receipt };
  const report = { changes: {}, hidden: false };
  const { call, watched } = await reportingFixture(t, { answers: { report }, ports: { nativeInput } });
  const point = { x: 1, y: 1 };
  assert.equal((await call('browser_mouse', { action: 'click', point })).changes, 'None');
  assert.deepEqual(watched, [
    ['change-start', 'root'],
    ['change-start', 'child'],
    ['change-report', 'root', true],
    ['change-report', 'child', true],
  ]);
  report.changes = { shown: ['Focused'] };
  const { changes, observed } = await call('browser_keyboard', { keys: 'Tab' });
  assert.deepEqual([changes, observed], [{ shown: ['Focused', 'Focused'] }, undefined]);
  watched.length = 0;
  const scrolled = await call('browser_mouse', { action: 'scroll', point, direction: 'down' });
  assert.equal(Object.hasOwn(scrolled, 'changes'), false);
  assert.deepEqual(watched, []);
});

test('a click that already waited for a navigation reads the page without another first wait', async (t) => {
  const { call, watched, finishReceipt } = await reportingFixture(t);
  const clicked = call('browser_click', { ref });
  for (let attempt = 0; attempt < 10; attempt++) await finishReceipt();
  assert.equal((await clicked).changes, 'None');
  assert.deepEqual(watched.at(-1), ['change-report', 'root', false]);
});
