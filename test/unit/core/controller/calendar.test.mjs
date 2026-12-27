import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseDay } from '../../../../src/core/controller/calendar.js';
import { dateParts, monthNames, monthSerial } from '../../../../src/core/controller/dates.js';

const names = monthNames('en');
const august = monthSerial({ year: 2026, month: 8 });
const arrows = ['Previous month', 'Next month'];

const yearOf = (serial) => Math.floor(serial / 12);
const nameOf = (serial) =>
  new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(Date.UTC(2026, serial % 12, 1));
const lengthOf = (serial) => new Date(Date.UTC(yearOf(serial), (serial % 12) + 1, 0)).getUTCDate();

/**
 * A calendar that answers the page steps. The index of a control says what it does: days count from 0, controls from
 * 100 and fields from 200.
 */
function calendar(options = {}) {
  const { controls = arrows, fields = [], turn = (serial) => serial, heading, dates, lead = [29, 30, 31] } = options;
  const { disabled = [], months = 1, stale = 0, trail = [1, 2] } = options;
  const state = { serial: options.serial ?? august, steps: [], stale: 0 };
  const month = (serial, offset) => {
    const own = Array.from({ length: lengthOf(serial) }, (_, index) => index + 1);
    const days = [...lead, ...own, ...trail].map((day, index) => ({
      day,
      index: offset + index,
      disabled: disabled.includes(day),
    }));
    const text = heading ? heading(serial) : `${nameOf(serial)} ${yearOf(serial)}`;
    return {
      days,
      dates: days.map(({ day }) => (dates ? dates(serial, day) : '')),
      levels: [
        { text: '', fields: [], controls: [] },
        {
          text,
          fields: fields.map((field, index) => ({ index: 200 + index, ...field(serial) })),
          controls: controls.map((name, index) => ({ index: 100 + index, name })),
        },
      ],
    };
  };
  const view = (serial = state.serial) => ({
    calendars: Array.from({ length: months }, (_, index) => month(serial + index, index * 1000)),
  });
  const run = async (step, { index, text }) => {
    if (step === 'read') return state.stale-- > 0 ? view(state.before) : view();
    state.steps.push([step, index, ...(text === undefined ? [] : [text])]);
    state.before = state.serial;
    state.stale = stale;
    state.serial = turn(state.serial, { step, index, text });
    return { pressed: true };
  };
  const choose = (iso) => chooseDay(run, view(), { date: dateParts(iso), names });
  return { choose, state };
}

const byArrow = (serial, { index }) => serial + { 100: -1, 101: 1 }[index];

test('a day of the shown month is pressed, not the same day of the month before', async () => {
  const { choose, state } = calendar();
  assert.equal(await choose('2026-08-30'), undefined);
  assert.deepEqual(state.steps, [['press', 32]]);
});

test('arrows turn the calendar in both directions, through an animation', async () => {
  const forward = calendar({ turn: (serial, step) => (step.index < 100 ? serial : byArrow(serial, step)), stale: 1 });
  assert.equal(await forward.choose('2026-10-03'), undefined);
  assert.deepEqual(forward.state.steps, [
    ['press', 101],
    ['press', 101],
    ['press', 5],
  ]);

  for (const controls of [
    ['‹', '›'],
    ['arrow-left', 'arrow-right'],
    ['Früher', 'Heute', 'Später'],
    ['Previous year', 'Previous month', 'Next month', 'Next year'],
  ]) {
    const back = controls.length === 4 ? 101 : 100;
    const { choose, state } = calendar({
      controls,
      turn: (serial, { index }) => (index === back ? serial - 1 : serial),
    });
    assert.equal(await choose('2026-07-04'), undefined);
    assert.deepEqual(
      state.steps,
      [
        ['press', back],
        ['press', 6],
      ],
      controls.join(),
    );
  }
});

