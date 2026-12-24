import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { operateOnDocument } from '../../../../src/core/page/page.js';
import { globals } from '../../../fixtures/panel-dom.mjs';

const origin = 'https://fixture.test';
const constructors = ['HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement'];
constructors.push('HTMLSelectElement', 'HTMLOptionElement', 'Event', 'InputEvent', 'StaticRange', 'DOMParser');

class Transfer {
  #data = new Map();
  setData(type, value) {
    this.#data.set(type, value);
  }
  getData(type) {
    return this.#data.get(type) ?? '';
  }
}

// jsdom has no editing commands, so apply the ones under test to the selection the way a browser does.
function editingCommands(document, commands) {
  document.execCommand = (name, _ui, value) => {
    commands.push([name, value]);
    const range = document.getSelection().getRangeAt(0);
    range.deleteContents();
    if (name !== 'delete')
      range.insertNode(name === 'insertHTML' ? JSDOM.fragment(value) : document.createTextNode(value));
    return true;
  };
}

function editorPage(t, markup, { firefox = false } = {}) {
  const { window } = new JSDOM(markup, { url: `${origin}/start`, pretendToBeVisual: true });
  const { document } = window;
  // jsdom has no layout, so give rendered elements a nonzero box for visibility and pointer checks.
  const box = { left: 1, top: 1, right: 9, bottom: 9, width: 8, height: 8 };
  window.Element.prototype.getClientRects = () => [box];
  window.Element.prototype.getBoundingClientRect = () => box;
  window.Element.prototype.scrollIntoView = () => {};
  window.Range.prototype.getClientRects = () => [box];
  // jsdom omits isContentEditable, so report editing hosts and their content the way a browser does.
  Object.defineProperty(window.HTMLElement.prototype, 'isContentEditable', {
    get() {
      return Boolean(this.closest('[contenteditable=true]'));
    },
  });
  const waits = [];
  class ClipboardEvent extends window.Event {
    constructor(type, { clipboardData, ...options }) {
      super(type, options);
      this.clipboardData = firefox ? new Transfer() : clipboardData;
      if (firefox) this.wrappedJSObject = { clipboardData: this.clipboardData };
    }
  }
  const bindings = {
    window,
    document,
    location: window.location,
    innerWidth: 100,
    innerHeight: 100,
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1', display: 'block' }),
    chrome: { dom: { openOrClosedShadowRoot: () => null } },
    DataTransfer: Transfer,
    ClipboardEvent,
    setTimeout: (callback, delay) => {
      // jsdom schedules its own selection events without a delay.
      if (delay) waits.push(delay);
      setImmediate(callback);
    },
    __ainsepDocumentNodes: undefined,
    __ainsepStableRefs: undefined,
  };
  for (const name of constructors) bindings[name] = window[name];
  globals(t, bindings);
  t.after(() => window.close());
  const commands = [];
  editingCommands(document, commands);
  const run = (kind, options) => operateOnDocument({ kind, origin, ...options });
  const { elements } = run('snapshot', { snapshotId: 'fixture', maxElements: 30, includeText: true });
  const field = document.querySelector('#field');
  document.elementFromPoint = () => field;
  const request = { ref: elements[0].ref, action: 'type' };
  const type = async (options) => {
    const { signature, error } = run('inspect', { ...request, ...options });
    return error ? { error } : run('act', { ...request, ...options, signature });
  };
  return { document, field, commands, waits, type, run, request };
}

const editor = (content = '') =>
  `<div id="field" contenteditable="true" tabindex="0" role="textbox" aria-label="Note">${content}</div>`;
const kept = { dispatched: true, verified: true, observed: 'The editor shows the requested text.' };

