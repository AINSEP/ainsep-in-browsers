import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, ref } from './fixture.mjs';

const none = { options: [], calendars: [], segments: [], writable: false, hint: '', text: '', lang: 'en' };
const options = (...labels) => ({
  ...none,
  options: labels.map((label, index) => ({ index, label, selected: false, disabled: false })),
});
const august = {
  ...none,
  calendars: [
    {
      days: Array.from({ length: 31 }, (_, index) => ({ index, day: index + 1, disabled: false })),
      dates: Array.from({ length: 31 }, () => ''),
      levels: [{ text: 'August 2026', fields: [], controls: [] }],
    },
  ],
};
const shown = { text: '', chosen: true, open: false, around: '' };

/**
 * Answers the page steps of a scripted control. `reads` are the views in order, and the last one repeats. The other
 * entries answer the step with their name.
 */
async function pickerFixture(t, { reads, dialogs, ...answers }) {
  const changes = [];
  const onOperation = (change) => changes.push(change);
  const fixture = await controllerFixture(t, { dialogs }, { onOperation });
  const { browser, call } = fixture;
  const steps = [];
  const views = [...reads];
  const replies = {
    read: () => (views.length > 1 ? views.shift() : views[0]),
    type: () => ({ typed: false }),
    scroll: () => ({ moved: false }),
    step: () => ({ set: true }),
    check: () => shown,
    ...answers,
  };
  const original = browser.runInPage;
  browser.runInPage = async (id, documentId, operation) => {
    if (operation.kind === 'inspect') return { role: 'combobox', label: 'Country', signature: 'fingerprint' };
    if (operation.kind === 'act') return { picker: true };
    if (operation.kind !== 'pick') return original(id, documentId, operation);
    steps.push(operation);
    return replies[operation.step]?.(operation) ?? {};
  };
  await call('browser_snapshot');
  const select = (args, signal) => call('browser_select', { ref, ...args }, signal);
  const taken = (step) => steps.filter((operation) => operation.step === step);
  return { ...fixture, select, steps, taken, changes };
}

function pageError(message) {
  return Object.assign(new Error(message), { name: 'PageOperationError' });
}

test('an option in the opened list is pressed and checked', async (t) => {
  const { select, steps, taken } = await pickerFixture(t, { reads: [options('North', 'South')] });
  const receipt = await select({ label: 'South' });
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.observed, 'The requested option is selected.');
  assert.deepEqual(
    steps.map(({ step }) => step),
    ['read', 'press', 'check', 'end'],
  );
  assert.equal(taken('press')[0].index, 1);
  assert.equal(taken('end')[0].cancel, false, 'keep the choice');
});

test('a label matches in another case, or before more text, but never one of several options', async (t) => {
  const cases = [
    ['south', ['North', 'South'], 1],
    ['Germany', ['Germany (+49)', 'France (+33)'], 0],
    ['New', ['New York', 'New Jersey'], undefined],
  ];
  for (const [label, labels, index] of cases) {
    const { select, taken } = await pickerFixture(t, { reads: [options(...labels)] });
    const receipt = await select({ label });
    assert.equal(receipt.verified, index !== undefined, label);
    assert.equal(taken('press')[0]?.index, index, label);
  }
});

test('the check reads the control or the text around it, once the list has closed', async (t) => {
  const cases = [
    [{ ...shown, chosen: false, text: 'South' }, true],
    [{ ...shown, chosen: false, around: 'Area: South' }, true],
    [{ ...shown, chosen: false, text: 'North' }, false],
    [{ ...shown, chosen: false, text: 'South', open: true }, false],
  ];
  for (const [check, verified] of cases) {
    const { select } = await pickerFixture(t, { reads: [options('South')], check: () => check });
    const receipt = await select({ label: 'South' });
    assert.equal(receipt.verified, verified);
    if (!verified) assert.match(receipt.observed, /pressed, but the control does not show it/);
  }
});

test('an option that cannot change is reported without a press', async (t) => {
  for (const [state, verified, message] of [
    [{ disabled: true }, false, 'The option “South” is disabled.'],
    [{ selected: true }, true, 'The option was already selected.'],
  ]) {
    const view = options('South');
    Object.assign(view.options[0], state);
    const { select, taken } = await pickerFixture(t, { reads: [view] });
    const receipt = await select({ label: 'South' });
    assert.deepEqual([receipt.verified, receipt.observed], [verified, message]);
    assert.equal(taken('press').length, 0);
    assert.equal(taken('end')[0].cancel, true, 'close the list again');
  }
});

test('a control that ignores the press is opened from the keyboard', async (t) => {
  const { select, taken } = await pickerFixture(t, { reads: [none, options('South')] });
  assert.equal((await select({ label: 'South' })).verified, true);
  assert.equal(taken('key')[0].key, 'ArrowDown');
});

