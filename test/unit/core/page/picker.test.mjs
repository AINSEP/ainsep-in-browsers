import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { pageEntry } from '../../../../src/core/page/operations.js';
import { globals } from '../../../fixtures/panel-dom.mjs';

const origin = 'https://fixture.test';
const fields = [
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLButtonElement',
  'HTMLSelectElement',
  'HTMLOptionElement',
];
const events = ['Event', 'InputEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent'];
const constructors = ['HTMLElement', 'HTMLLabelElement', ...fields, ...events];

/** A page with a control under the ID "control". Popups are in the markup, hidden until the test shows them. */
function pickerPage(t, markup) {
  const { window } = new JSDOM(markup, { url: `${origin}/start`, pretendToBeVisual: true });
  const { document } = window;
  // jsdom has no layout, so every element gets the same box and the pointer always hits the control.
  const box = { left: 1, top: 1, right: 9, bottom: 9, width: 8, height: 8 };
  window.Element.prototype.getClientRects = () => [box];
  window.Element.prototype.getBoundingClientRect = () => box;
  window.Element.prototype.scrollIntoView = () => {};
  window.Range.prototype.getClientRects = () => [box];
  const get = (id) => document.getElementById(id);
  const control = get('control');
  document.elementFromPoint = () => control;
  const getComputedStyle = (element) => {
    const { opacity, display } = window.getComputedStyle(element);
    return { visibility: 'visible', opacity, display, overflowY: element.id === 'scroller' ? 'auto' : 'visible' };
  };
  const visualViewport = { width: 100, height: 100, scale: 1, offsetLeft: 0, offsetTop: 0 };
  const view = { innerWidth: 100, innerHeight: 100, visualViewport, getComputedStyle };
  const bindings = { window, document, location: window.location, ...view };
  for (const name of constructors) bindings[name] = window[name];
  const nodes = new Map([['fixture', { el: control, stable: true }]]);
  globals(t, { ...bindings, chrome: undefined, __ainsepDocumentNodes: nodes, __ainsepPicker: undefined });
  t.after(() => window.close());

  let choice = {};
  const run = (kind, options) => pageEntry(kind)({ kind, origin, ...choice, ...options });
  const step = (name, options) => run('pick', { step: name, ...options });
  const read = (patience = 0, options = {}) => step('read', { patience, ...options });
  function open(chosen) {
    choice = chosen;
    const target = { ref: 'fixture', action: 'select' };
    const { signature, error } = run('inspect', target);
    assert.equal(error, undefined);
    return run('act', { ...target, signature });
  }
  return { window, document, get, control, open, step, read };
}

const labels = ({ options }) => options.map(({ label }) => label);
const show = (element) => () => {
  element.hidden = false;
};

function heard(element, ...types) {
  const events = [];
  for (const type of types) element.addEventListener(type, (event) => events.push(event.key ?? type));
  return events;
}

/** The cells of a month as table markup. */
function month(length = 31, cell = (day) => `<td>${day}</td>`) {
  return `<table><tr>${Array.from({ length }, (_, index) => cell(index + 1)).join('')}</tr></table>`;
}