test('typing in a plain editor replaces its content through the editing command', async (t) => {
  const { field, commands, waits, type } = editorPage(t, editor('<p>First</p><p>Second</p>'));
  const events = [];
  field.addEventListener('beforeinput', ({ inputType, data }) => events.push([inputType, data]));
  assert.deepEqual(await type({ text: 'New text' }), kept);
  assert.equal(field.textContent, 'New text');
  assert.deepEqual(await type({ text: '' }), kept);
  assert.equal(field.textContent, '');
  assert.deepEqual(events, [
    ['insertText', 'New text'],
    ['deleteContentBackward', null],
  ]);
  assert.deepEqual(commands, [
    ['insertText', 'New text'],
    ['delete', undefined],
  ]);
  assert.deepEqual(waits, Array(4).fill(150), 'each write lets the selection and the result settle');
});

test('added text continues the last line and keeps the existing formatting', async (t) => {
  const { field, type } = editorPage(t, editor('<p>One <b>two</b></p><p>Three</p>'));
  assert.deepEqual(await type({ text: ' four', append: true }), kept);
  assert.equal(field.innerHTML, '<p>One <b>two</b></p><p>Three four</p>');
  field.innerHTML = '<p>One</p><p><br></p>';
  assert.deepEqual(await type({ text: 'Two', append: true }), kept);
  assert.equal(field.innerHTML, '<p>One</p><p>Two<br></p>');
  field.innerHTML = '';
  assert.deepEqual(await type({ text: 'Start', append: true }), kept);
  assert.equal(field.textContent, 'Start');
});

test('an editor that takes the input event writes the text itself', async (t) => {
  const { document, field, commands, type } = editorPage(t, editor('Draft'));
  const selected = [];
  field.addEventListener('beforeinput', (event) => {
    event.preventDefault();
    selected.push(String(document.getSelection()));
    const line = document.createElement('p');
    line.textContent = event.data;
    field.replaceChildren(line);
  });
  assert.deepEqual(await type({ text: 'Model text' }), kept);
  assert.deepEqual(selected, ['Draft']);
  assert.deepEqual(commands, []);
});

test('line breaks and formatted text arrive as a paste', async (t) => {
  const { field, commands, type } = editorPage(t, editor('Draft'));
  const pastes = [];
  let takes = true;
  field.addEventListener('beforeinput', () => assert.fail('pasted text must not be typed'));
  field.addEventListener('paste', (event) => {
    const { clipboardData } = event;
    pastes.push([clipboardData.getData('text/plain'), clipboardData.getData('text/html')]);
    if (!takes) return;
    event.preventDefault();
    const [text, html] = pastes.at(-1);
    field.replaceChildren(html ? JSDOM.fragment(html) : text);
  });
  assert.deepEqual(await type({ text: 'One\nTwo' }), kept);
  const text =
    '<p onclick="run()" title="Kept">A <b>bold</b></p><script>run()</script><style>p{}</style><img onerror="run()">';
  const clean = '<p title="Kept">A <b>bold</b></p><img>';
  assert.deepEqual(await type({ text, format: 'html' }), kept);
  assert.deepEqual(commands, []);
  takes = false;
  assert.deepEqual(await type({ text, format: 'html' }), kept);
  assert.equal(field.innerHTML, clean);
  assert.deepEqual(commands, [['insertHTML', clean]]);
  assert.deepEqual(pastes, [
    ['One\nTwo', ''],
    ['A bold', clean],
    ['A bold', clean],
  ]);
});

test('formatted text loses everything that could run code', async (t) => {
  const { field, type } = editorPage(t, editor('Draft'));
  const cases = [
    ['<a href="javascript:run()">One</a>', '<a>One</a>'],
    ['<a href=" java\nscript&#58;run()">Two</a>', '<a>Two</a>'],
    ['<a href="/javascript:guide">Three</a>', '<a href="/javascript:guide">Three</a>'],
    [
      '<iframe src="JavaScript:run()" srcdoc="&lt;script&gt;run()&lt;/script&gt;"></iframe>Four',
      '<iframe></iframe>Four',
    ],
    [
      '<form action="javascript:run()"><button formaction="javascript:run()">Five</button></form>',
      '<form><button>Five</button></form>',
    ],
    [
      '<svg><a xlink:href="javascript:run()"></a><animate to="javascript:run()"></animate></svg>Six',
      '<svg><a></a><animate></animate></svg>Six',
    ],
    ['<noscript><p title="</noscript><img onerror=run()>"></p></noscript>Seven', 'Seven'],
    ['<template><img onerror="run()"></template>Eight', 'Eight'],
    ['<p ONCLICK="run()">Nine</p>', '<p>Nine</p>'],
  ];
  for (const [text, expected] of cases) {
    assert.equal((await type({ text, format: 'html' })).verified, true, text);
    assert.equal(field.innerHTML, expected);
  }
});