test('typing finds an option that the server sends after a loading message', async (t) => {
  const { select, taken } = await pickerFixture(t, {
    reads: [options('Austria'), options('Loading'), options('Zambia')],
    type: () => ({ typed: true }),
  });
  assert.equal((await select({ label: 'Zambia' })).verified, true);
  assert.equal(taken('type')[0].text, 'Zambia');
  assert.equal(taken('read').length, 3);
  assert.equal(taken('scroll').length, 0);
});

test('a long list is scrolled from its start until the option is drawn', async (t) => {
  const { select, taken } = await pickerFixture(t, {
    reads: [options('Row 5'), options('Row 5'), options('Row 1'), options('Row 9')],
    scroll: ({ restart }) => ({ moved: !restart }),
  });
  assert.equal((await select({ label: 'Row 9' })).verified, true);
  assert.deepEqual(
    taken('scroll').map(({ restart }) => restart),
    [true, false],
  );
  assert.deepEqual(
    taken('read').map(({ patience }) => patience),
    [1500, 0, 0, 600],
  );
});

test('a list that was already open is found in the rest of the page', async (t) => {
  const { select, steps, taken } = await pickerFixture(t, {
    reads: [none],
    read: ({ anywhere }) => (anywhere ? options('South') : none),
  });
  assert.equal((await select({ label: 'South' })).verified, true);
  assert.equal(taken('read').at(-1).anywhere, true);
  assert.equal(steps.at(-1).step, 'end');
});

test('a failure names the options so the agent can choose again', async (t) => {
  const few = await pickerFixture(t, { reads: [options('North', 'South')] });
  const receipt = await few.select({ label: 'West' });
  assert.equal(receipt.verified, false);
  assert.equal(receipt.observed, 'No single option matches “West”.');
  assert.deepEqual(receipt.options, ['North', 'South']);
  assert.equal(receipt.moreOptions, undefined);

  const many = await pickerFixture(t, {
    reads: [options(...Array.from({ length: 10_001 }, (_, index) => `Row ${index}`))],
  });
  const long = await many.select({ label: 'West' });
  assert.equal(long.options.length, 10_000);
  assert.equal(long.moreOptions, true);

  const empty = await pickerFixture(t, { reads: [none] });
  assert.equal((await empty.select({ label: 'West' })).observed, 'No list of options opened for this control.');
});

test('a day in the calendar is pressed and checked', async (t) => {
  const cases = [
    [shown, true, 'The requested date is selected.'],
    [{ ...shown, chosen: false, text: '12 Aug 2026' }, true, 'The requested date is selected.'],
    [{ ...shown, chosen: false, text: '2026-08-01 to 2026-08-12' }, true, 'The requested date is selected.'],
    [{ ...shown, chosen: false }, false, 'The day was pressed, but the field does not show it.'],
    [
      { ...shown, open: true },
      true,
      'The requested date is selected. The calendar is still open and may need its own button to confirm.',
    ],
  ];
  for (const [check, verified, observed] of cases) {
    const { select, taken, changes } = await pickerFixture(t, { reads: [august], check: () => check });
    const receipt = await select({ date: '2026-08-12' });
    assert.deepEqual([receipt.verified, receipt.observed], [verified, observed]);
    assert.equal(taken('press')[0].index, 11);
    assert.equal(taken('press')[0].date, true);
    assert.deepEqual(
      changes.map(({ input }) => input),
      [{ date: '2026-08-12' }],
      'a saved workflow can repeat the date',
    );
  }
});

test('a calendar that is already part of the page is used', async (t) => {
  const { select, taken } = await pickerFixture(t, {
    reads: [none],
    read: ({ anywhere }) => (anywhere ? august : none),
  });
  assert.equal((await select({ date: '2026-08-12' })).verified, true);
  assert.equal(taken('press')[0].index, 11);
});

test('a date is typed when no calendar offers it', async (t) => {
  const field = { ...none, writable: true, hint: 'DD.MM.YYYY' };
  const cases = [
    [{ ...shown, chosen: false, text: '12.08.2026' }, true, 'The requested date is selected.'],
    [{ ...shown, chosen: false }, false, 'No calendar opened. The field did not accept the typed date.'],
  ];
  for (const [check, verified, observed] of cases) {
    const { select, taken } = await pickerFixture(t, {
      reads: [field],
      type: () => ({ typed: true }),
      check: () => check,
    });
    const receipt = await select({ date: '2026-08-12' });
    assert.deepEqual([receipt.verified, receipt.observed], [verified, observed]);
    assert.equal(taken('type')[0].text, '12.08.2026');
    assert.equal(taken('end')[0].cancel, !verified, 'restore a field that refused the date');
  }
  const closed = await pickerFixture(t, { reads: [none] });
  assert.equal((await closed.select({ date: '2026-08-12' })).observed, 'No calendar opened.');
  assert.equal(closed.taken('type').length, 0, 'a control without a text field is not typed into');
});