test('a dropdown opens with a full press, and only its own options are read', async (t) => {
  const { get, control, open, step, read } = pickerPage(
    t,
    `<ul><li>Home</li></ul><div role="option">Page option</div>
    <button id="control">Choose</button>
    <div id="popup" role="listbox" hidden>
      <div role="option" id="north" tabindex="-1">North</div>
      <div role="option" aria-disabled="true">South</div>
      <div role="option" aria-label="East"></div>
      <div role="option" class="item item-disabled">West</div>
      <div role="option" aria-selected="true">Center</div>
    </div>`,
  );
  const events = heard(control, 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click');
  control.addEventListener('click', show(get('popup')));
  assert.deepEqual(open({ label: 'North' }), { picker: true });
  assert.deepEqual(events, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
  assert.equal(control.ownerDocument.activeElement, control);

  const view = await read();
  assert.deepEqual(labels(view), ['North', 'South', 'East', 'West', 'Center']);
  assert.deepEqual(
    view.options.map(({ disabled }) => disabled),
    [false, true, false, true, false],
  );
  assert.deepEqual(
    view.options.map(({ selected }) => selected),
    [false, false, false, false, true],
  );
  assert.deepEqual([view.calendars, view.segments, view.writable, view.text], [[], [], false, 'Choose']);

  assert.deepEqual(step('press', { index: 1 }), { error: 'The element is disabled.' });
  get('north').addEventListener('click', () => {
    control.textContent = 'North';
    get('popup').remove();
  });
  assert.deepEqual(step('press', { index: 0 }), { pressed: true });
  assert.match(step('press', { index: 0 }).error, /changed while it was open/, 'the pressed option is gone');
  const { around, ...receipt } = await step('check', { patience: 1000 });
  assert.deepEqual(receipt, { text: 'North', chosen: false, open: false });
  assert.match(around, /Home .*North/);

  assert.deepEqual(step('end', { cancel: false }), { ended: true });
  assert.match(step('press', { index: 0 }).error, /no longer open/);
});

test('an option that stays open and becomes selected counts as chosen', async (t) => {
  const { get, control, open, step, read } = pickerPage(
    t,
    `<button id="control">Choose</button><input id="other">
    <div id="popup" hidden><div role="option" id="north">North</div></div>`,
  );
  control.addEventListener('click', show(get('popup')));
  open({ label: 'North' });
  await read();
  get('other').focus();
  get('north').addEventListener('mousedown', (event) => event.preventDefault());
  get('north').addEventListener('click', () => get('north').setAttribute('aria-selected', 'true'));
  step('press', { index: 0 });
  assert.equal(control.ownerDocument.activeElement, get('other'), 'a widget can keep the focus where it is');
  assert.deepEqual(await step('check', { patience: 1000 }), { text: 'Choose', chosen: true, open: true, around: '' });
  get('popup').hidden = true;
  assert.match(step('press', { index: 0 }).error, /changed while it was open/, 'the option is hidden');
});

test('options that were open before the press belong to the control when it says so', async (t) => {
  const options = '<div role="option" id="one">One</div><div role="option">Two</div>';
  const cases = [
    [`<button id="control" aria-expanded="true">Choose</button>${options}`, 0],
    [`<div id="control" role="listbox" tabindex="0">${options}</div>`, 0],
    [`<button id="control" aria-controls="missing list">Choose</button><div id="list">${options}</div>`, 1],
    [`<div role="combobox" aria-owns="list"><input id="control"></div><div id="list">${options}</div>`, 1],
  ];
  for (const [markup, presses] of cases) {
    const { control, open, read } = pickerPage(t, markup);
    const events = heard(control, 'click');
    open({ label: 'One' });
    assert.equal(events.length, presses, markup);
    assert.deepEqual(labels(await read()), ['One', 'Two'], markup);
  }
  const { open, step, read } = pickerPage(t, cases[1][0]);
  open({ label: 'One' });
  await read();
  step('press', { index: 0 });
  assert.equal((await step('check', { patience: 0 })).text, '', 'the whole list is not the chosen value');
});

test('an open list without a link to its control is read on request, without plain list items', async (t) => {
  const { open, read } = pickerPage(
    t,
    '<ul><li>Home</li></ul><button id="control">Choose</button><div role="option">North</div>',
  );
  open({ label: 'North' });
  assert.deepEqual(labels(await read()), []);
  assert.deepEqual(labels(await read(0, { anywhere: true })), ['North']);
});

test('a list of plain items that opens late is waited for', async (t) => {
  const { get, control, open, read } = pickerPage(
    t,
    '<ul><li>Home</li></ul><button id="control">Choose</button><ul id="popup" hidden><li>North</li></ul>',
  );
  control.addEventListener('click', () => setTimeout(show(get('popup')), 60));
  open({ label: 'North' });
  assert.deepEqual(labels(await read(2000)), ['North']);
  assert.deepEqual(labels(await read(60)), ['North'], 'a list that stays the same is returned after the wait');
});

test('a key reaches the control', (t) => {
  const { control, open, step } = pickerPage(t, '<button id="control">Choose</button>');
  const keys = heard(control, 'keydown', 'keyup');
  open({ label: 'North' });
  assert.deepEqual(step('key', { key: 'ArrowDown' }), { pressed: true });
  assert.deepEqual(keys, ['ArrowDown', 'ArrowDown']);
});

test('text is typed into the control and restored after a failure', async (t) => {
  const { get, control, open, step, read } = pickerPage(
    t,
    '<input id="control" placeholder="Country" value="Peru"><div id="popup" hidden><div role="option">North</div></div>',
  );
  control.focus();
  const events = heard(control, 'input', 'change', 'keydown');
  open({ label: 'North' });
  const view = await read();
  assert.deepEqual([view.writable, view.hint, view.text], [true, 'Country', 'Peru']);
  assert.deepEqual(step('type', { text: 'No' }), { typed: true });
  assert.deepEqual(step('type', { text: 'North' }), { typed: true });
  assert.equal(control.value, 'North');
  assert.deepEqual(events, ['input', 'Unidentified', 'input', 'Unidentified']);
  get('popup').hidden = false;
  step('end', { cancel: true });
  assert.equal(control.value, 'Peru');
  assert.equal(events.at(-1), 'Escape', 'close the open list');
});

test('a list that is closed already gets no Escape, which could close a dialog around it', (t) => {
  const { control, open, step } = pickerPage(t, '<button id="control">Choose</button>');
  const keys = heard(control, 'keydown');
  open({ label: 'North' });
  assert.deepEqual(step('type', { text: 'North' }), { typed: false }, 'a button takes no text');
  step('end', { cancel: true });
  assert.deepEqual(keys, []);
});

test('text goes into the search field that the popup focused, and into editable elements', (t) => {
  const popup = pickerPage(t, '<button id="control">Choose</button><div id="popup" hidden><input id="search"></div>');
  popup.control.addEventListener('click', () => {
    popup.get('popup').hidden = false;
    popup.get('search').focus();
  });
  popup.open({ label: 'North' });
  assert.deepEqual(popup.step('type', { text: 'North' }), { typed: true });
  assert.equal(popup.get('search').value, 'North');

  const editable = pickerPage(t, '<div id="control" role="combobox" tabindex="0">Peru</div>');
  // jsdom does not implement contenteditable or its editing commands.
  Object.defineProperty(editable.control, 'isContentEditable', { value: true });
  editable.document.execCommand = (_name, _ui, value) => {
    editable.control.textContent = value;
    return true;
  };
  editable.open({ label: 'North' });
  editable.step('type', { text: 'North' });
  assert.equal(editable.control.textContent, 'North');
  editable.step('end', { cancel: true });
  assert.equal(editable.control.textContent, 'Peru');
});

test('a long list scrolls from its start by most of its height', async (t) => {
  const { document, get, control, open, step, read } = pickerPage(
    t,
    `<button id="control">Choose</button>
    <div id="popup" hidden><div id="scroller"><div role="option">Row 1</div></div><div role="option">Other</div></div>`,
  );
  const scroller = get('scroller');
  for (const [name, value] of Object.entries({ scrollHeight: 500, clientHeight: 100 })) {
    Object.defineProperty(scroller, name, { value });
  }
  control.addEventListener('click', show(get('popup')));
  open({ label: 'Row 9' });
  await read();
  scroller.scrollTop = 200;
  const events = heard(scroller, 'scroll');
  assert.deepEqual(step('scroll', { index: 0, restart: true }), { moved: true });
  assert.equal(scroller.scrollTop, 0);
  assert.equal(events.length, 0, 'a visible page sends its own scroll event');
  Object.defineProperty(document, 'hidden', { value: true });
  assert.deepEqual(step('scroll', { index: 0, restart: false }), { moved: true });
  assert.equal(scroller.scrollTop, 80);
  assert.equal(events.length, 1);
  assert.deepEqual(
    step('scroll', { index: 1, restart: false }),
    { moved: false },
    'the other option has no scroll area',
  );
});

test('a calendar is read with its days, their dates, its fields and its arrows', async (t) => {
  const cell = (day) =>
    `<td data-date="2026-08-${day}" class="${day === 2 ? 'day-disabled' : 'day'}"><button aria-label="August ${day}">${day}</button></td>`;
  const { get, control, open, step, read } = pickerPage(
    t,
    `<div><p>1</p><button id="control">Pick</button>
      <div id="popup" hidden>
        <div>
          <button aria-label="Previous month">‹</button><b>August 2026</b><!-- heading --><i class="nav-next"></i>
          <select id="month"><option>August</option><option>September</option></select><select id="empty"></select>
          <input type="number" id="year" value="2026"><input type="number" name="password" value="7">
        </div>
        <svg><text>9</text></svg><p style="display: none">8</p>
        <table><tr><th>31</th></tr></table>${month(31, cell)}
      </div>
    </div>`,
  );
  control.addEventListener('click', show(get('popup')));
  open({ date: '2026-08-12' });
  const { calendars, options, lang } = await read();
  assert.deepEqual([calendars.length, options, lang], [1, [], '']);
  const [{ days, dates, levels }] = calendars;
  assert.deepEqual(
    days.map(({ day }) => day),
    Array.from({ length: 31 }, (_, index) => index + 1),
  );
  assert.deepEqual(
    days.filter(({ disabled }) => disabled).map(({ day }) => day),
    [2],
  );
  assert.equal(dates[11], 'August 12 2026-08-12');
  const heading = levels.at(-1);
  assert.match(heading.text, /August 2026/);
  assert.deepEqual(
    heading.fields.map(({ value, options: choices }) => [value, choices]),
    [
      ['August', ['August', 'September']],
      ['', []],
      ['2026', []],
    ],
  );
  assert.equal(heading.controls.length, 2, 'the days are not controls of the heading');
  assert.match(heading.controls[0].name, /Previous month/);
  assert.match(heading.controls[1].name, /nav-next/);

  const events = heard(get('month'), 'input', 'change');
  assert.deepEqual(step('set', { index: heading.fields[0].index, text: 'September' }), { set: true });
  assert.equal(get('month').value, 'September');
  assert.deepEqual(events, ['input', 'change']);
  step('set', { index: heading.fields[2].index, text: '2027' });
  assert.equal(get('year').value, '2027');
});

test('a calendar that is part of the control is not pressed first, and large surroundings are cut', async (t) => {
  const cell = (day) => `<td>${day} <s>€${day}</s></td>`;
  const { control, open, read, step } = pickerPage(
    t,
    `<main>${'<!---->'.repeat(20_100)}<h1>Late heading</h1>
      <div id="control" role="group" tabindex="0"><p>August 2026</p>${month(28, cell)}</div>
    </main>`,
  );
  const events = heard(control, 'click');
  open({ date: '2026-08-12' });
  assert.equal(events.length, 0);
  const [{ days, levels }] = (await read()).calendars;
  assert.equal(days[11].day, 12, 'a price in the cell is not a part of the day');
  assert.ok(levels.some(({ text }) => text.startsWith('August 2026')));
  assert.ok(!levels.some(({ text }) => text.includes('Late heading')));
  step('press', { index: days[11].index });
  assert.deepEqual(await step('check', { patience: 60 }), { text: '', chosen: false, open: true, around: '' });
});

test('a few numbers on the page are not a calendar', async (t) => {
  const { get, control, open, read } = pickerPage(
    t,
    '<button id="control">Pick</button><p id="popup" hidden><a>1</a><a>2</a><a>3</a></p>',
  );
  control.addEventListener('click', show(get('popup')));
  open({ date: '2026-08-12' });
  assert.deepEqual((await read()).calendars, []);
});

test('a native date field is set directly', (t) => {
  const { control, open, step } = pickerPage(t, '<input id="control" type="date">');
  const events = heard(control, 'input', 'change');
  assert.deepEqual(open({ date: '2026-08-12' }), {
    dispatched: true,
    verified: true,
    observed: 'The field holds the date.',
  });
  assert.equal(control.value, '2026-08-12');
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(open({ date: '2026-02-31' }).verified, false, 'the browser refuses a day that does not exist');
  assert.match(step('read').error, /no longer open/);
  control.readOnly = true;
  assert.deepEqual(open({ date: '2026-08-12' }), { picker: true }, 'a read-only field has its own calendar');
});

test('a typed date sends a change event, and a removed control is read by itself', async (t) => {
  const { control, open, step } = pickerPage(t, '<input id="control" aria-controls="popup">');
  const events = heard(control, 'change');
  open({ date: '2026-08-12' });
  step('type', { text: '08/12/2026' });
  assert.deepEqual(events, ['change']);
  control.remove();
  assert.deepEqual(await step('check', { patience: 0 }), {
    text: '08/12/2026',
    chosen: false,
    open: false,
    around: '',
  });
});

test('the parts of a date field step to their values with the arrow keys', async (t) => {
  const part = (id, max, now) =>
    `<span role="spinbutton" id="${id}" tabindex="0" aria-valuemax="${max}" aria-valuenow="${now}"></span>`;
  const group = pickerPage(
    t,
    `<div id="control" role="group" tabindex="0">${part('month', 12, 8)}${part('day', 31, '')}</div>`,
  );
  assert.deepEqual(group.open({ date: '2026-08-12' }), { picker: true });
  assert.deepEqual(
    (await group.read()).segments.map(({ max }) => max),
    [12, 31],
  );
  const turn = (element, { delay } = {}) =>
    element.addEventListener('keydown', ({ key }) => {
      const change = () => {
        const next = Number(element.getAttribute('aria-valuenow')) + (key === 'ArrowUp' ? 1 : -1);
        element.setAttribute('aria-valuenow', next);
      };
      if (delay) setTimeout(change, delay);
      else change();
    });
  turn(group.get('month'), { delay: 5 });
  turn(group.get('day'));
  assert.deepEqual(await group.step('step', { index: 0, value: 6 }), { set: true });
  assert.equal(group.get('month').getAttribute('aria-valuenow'), '6');
  assert.deepEqual(await group.step('step', { index: 1, value: 3 }), { set: true }, 'an empty part starts to count');

  group.get('day').addEventListener('keydown', () => group.get('day').blur());
  assert.deepEqual(await group.step('step', { index: 1, value: 9 }), { set: false }, 'the part lost the focus');
  group.get('day').remove();
  assert.deepEqual(await group.step('step', { index: 1, value: 9 }), { set: false }, 'the part is gone');

  for (const markup of [`<div role="group">${part('control', 12, 8)}</div>`, `<p>${part('control', 12, 8)}</p>`]) {
    const single = pickerPage(t, markup);
    single.open({ date: '2026-08-12' });
    assert.equal((await single.read()).segments.length, 1);
    assert.deepEqual(await single.step('step', { index: 0, value: 3 }), { set: false }, 'the part ignores the keys');
  }
});

test('a named popup prevents falling back to an unrelated list or calendar', async (t) => {
  for (const attribute of ['aria-controls', 'aria-owns']) {
    const { get, open, read } = pickerPage(
      t,
      `<button id="control" ${attribute}="popup">Choose</button><div id="popup"></div>
      <div role="option">Elsewhere</div><div>August 2026 ${month()}</div>`,
    );
    open(attribute === 'aria-controls' ? { label: 'Elsewhere' } : { date: '2026-08-12' });
    const scoped = await read();
    assert.deepEqual([scoped.options, scoped.calendars], [[], []]);
    const fallback = await read(0, { anywhere: true });
    assert.deepEqual([fallback.options, fallback.calendars], [[], []]);
    get('popup').remove();
    const unlinked = await read(0, { anywhere: true });
    assert.deepEqual(labels(unlinked), ['Elsewhere']);
    assert.equal(unlinked.calendars.length, 1);
  }
});

test('the fallback keeps a related list or calendar that opens before the fallback read', async (t) => {
  for (const [popup, choice] of [
    ['<div role="option">North</div>', { label: 'North' }],
    [month(), { date: '2026-08-12' }],
  ]) {
    const { get, open, read } = pickerPage(
      t,
      `<button id="control">Choose</button><div role="option">Elsewhere</div>
      <div id="popup" hidden>${popup}</div>`,
    );
    open(choice);
    const before = await read();
    assert.deepEqual([before.options, before.calendars], [[], []]);
    get('popup').hidden = false;
    const view = await read(0, { anywhere: true });
    assert.deepEqual(labels(view), choice.label ? ['North'] : []);
    assert.equal(view.calendars.length, choice.date ? 1 : 0);
  }
});