test('a page in Firefox can read the pasted text', async (t) => {
  const { field, commands, type } = editorPage(t, editor('Draft'), { firefox: true });
  field.addEventListener('paste', (event) => {
    event.preventDefault();
    field.textContent = event.clipboardData.getData('text/plain');
  });
  assert.deepEqual(await type({ text: 'One\nTwo' }), kept);
  assert.equal(field.textContent, 'One\nTwo');
  assert.deepEqual(commands, []);
});

test('a replacement that the editor swallows is offered again in other ways', async (t) => {
  const { field, commands, type } = editorPage(t, editor('Draft'));
  const events = [];
  for (const name of ['beforeinput', 'paste'])
    field.addEventListener(name, (event) => {
      events.push(name);
      event.preventDefault();
    });
  assert.deepEqual(await type({ text: 'Final' }), kept);
  assert.deepEqual(events, ['beforeinput', 'paste']);
  assert.deepEqual(commands, [['insertText', 'Final']]);
  const swallowed = await type({ text: ' twice', append: true });
  assert.equal(swallowed.verified, false);
  assert.match(swallowed.observed, /did not change/);
  assert.equal(events.length, 3, 'an addition is never repeated');
});

test('a receipt says when the editor kept other text or was removed', async (t) => {
  const { field, type } = editorPage(t, editor('Draft'));
  field.addEventListener('beforeinput', (event) => {
    event.preventDefault();
    field.textContent = event.data.slice(0, 3);
    if (event.data === 'Remove') field.remove();
  });
  const shortened = await type({ text: 'Shortened' });
  assert.equal(shortened.verified, false);
  assert.match(shortened.observed, /does not match/);
  assert.equal((await type({ text: 'Remove' })).verified, false);
});

test('typing stops when focus leaves the editor before the text is sent', async (t) => {
  const { document, field, commands, type, run } = editorPage(t, `${editor('Draft')}<button id="other">Other</button>`);
  field.addEventListener('focus', () => queueMicrotask(() => document.querySelector('#other').focus()));
  const error = 'Focus moved or the field changed before input.';
  assert.deepEqual(await type({ text: 'Lost' }), { error });
  assert.deepEqual(await run('form-field', { label: 'Note', value: 'Lost' }), { error });
  assert.equal(field.textContent, 'Draft');
  assert.deepEqual(commands, []);
});

test('form fill writes an editor and a value check ignores its block structure', async (t) => {
  const { field, run, request } = editorPage(t, editor('<p>Draft</p>'));
  assert.deepEqual(await run('form-field', { label: 'Note', value: 'Filled in' }), {
    dispatched: true,
    verified: true,
  });
  assert.equal(field.textContent, 'Filled in');
  assert.match(run('form-field', { label: 'Note', value: ['Filled'] }).error, /writable field value/);
  field.innerHTML = '<p>One</p><p>Two\u200B</p>';
  const verify = (value) => run('verify-ref', { ref: request.ref, condition: 'value', value });
  assert.deepEqual(verify('One\nTwo'), { matched: true });
  assert.deepEqual(verify('One'), { matched: false });
  field.setAttribute('contenteditable', 'false');
  assert.match(run('inspect', { ...request, text: 'Late' }).error, /not a writable text field/);
});

test('a plain field accepts added text and refuses formatted text', async (t) => {
  const { field, type } = editorPage(t, '<input id="field" aria-label="Note" value="One">');
  assert.deepEqual(await type({ text: ' two', append: true }), {
    dispatched: true,
    verified: true,
    observed: 'The field reflects the requested value.',
  });
  assert.equal(field.value, 'One two');
  assert.match((await type({ text: '<b>No</b>', format: 'html' })).error, /plain text only/);
});
