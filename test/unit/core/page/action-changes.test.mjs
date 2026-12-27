import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { operateOnDocument } from '../../../../src/core/page/page.js';
import { globals } from '../../../fixtures/panel-dom.mjs';

const origin = 'https://fixture.test';
const constructors = [
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLOptionElement',
];

function changingPage(t, markup) {
  const { window } = new JSDOM(markup, { url: `${origin}/start`, pretendToBeVisual: true });
  const { document } = window;
  // jsdom has no layout, so give rendered elements a nonzero box for visibility checks.
  const box = { left: 1, top: 1, right: 9, bottom: 9, width: 8, height: 8 };
  window.Element.prototype.getClientRects = () => [box];
  window.Element.prototype.getBoundingClientRect = () => box;
  window.Range.prototype.getClientRects = () => [box];
  const waits = [];
  // Runs once during the next wait, like a page that reacts a moment after the action.
  const late = { change: undefined };
  const bindings = {
    window,
    document,
    location: window.location,
    innerWidth: 100,
    innerHeight: 100,
    getComputedStyle(element) {
      const { visibility, opacity, display } = window.getComputedStyle(element);
      return { visibility: visibility || 'visible', opacity, display };
    },
    chrome: { dom: { openOrClosedShadowRoot: () => null } },
    setTimeout(callback, delay) {
      if (delay) {
        waits.push(delay);
        late.change?.();
        late.change = undefined;
      }
      setImmediate(callback);
    },
    __ainsepChanges: undefined,
    __ainsepDocumentNodes: undefined,
    __ainsepStableRefs: undefined,
  };
  for (const name of constructors) bindings[name] = window[name];
  globals(t, bindings);
  t.after(() => window.close());
  const start = () => operateOnDocument({ kind: 'change-start', origin });
  const report = (settle = false) => operateOnDocument({ kind: 'change-report', origin, settle, refPrefix: 'changes' });
  const get = (id) => document.getElementById(id);
  return { window, document, get, start, report, waits, late };
}

test('a change report lists new text, removed text and changed controls with refs', async (t) => {
  const { window, document, get, start, report, waits } = changingPage(
    t,
    `<title>Orders</title><h1>Orders</h1><p id="status">No   orders</p>
     <button id="menu" aria-expanded="false">Menu</button><button id="icon" aria-label="Remove filter"></button>
     <input id="search" aria-label="Search"><input><button aria-label=" "></button>`,
  );
  assert.deepEqual(start(), { ready: true });
  get('menu').setAttribute('aria-expanded', 'true');
  get('search').value = 'Desk';
  get('icon').remove();
  get('status').textContent = '3 orders';
  const list = document.createElement('div');
  list.innerHTML = '<a href="/edit" role="menuitem">Edit</a><button disabled>Archive</button><p>Two choices</p>';
  document.body.append(list);
  document.title = 'Orders (3)';
  window.history.pushState({}, '', '/orders?page=2');
  assert.deepEqual(await report(), {
    changes: {
      title: 'Orders (3)',
      url: `${origin}/orders?page=2`,
      controls: [
        { ref: 'changes:1', role: 'button', label: 'Menu', expanded: true },
        { ref: 'changes:2', role: 'textbox', label: 'Search', value: 'Desk' },
        { ref: 'changes:3', role: 'menuitem', label: 'Edit' },
        { ref: 'changes:4', role: 'button', label: 'Archive', disabled: true },
      ],
      shown: ['3 orders', 'Two choices'],
      gone: ['No orders', 'Remove filter'],
    },
    hidden: false,
  });
  assert.deepEqual(waits, [], 'a change that is already there needs no wait');
  assert.equal(globalThis.__ainsepChanges, undefined, 'a report ends the watch');
  const { el, stable } = globalThis.__ainsepDocumentNodes.get('changes:3');
  assert.deepEqual([el.textContent, stable], ['Edit', true], 'the refs resolve to the changed elements');
});

test('an unchanged page is read again after a wait before the report says so', async (t) => {
  const { document, get, start, report, waits, late } = changingPage(
    t,
    '<title>Fixture</title><p id="count">12 left</p>',
  );
  start();
  assert.deepEqual(await report(), { changes: {}, hidden: false });
  assert.deepEqual(waits, [120]);

  start();
  late.change = () => (get('count').textContent = '11 left');
  assert.deepEqual(await report(), { changes: { shown: ['11 left'], gone: ['12 left'] }, hidden: false });

  start();
  waits.length = 0;
  late.change = () => (document.title = '');
  assert.deepEqual(await report(true), { changes: { title: 'None' }, hidden: false });
  assert.deepEqual(waits, [120], 'a change during the first wait needs no second one');

  Object.defineProperty(document, 'hidden', { value: true });
  start();
  waits.length = 0;
  late.change = () => (document.title = 'Late');
  assert.deepEqual(await report(), { changes: { title: 'Late' }, hidden: true }, 'a background tab gets a second look');
  start();
  waits.length = 0;
  assert.deepEqual(await report(true), { changes: {}, hidden: true });
  assert.deepEqual(waits, [120], 'a background tab gets no second wait');
});