test('the last control of a heading without known names turns the calendar forward', async () => {
  const { choose, state } = calendar({
    controls: ['Früher', 'Heute', 'Später'],
    turn: (serial, { index }) => (index === 102 ? serial + 1 : serial),
  });
  assert.equal(await choose('2026-09-04'), undefined);
  assert.deepEqual(state.steps, [
    ['press', 102],
    ['press', 6],
  ]);
});

test('year and month fields lead straight to a far month', async () => {
  const months = Array.from({ length: 12 }, (_, index) => nameOf(index));
  const setField = (serial, { index, text }) => {
    if (index === 200) return Number(text) * 12 + (serial % 12);
    return index === 201 ? yearOf(serial) * 12 + months.indexOf(text) : serial;
  };
  const month = (serial) => ({ value: nameOf(serial), options: months });
  for (const options of [[], ['1990', '2026']]) {
    const year = (serial) => ({ value: String(yearOf(serial)), options });
    const { choose, state } = calendar({ fields: [year, month], turn: setField });
    assert.equal(await choose('1990-02-05'), undefined);
    assert.deepEqual(state.steps, [
      ['set', 200, '1990'],
      ['set', 201, 'February'],
      ['press', 7],
    ]);
  }
  const unlisted = calendar({
    fields: [(serial) => ({ value: String(yearOf(serial)), options: ['2026'] })],
    controls: [],
  });
  assert.match(await unlisted.choose('2027-08-05'), /no control that leads to 2027-08-05/);
});

test('the attributes of the days name the month when the heading does not', async () => {
  const dates = (serial, day) => `${yearOf(serial)}-${(serial % 12) + 1}-${day}`;
  const { choose, state } = calendar({ heading: () => 'Choose a day', dates });
  assert.equal(await choose('2026-08-02'), undefined);
  assert.deepEqual(state.steps, [['press', 4]]);
});

test('two months side by side share one heading, and the nearest one is used', async () => {
  const heading = () => 'August 2026 September 2026';
  const { choose, state } = calendar({ months: 2, heading });
  assert.equal(await choose('2026-09-10'), undefined);
  assert.deepEqual(state.steps, [['press', 1012]]);
});

test('a month without its past days ends before the first days of the next one', async () => {
  const { choose, state } = calendar({ lead: [], trail: [] });
  assert.equal(await choose('2026-08-01'), undefined);
  assert.deepEqual(state.steps, [['press', 0]]);

  const days = [...Array.from({ length: 20 }, (_, index) => index + 12), 1, 2].map((day, index) => ({ day, index }));
  const level = { text: 'August 2026', fields: [], controls: [] };
  const view = { calendars: [{ days, dates: days.map(() => ''), levels: [level] }] };
  const steps = [];
  const run = async (step, { index }) => steps.push([step, index]);
  assert.equal(await chooseDay(run, view, { date: dateParts('2026-08-12'), names }), undefined);
  assert.deepEqual(steps, [['press', 0]]);
  assert.match(await chooseDay(run, view, { date: dateParts('2026-08-02'), names }), /does not offer/);
});

test('a calendar explains why it cannot reach a day', async () => {
  const cases = [
    [{ disabled: [12] }, 'The calendar does not offer 2026-08-12.', '2026-08-12'],
    [{ heading: () => '' }, 'The calendar does not show its month in a known way.', '2026-08-12'],
    [
      { heading: (serial) => (serial === august ? 'August 2026' : 'Loading'), turn: byArrow },
      'The calendar does not show its month in a known way.',
      '2026-10-12',
    ],
    [{ controls: ['Today'] }, 'The calendar has no control that leads to 2026-10-12.', '2026-10-12'],
    [{ controls: [] }, 'The calendar has no control that leads to 2026-10-12.', '2026-10-12'],
    [{}, 'The calendar does not go to 2026-10-12.', '2026-10-12'],
    [{ turn: (serial) => serial - 1 }, 'The calendar does not go to 2126-10-12.', '2126-10-12'],
  ];
  for (const [options, message, iso] of cases) assert.equal(await calendar(options).choose(iso), message);
});
