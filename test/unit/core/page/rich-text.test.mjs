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
    ['Seven<noscript><p title="</noscript><img onerror=run()>"></p></noscript>', 'Seven'],
    ['<template><img onerror="run()"></template>Eight', 'Eight'],
    ['<p ONCLICK="run()">Nine</p>', '<p>Nine</p>'],
  ];
  for (const [text, expected] of cases) {
    assert.equal((await type({ text, format: 'html' })).verified, true, text);
    assert.equal(field.innerHTML, expected);
  }
});

test('an address that runs a script is removed however it is written', async (t) => {
  const { field, type } = editorPage(t, editor('Draft'));
  const holders = {
    href: '<a href="URL">Text</a>',
    src: '<iframe src="URL"></iframe>Text',
    action: '<form action="URL">Text</form>',
    formaction: '<button formaction="URL">Text</button>',
    'xlink:href': '<svg><a xlink:href="URL"><text>Text</text></a></svg>',
  };
  const disguises = ['javascript:run()', ' \n javascript:run()', 'JaVaScRiPt:run()', 'java\tscr\nipt:run()'];
  disguises.push('\u0001javascript:run()', 'java&Tab;script&colon;run()', '&#106;avascript:run()');
  for (const [name, holder] of Object.entries(holders)) {
    for (const address of disguises) {
      await type({ text: holder.replace('URL', address), format: 'html' });
      assert.equal(field.innerHTML, holder.replace(` ${name}="URL"`, ''), `${name}: ${JSON.stringify(address)}`);
    }
    const plain = holder.replace('URL', 'https://fixture.test/javascript:guide');
    await type({ text: plain, format: 'html' });
    assert.equal(field.innerHTML, plain, 'an ordinary address stays');
  }
});

test('templates and nested SVG and MathML hide no code', async (t) => {
  const { field, type } = editorPage(t, editor('Draft'));
  const cases = [
    ['<template><template><script>run()</script></template></template>One', 'One'],
    ['<div><template shadowrootmode="open"><img onerror="run()"></template>Two</div>', '<div>Two</div>'],
    [
      '<svg><template><g onclick="run()"></g></template><script>run()</script><style>a{}</style></svg>Three',
      '<svg></svg>Three',
    ],
    [
      '<svg onload="run()"><foreignObject><p onclick="run()">Four</p></foreignObject></svg>',
      '<svg><foreignObject><p>Four</p></foreignObject></svg>',
    ],
    [
      '<svg><set attributeName="href" to="javascript:run()"></set><animate values="#; javascript:run()"></animate></svg>Five',
      '<svg><set attributeName="href"></set><animate></animate></svg>Five',
    ],
    ['<svg><animate values="0;1"></animate></svg>Six', '<svg><animate values="0;1"></animate></svg>Six'],
    ['<math href="javascript:run()"><mi onclick="run()">x</mi></math>', '<math><mi>x</mi></math>'],
  ];
  for (const [text, expected] of cases) {
    await type({ text, format: 'html' });
    assert.equal(field.innerHTML, expected);
  }
  // These read as harmless text at first and as elements once the cleaned markup is parsed again.
  const image = '<img src="x" onerror="run()">';
  const shifting = ['xmp', 'noembed', 'noframes', 'iframe', 'title', 'textarea'].flatMap((tag) => [
    `<form><math><mtext></form><form><mglyph><${tag}></math>${image}</${tag}></mglyph></form></mtext></math></form>`,
    `<math><mtext><table><mglyph><${tag}><!--</${tag}>${image}--></mglyph></table></mtext></math>`,
    `<svg></p><${tag}><g title="</${tag}>${image.replaceAll('"', "'")}"></g></svg>`,
  ]);
  for (const text of shifting) {
    const { dispatched } = await type({ text, format: 'html' });
    assert.equal(dispatched, true, text);
    assert.equal(field.querySelector('[onerror]'), null, `${text} became ${field.innerHTML}`);
  }
});

test('markup that never settles is refused before the editor changes', async (t) => {
  const { field, commands, type } = editorPage(t, editor('Draft'));
  // Each parse drops the first line break of a pre element.
  const { error } = await type({ text: `<pre>${'\n'.repeat(20)}Text</pre>`, format: 'html' });
  assert.match(error, /reads differently each time/);
  assert.equal(field.textContent, 'Draft');
  assert.deepEqual(commands, []);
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
