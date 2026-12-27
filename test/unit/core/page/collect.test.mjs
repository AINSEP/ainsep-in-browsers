import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { pageEntry } from '../../../../src/core/page/operations.js';
import { globals } from '../../../fixtures/panel-dom.mjs';

const origin = 'https://fixture.test';
const rowHeight = 10;
const listHeight = 100;
const field = { name: 'rows', kind: 'records', item: 'li', columns: [{ name: 'title', selector: 'b' }] };

function listPage(t, markup, { hidden = false } = {}) {
  const { window } = new JSDOM(markup, { url: `${origin}/list`, pretendToBeVisual: true });
  const { document } = window;
  const box = { left: 1, top: 1, right: 9, bottom: 9, width: 8, height: 8 };
  // jsdom has no layout, so every element and text has a box unless it is hidden.
  window.Element.prototype.getClientRects = () => [box];
  window.Element.prototype.getBoundingClientRect = () => box;
  window.Range.prototype.getClientRects = () => [box];
  Object.defineProperty(document, 'hidden', { value: hidden });
  const { setTimeout: realTimeout } = globalThis;
  globals(t, {
    window,
    document,
    location: window.location,
    Event: window.Event,
    MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    getComputedStyle: (element) => ({
      visibility: 'visible',
      display: window.getComputedStyle(element).display,
      overflowY: element.dataset.overflow ?? 'visible',
    }),
    chrome: { dom: { openOrClosedShadowRoot: () => null } },
    __ainsepDocumentNodes: undefined,
    __ainsepCollection: undefined,
  });
  // Shorten ordinary waits while allowing tests to control specific deadlines.
  const schedule = (run, delay) => realTimeout(run, delay / 20);
  const timer = t.mock.method(globalThis, 'setTimeout', schedule);
  t.after(() => window.close());
  const run = async (part, options) =>
    pageEntry(`collect-${part}`)({ kind: `collect-${part}`, origin, field, ...options });
  const item = (title) => {
    const element = document.createElement('li');
    element.append(document.createElement('b'));
    element.firstChild.textContent = title;
    return element;
  };
  return { document, run, timer, schedule, item, get: (id) => document.getElementById(id) };
}

// Gives an element a scroll range. The callback stands for the site's own reaction to scrolling.
function scroller(element, { height, position = 0, onScroll = () => {} }) {
  const area = { top: position };
  const move = (top) => {
    const furthest = Math.max(0, height() - listHeight);
    const next = Math.min(Math.max(top, 0), furthest);
    if (next === area.top) return;
    area.top = next;
    onScroll(next);
  };
  Object.defineProperties(element, {
    clientHeight: { value: listHeight },
    scrollHeight: { get: height },
    scrollTop: { get: () => area.top },
    scrollBy: { value: ({ top }) => move(area.top + top) },
    scrollTo: { value: ({ top }) => move(top) },
  });
  return area;
}

const row = (title) => `<li><b>${title}</b></li>`;

// Reads steps until one brings neither movement nor records, as the controller does.
async function collect(run, options) {
  const titles = [];
  const steps = [];
  do {
    const step = await run('step', options);
    assert.equal(step.error, undefined);
    steps.push(step);
    titles.push(...step.records.map(({ title }) => title));
  } while (steps.at(-1).moved || steps.at(-1).more || steps.at(-1).records.length);
  return { titles, steps };
}

test('a list that keeps only its visible rows is read once from the top, and its position comes back', async (t) => {
  // Rows 7 and 8 are equal and stay two records, because the page shows them together.
  const titles = Array.from({ length: 40 }, (_, index) => (index === 8 ? 'Row 7' : `Row ${index}`));
  const { document, run, get, item } = listPage(t, '<ul id="list" data-overflow="auto"></ul>');
  const list = get('list');
  const draw = (top) => {
    const first = Math.floor(top / rowHeight);
    // The header row has no title and stays on the page.
    const header = document.createElement('li');
    header.textContent = 'Orders';
    list.replaceChildren(header, ...titles.slice(first, first + listHeight / rowHeight).map(item));
  };
  const area = scroller(list, { height: () => titles.length * rowHeight, position: 150, onScroll: draw });
  draw(area.top);
  assert.deepEqual(await run('start'), { ready: true });
  assert.equal(area.top, 0, 'the read starts at the top');
  const read = await collect(run);
  assert.deepEqual(read.titles, titles);
  assert.deepEqual(await run('stop'), { omissions: [{ reason: 'empty', count: 1 }] });
  assert.equal(area.top, 150);
  assert.deepEqual(await run('stop'), { omissions: [] }, 'a second stop has nothing to undo');
  assert.match((await run('step')).error, /no longer being read/);
});

test('rows that arrive late at the end of the page are waited for', async (t) => {
  const { document, run, get, timer, schedule, item } = listPage(t, `<main id="list">${row('One')}</main>`);
  let height = 200;
  const load = () => {
    get('list').append(item('Two'));
    height = 300;
  };
  scroller(document.documentElement, { height: () => height });
  Object.defineProperty(document, 'scrollingElement', { value: document.documentElement });
  await run('start');
  const first = await run('step');
  assert.deepEqual([first.records, first.moved], [[{ title: 'One' }], true]);
  const second = await run('step');
  assert.deepEqual([second.records, second.moved], [[], true], 'the last part of a screen still counts as a move');
  const scheduled = [];
  timer.mock.mockImplementation((finish, delay) => scheduled.push({ finish, delay }));
  const end = run('step');
  // Yield to the mutation observer while keeping the deadline under the test's control.
  get('list').append('Loading');
  await Promise.resolve();
  assert.deepEqual(
    scheduled.map(({ delay }) => delay),
    [1000, 1300],
  );
  load();
  await Promise.resolve();
  assert.equal(scheduled.length, 3, 'more rows schedule an early finish');
  scheduled.at(-1).finish();
  assert.deepEqual((await end).moved, true, 'a longer page is progress');
  timer.mock.mockImplementation(schedule);
  assert.deepEqual((await collect(run)).titles, ['Two']);
});