test('the parts of a segmented field are set from the year to the day', async (t) => {
  const parts = (...limits) => ({ ...none, segments: limits.map((max, index) => ({ index, max })) });
  const { select, taken } = await pickerFixture(t, { reads: [parts(12, 31, 9999, 12, 59)] });
  assert.equal((await select({ date: '2026-08-12' })).observed, 'The field holds the date.');
  assert.deepEqual(
    taken('step').map(({ index, value }) => [index, value]),
    [
      [2, 2026],
      [0, 8],
      [1, 12],
    ],
  );

  const time = await pickerFixture(t, { reads: [parts(23, 59)] });
  assert.match((await time.select({ date: '2026-08-12' })).observed, /no separate year, month and day/);
  const locked = await pickerFixture(t, { reads: [parts(12, 31, 9999)], step: () => ({ set: false }) });
  assert.match((await locked.select({ date: '2026-08-12' })).observed, /did not accept the date/);
});

test('a page that changes during the choice gives an unverified receipt, and other errors pass through', async (t) => {
  const changed = await pickerFixture(t, {
    reads: [options('South')],
    press: () => {
      throw pageError('The list changed.');
    },
    end: () => {
      throw new Error('The page is gone.');
    },
  });
  const receipt = await changed.select({ label: 'South' });
  assert.deepEqual([receipt.dispatched, receipt.verified, receipt.observed], [true, false, 'The list changed.']);

  const broken = await pickerFixture(t, {
    reads: [none],
    read: () => {
      throw new Error('The tab closed.');
    },
  });
  await assert.rejects(broken.select({ label: 'South' }), /The tab closed/);
});

test('a cancelled call stops between two steps', async (t) => {
  const cancel = new AbortController();
  const { select, taken } = await pickerFixture(t, {
    reads: [options('South')],
    read: () => {
      cancel.abort(new Error('Cancelled.'));
      return options('South');
    },
  });
  await assert.rejects(select({ label: 'South' }, cancel.signal), /Cancelled/);
  assert.equal(taken('press').length, 0);
  assert.equal(taken('end').length, 1, 'the page still closes the list');
});

test('a date field that displays transposed month and day gives an unverified receipt', async (t) => {
  for (const [hint, text] of [
    ['', '2026-12-08'],
    ['MM/DD/YYYY', '12/08/2026'],
  ]) {
    const { select } = await pickerFixture(t, {
      reads: [{ ...august, hint }],
      check: () => ({ ...shown, chosen: false, text }),
    });
    assert.equal((await select({ date: '2026-08-12' })).verified, false, text);
  }
});

test('a missing option in the opened list does not fall back to another list', async (t) => {
  const { select, taken } = await pickerFixture(t, {
    reads: [options('North')],
    read: ({ anywhere }) => (anywhere ? options('South') : options('North')),
  });
  const receipt = await select({ label: 'South' });
  assert.equal(receipt.verified, false);
  assert.deepEqual(receipt.options, ['North']);
  assert.equal(taken('press').length, 0);
  assert.ok(taken('read').every(({ anywhere }) => !anywhere));
});

test('a date picker with a related list does not look for a calendar elsewhere', async (t) => {
  const { select, taken } = await pickerFixture(t, {
    reads: [options('North')],
    read: ({ anywhere }) => (anywhere ? august : options('North')),
  });
  assert.equal((await select({ date: '2026-08-12' })).verified, false);
  assert.equal(taken('press').length, 0);
});

test('a dialog that blocks the picker press or cleanup gives the queued receipt', async (t) => {
  for (const step of ['press', 'end']) {
    const dialog = Promise.withResolvers();
    const blocked = Promise.withResolvers();
    const close = t.mock.fn();
    const { select, taken } = await pickerFixture(t, {
      reads: [options('South')],
      dialogs: { opening: () => ({ result: dialog.promise, close }), observed: () => undefined },
      [step]: () => {
        dialog.resolve();
        return blocked.promise;
      },
    });
    const pending = select({ label: 'South' });
    const receipt = await Promise.race([pending, setImmediate('blocked')]);
    blocked.resolve({});
    assert.equal(receipt.dispatched, 'queued', step);
    assert.equal(receipt.requiresDialog, true);
    assert.match(receipt.observed, /opened a JavaScript dialog/);
    assert.equal(close.mock.callCount(), 1);
    await setImmediate();
    assert.equal(taken('check').length, step === 'press' ? 0 : 1);
  }
});

test('cancellation ends the call while a picker step is blocked', async (t) => {
  const cancel = new AbortController();
  const blocked = Promise.withResolvers();
  const { select, taken } = await pickerFixture(t, {
    reads: [options('South')],
    read: () => {
      cancel.abort(new Error('Cancelled during the picker read.'));
      return blocked.promise;
    },
  });
  const pending = select({ label: 'South' }, cancel.signal);
  const receipt = await Promise.race([pending.catch((error) => error.message), setImmediate('blocked')]);
  blocked.resolve(options('South'));
  assert.equal(receipt, 'Cancelled during the picker read.');
  await setImmediate();
  assert.equal(taken('press').length, 0);
  assert.equal(taken('end').length, 1);
});