test('a report needs a reading from before the action', async (t) => {
  const { document, start, report } = changingPage(t, '<p>Fixture</p>');
  assert.deepEqual(await report(), { error: 'The page was not read before the action.' });
  start();
  document.body.append('Late text');
  start();
  assert.deepEqual(await report(), { changes: {}, hidden: false }, 'a new watch replaces an unfinished one');
});

test('rejected fields come first with the reason and without a sensitive value', async (t) => {
  const { window, document, get, start, report } = changingPage(
    t,
    `<form><input id="name" aria-label="Name"><input id="secret" type="password"><input id="plain" aria-label="Plain">
     <input id="hidden" aria-label="Unseen" style="display:none"></form><button id="other" aria-pressed="false">Other</button>`,
  );
  start();
  for (const id of ['name', 'secret', 'hidden']) get(id).setCustomValidity(`Check   ${id}`);
  get('name').setAttribute('aria-invalid', 'true');
  get('other').setAttribute('aria-pressed', 'mixed');
  document.querySelector('form').checkValidity();
  const invalid = new window.Event('invalid');
  get('plain').dispatchEvent(invalid);
  const { changes } = await report();
  assert.deepEqual(changes, {
    controls: [
      { ref: 'changes:1', role: 'textbox', label: 'Name', invalid: true, message: 'Check name' },
      {
        ref: 'changes:2',
        role: 'textbox',
        label: 'Sensitive field',
        manual: true,
        message: 'The page rejected this field.',
      },
      { ref: 'changes:3', role: 'button', label: 'Other', pressed: 'mixed' },
    ],
  });
});

test('a redrawn list reports only the controls that it gained', async (t) => {
  const row = (name) => `<li><input type="checkbox" aria-label="${name}" aria-invalid="false"></li>`;
  const { get, start, report } = changingPage(t, `<ul id="list">${row('Desk')}${row('Lamp')}</ul>`);
  start();
  const [desk, lamps] = get('list').children;
  const copies = [desk, lamps, lamps].map((item) => item.cloneNode(true));
  get('list').replaceChildren(...copies);
  const lamp = { role: 'checkbox', label: 'Lamp', checked: false };
  assert.deepEqual((await report()).changes, { controls: [{ ref: 'changes:1', ...lamp }] });

  start();
  get('list').append(lamps.cloneNode(true));
  assert.deepEqual((await report()).changes, { controls: [{ ref: 'changes:1', ...lamp }] });
  const { el } = globalThis.__ainsepDocumentNodes.get('changes:1');
  assert.equal(el, get('list').lastElementChild.firstElementChild, 'the unchanged rows are not the new control');
});

test('private, hidden and transparent text stays out of a report', async (t) => {
  const { document, start, report } = changingPage(t, '<p>Fixture</p>');
  start();
  document.body.insertAdjacentHTML(
    'beforeend',
    `<p hidden>Hidden text</p><p style="opacity:0">Transparent text</p><p style="display:none">Removed text</p>
     <p style="visibility:hidden">Invisible text</p><div id="password">Private <b>text</b></div><script>private()</script>
     <p>Card 4111 1111 1111 1111</p><input type="file" id="files"><input type="password" id="secret">
     <iframe title="Payment"></iframe><iframe name="chat"></iframe><iframe></iframe><iframe style="display:none"></iframe>`,
  );
  const { changes } = await report();
  assert.deepEqual(changes, {
    controls: [
      { ref: 'changes:1', role: 'file input', label: 'file input' },
      { ref: 'changes:2', role: 'textbox', label: 'Sensitive field', manual: true },
    ],
    shown: ['Card [masked]', 'Embedded frame: Payment', 'Embedded frame: chat', 'Embedded frame: untitled'],
  });
});

test('a long line starts near its first change and a long report is cut', async (t) => {
  const text = 'word '.repeat(220);
  const { document, get, start, report } = changingPage(t, `<p id="long">${text}before</p>`);
  start();
  get('long').textContent = `${text}after`;
  const { changes } = await report();
  assert.deepEqual(changes.shown, [`…${text.slice(-40)}after`]);
  assert.equal(changes.gone[0].length, 1000);

  start();
  for (let index = 0; index < 101; index++) {
    const line = document.createElement('p');
    line.textContent = `Line ${index} ${'long '.repeat(210)}`;
    document.body.append(line);
  }
  const cut = (await report()).changes;
  assert.equal(cut.shown.length, 100);
  assert.ok(cut.shown.every((line) => line.length === 1000));
  assert.equal(cut.omitted, true);
});

test('a page that is too large to compare says that something was left out', async (t) => {
  const { document, start, report } = changingPage(t, '<p>Fixture</p>');
  const filler = document.createElement('div');
  // One more than the number of nodes that a reading covers. The walk counts visits, so one node listed many
  // times does the job: 200,001 separate jsdom nodes take longer than the test timeout.
  Object.defineProperty(filler, 'childNodes', { value: Array(200_001).fill(document.createComment('')) });
  document.body.append(filler);
  start();
  assert.deepEqual(await report(), { changes: { omitted: true }, hidden: false });
});