test('a new group of placeholders gets one wait before the next scroll', async (t) => {
  const { run, get, item } = listPage(t, `<ul id="list" data-overflow="scroll">${row('')}${row('')}</ul>`);
  const list = get('list');
  const area = scroller(list, { height: () => 200 });
  await run('start');
  const waiting = run('step');
  list.replaceChildren(item('Desk'), item(''));
  assert.deepEqual(await waiting, { records: [], more: true, moved: false, hidden: false });
  assert.equal(area.top, 0, 'the list does not scroll past rows that are still loading');
  assert.deepEqual((await run('step')).records, [{ title: 'Desk' }]);
  assert.equal(area.top, 80);
});

test('a background tab tells the page about the scroll itself', async (t) => {
  const { document, run, get } = listPage(t, `<ul id="list" data-overflow="auto">${row('Desk')}</ul>`, {
    hidden: true,
  });
  const events = [];
  scroller(get('list'), { height: () => 200 });
  get('list').addEventListener('scroll', () => events.push('list'));
  document.addEventListener('scroll', () => events.push('page'));
  await run('start');
  assert.equal((await run('step')).hidden, true);
  assert.deepEqual(events, ['list']);
  await run('stop');
  Object.defineProperty(document, 'scrollingElement', { value: document.documentElement });
  scroller(document.documentElement, { height: () => 200 });
  delete get('list').dataset.overflow;
  await run('start');
  await run('step');
  assert.deepEqual(events, ['list', 'page']);
});

test('the viewport scrolls a page whose body takes over its overflow, unless the root has its own', async (t) => {
  const { document, run } = listPage(t, `<body data-overflow="auto">${row('Desk')}</body>`);
  const viewport = scroller(document.documentElement, { height: () => 200 });
  const body = scroller(document.body, { height: () => 200 });
  Object.defineProperty(document, 'scrollingElement', { value: document.documentElement });
  await run('start');
  await run('step');
  assert.deepEqual([viewport.top, body.top], [80, 0]);
  await run('stop');
  document.documentElement.dataset.overflow = 'hidden';
  await run('start');
  await run('step');
  assert.deepEqual([viewport.top, body.top], [0, 80]);
});

test('a list that the page replaces is followed, and a missing one is an error', async (t) => {
  const { document, run, get } = listPage(t, `<ul id="list" data-overflow="auto">${row('Desk')}</ul>`);
  const within = { field: { ...field, within: 'ul' } };
  scroller(get('list'), { height: () => 200 });
  await run('start', within);
  const replacement = get('list').cloneNode(true);
  replacement.querySelector('b').textContent = 'Lamp';
  get('list').replaceWith(replacement);
  const area = scroller(get('list'), { height: () => 200 });
  assert.deepEqual((await run('step', within)).records, [{ title: 'Lamp' }]);
  assert.equal(area.top, 80);
  document.body.textContent = '';
  assert.match((await run('step', within)).error, /matched 0 visible elements/);
  assert.match((await run('start', within)).error, /matched 0 visible elements/);
  assert.match((await run('start', { ref: 'missing' })).error, /extraction target changed/);
  Object.defineProperty(document, 'scrollingElement', { value: null });
  assert.match((await run('start')).error, /no scrollable area/);
});

test('one step sends a moderate amount and continues without scrolling', async (t) => {
  const { run, get, item } = listPage(t, '<ul id="list" data-overflow="auto"></ul>');
  // Each record holds about 2,000 characters, so 30 of them need two steps.
  const titles = Array.from({ length: 30 }, (_, index) => String(index).padEnd(2000, 'x'));
  get('list').replaceChildren(...titles.map(item));
  const area = scroller(get('list'), { height: () => 200 });
  await run('start');
  const first = await run('step');
  assert.deepEqual([first.more, first.moved, area.top], [true, false, 0]);
  const second = await run('step');
  assert.deepEqual([second.more, area.top], [false, 80]);
  assert.equal(first.records.length + second.records.length, titles.length);
});

test('a filtered collection scrolls the list when only later rows match', async (t) => {
  const { document, run, get, item } = listPage(t, `<ul id="list" data-overflow="auto">${row('Desk')}</ul>`);
  const list = get('list');
  const viewport = scroller(document.documentElement, { height: () => 200 });
  Object.defineProperty(document, 'scrollingElement', { value: document.documentElement });
  scroller(list, { height: () => 200, onScroll: () => list.replaceChildren(item('Lamp')) });
  const filtered = { field: { ...field, match: 'lamp' } };
  assert.deepEqual(await run('start', filtered), { ready: true });
  assert.deepEqual((await collect(run, filtered)).titles, ['Lamp']);
  assert.equal(viewport.top, 0);
  await run('stop');
});
