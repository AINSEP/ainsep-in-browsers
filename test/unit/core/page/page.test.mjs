import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { dismissPhrases } from '../../../../src/core/dismiss-phrases.js';
import { pageEntry } from '../../../../src/core/page/operations.js';
import { globals } from '../../../fixtures/panel-dom.mjs';
import { approvalMarker } from '../../../../src/core/controller/approvals.js';

const origin = 'https://fixture.test';

function domPage(t, markup) {
  const { window } = new JSDOM(markup, { url: `${origin}/start`, pretendToBeVisual: true });
  const { document } = window;
  // jsdom has no layout, so give rendered elements a nonzero box for visibility and pointer checks.
  const box = { left: 1, top: 1, right: 9, bottom: 9, width: 8, height: 8 };
  window.Element.prototype.getClientRects = () => [box];
  window.Element.prototype.getBoundingClientRect = () => box;
  document.elementFromPoint = () => null;
  // jsdom lacks scrollIntoView, so let reveal calls proceed with the fixture's fixed geometry.
  window.Element.prototype.scrollIntoView = () => {};
  // jsdom lacks range rectangles, so give rendered text a box for extraction.
  window.Range.prototype.getClientRects = () => [box];
  const closedRoots = new WeakMap();
  const bindings = {
    window,
    document,
    location: window.location,
    innerWidth: 100,
    innerHeight: 100,
    visualViewport: { width: 100, height: 100, scale: 1, offsetLeft: 0, offsetTop: 0 },
    getComputedStyle(element) {
      // jsdom can leave computed visibility empty, so supply the browser's default for visibility checks.
      const { visibility, opacity, display, contentVisibility, paddingLeft, paddingTop, position } =
        window.getComputedStyle(element);
      return {
        visibility: visibility || 'visible',
        opacity,
        display,
        contentVisibility,
        paddingLeft,
        paddingTop,
        position,
      };
    },
    // jsdom has no extension API, so expose fixture closed roots through the Chrome API shape.
    chrome: { dom: { openOrClosedShadowRoot: (element) => closedRoots.get(element) } },
    __ainsepDocumentNodes: undefined,
  };
  const constructors = [
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLLabelElement',
    'HTMLOptionElement',
    'Event',
    'InputEvent',
    'KeyboardEvent',
    'MouseEvent',
    'Node',
  ];
  for (const name of constructors) bindings[name] = window[name];
  globals(t, bindings);
  t.after(() => window.close());
  const run = (kind, options) => pageEntry(kind)({ kind, origin, ...options });
  const snapshot = () => run('snapshot', { snapshotId: 'fixture', maxElements: 30, includeText: true });
  const get = (id) => document.getElementById(id);
  return { document, run, snapshot, get, closedRoots };
}

test('selector verification prefers document matches and falls back to a closed root', (t) => {
  const { get, run, closedRoots } = domPage(t, '<div id="host"></div><button class="save">Document save</button>');
  const host = get('host');
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<button class="save">Shadow save</button>';
  closedRoots.set(host, root);
  const options = { selector: '.save', condition: 'visible', matchRef: 'verify:1' };
  assert.equal(run('verify-selector', options).label, 'Document save');
  host.nextElementSibling.remove();
  assert.equal(run('verify-selector', options).label, 'Shadow save');
});

test('selector waits observe visibility and enabled state and reference a matched control', (t) => {
  const { run, get } = domPage(
    t,
    '<button id="target" hidden disabled>Target</button><button>Other</button><label>Password <input type="password" id="secret"></label>',
  );
  const check = (condition, selector = '#target') =>
    run('verify-selector', { selector, condition, matchRef: `wait:${selector.slice(1)}` });
  assert.deepEqual(check('hidden'), { matched: true });
  assert.deepEqual(check('visible'), { matched: false });
  assert.deepEqual(check('hidden', '#missing'), { matched: true });
  assert.deepEqual(check('enabled', '#missing'), { matched: false });
  const target = get('target');
  target.hidden = false;
  const reference = { matched: true, ref: 'wait:target', label: 'Target' };
  assert.deepEqual(check('visible'), reference);
  assert.deepEqual(check('hidden'), { matched: false });
  assert.deepEqual(check('enabled'), { matched: false });
  target.disabled = false;
  assert.deepEqual(check('enabled'), reference);
  assert.equal(globalThis.__ainsepDocumentNodes.get('wait:target').el, target);
  const secret = { matched: true, ref: 'wait:secret', label: 'Sensitive field' };
  assert.deepEqual(check('visible', '#secret'), secret, 'sensitive labels stay masked');
  assert.deepEqual(check('enabled', 'button'), {
    error: 'CSS selector matched multiple elements. Choose a unique selector.',
  });
  assert.deepEqual(check('visible', '['), { error: 'Invalid CSS selector.' });
});

test('snapshots report native control metadata and keep it out of sensitive entries', (t) => {
  const { snapshot } = domPage(
    t,
    `
    <form id="form">
      <label>Search <input name="q" type="search"></label>
      <label>Password <input name="secret" type="password"></label>
      <label>Notes <textarea name="notes"></textarea></label>
      <button type="button">Preview</button>
      <input type="image" alt="Image submit">
    </form>
    <button name="action" form="form">Send</button>
    <button>Standalone</button>
    <a href="/more">More</a>
  `,
  );
  const { elements } = snapshot();
  const byLabel = (label) => elements.find((entry) => entry.label === label);
  const metadata = ({ tag, inputType, fieldName, submitsForm }) => [tag, inputType, fieldName, submitsForm];
  assert.deepEqual(metadata(byLabel('Search')), ['input', 'search', 'q', false]);
  assert.deepEqual(metadata(byLabel('Notes')), ['textarea', undefined, 'notes', false]);
  assert.deepEqual(metadata(byLabel('Preview')), ['button', undefined, undefined, false]);
  assert.deepEqual(metadata(byLabel('Image submit')), ['input', 'image', undefined, true]);
  assert.deepEqual(metadata(byLabel('Send')), ['button', undefined, 'action', true]);
  assert.deepEqual(metadata(byLabel('Standalone')), ['button', undefined, undefined, false]);
  assert.deepEqual(metadata(byLabel('More')), ['a', undefined, undefined, false]);
  const secret = byLabel('Sensitive field');
  assert.equal(secret.manual, true);
  for (const key of ['tag', 'inputType', 'fieldName', 'submitsForm']) assert.equal(Object.hasOwn(secret, key), false);
});

test('the focused keyboard probe finds a sensitive field inside shadow roots and same-origin frames', (t) => {
  const { document, get, run } = domPage(t, '<iframe id="frame"></iframe>');
  const frame = get('frame');
  const child = frame.contentDocument;
  child.body.innerHTML = '<form><input id="username"><input type="password"></form><div id="host"></div>';
  const username = child.getElementById('username');
  username.focus();
  assert.equal(document.activeElement, frame);
  assert.deepEqual(run('focus-sensitive'), { sensitive: false, editable: true }, 'a username is not a secret');
  assert.deepEqual(run('focus-sensitive', { key: 'Enter' }), { sensitive: false, editable: true }, 'Enter signs in');
  child.querySelector('input[type="password"]').focus();
  assert.deepEqual(run('focus-sensitive'), { sensitive: true, editable: false }, 'the agent may not type a password');

  const host = child.getElementById('host');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<input aria-label="Security code">';
  shadow.querySelector('input').focus();
  assert.equal(child.activeElement, host);
  assert.deepEqual(run('focus-sensitive'), { sensitive: true, editable: true });
});

test('the keyboard probe reports writable focus and leaves opaque frames to the native input', (t) => {
  const { document, get, run } = domPage(
    t,
    `
    <input id="note"><textarea id="read-only" readonly></textarea>
    <textarea id="disabled" aria-disabled="true"></textarea>
    <iframe id="opaque"></iframe>
  `,
  );
  const inspect = () => run('focus-sensitive');
  assert.deepEqual(inspect(), { sensitive: false, editable: false });
  get('note').focus();
  assert.deepEqual(inspect(), { sensitive: false, editable: true });
  get('read-only').focus();
  assert.deepEqual(inspect(), { sensitive: false, editable: false });
  get('disabled').focus();
  assert.deepEqual(inspect(), { sensitive: false, editable: false });

  const opaque = get('opaque');
  Object.defineProperty(opaque, 'contentDocument', { value: null });
  opaque.focus();
  assert.deepEqual(inspect(), { sensitive: false, editable: null, frame: { path: [0] } });
  Object.defineProperty(document, 'activeElement', { value: null });
  assert.deepEqual(inspect(), { sensitive: false, editable: false });
});

test('focused Enter reuses the default submit action guard in a same-origin frame', (t) => {
  const { get, run } = domPage(t, '<iframe id="frame"></iframe>');
  const child = get('frame').contentDocument;
  child.body.innerHTML = '<form><input id="note"><input type="submit" value="Save"></form>';
  child.querySelector('form').action = `${origin}/save`;
  const submit = child.querySelector('input[type="submit"]');
  const box = { width: 10, height: 10 };
  submit.getClientRects = () => [box];
  child.getElementById('note').focus();
  const enter = () => run('focus-sensitive', { key: 'Enter' });
  assert.deepEqual(enter(), { sensitive: false, editable: true });
  submit.value = 'Pay now';
  const pay = JSON.stringify(['Pay now', `${origin}/save`]);
  assert.deepEqual(enter(), { error: approvalMarker + pay });
  assert.deepEqual(run('focus-sensitive', { key: 'Enter', approved: [pay] }), { sensitive: false, editable: true });
});

test('Enter in a form with a card field and no button asks before it submits', (t) => {
  const { get, run } = domPage(t, '<form action="/pay"><input id="card" autocomplete="cc-number"></form>');
  get('card').focus();
  const pay = JSON.stringify(['', '/pay']);
  assert.deepEqual(run('focus-sensitive', { key: 'Enter' }), { error: approvalMarker + pay });
  assert.deepEqual(run('focus-sensitive', { key: 'Enter', approved: [pay] }), { sensitive: true, editable: true });
});

test('Enter in a card form without an action asks with an empty destination', (t) => {
  const { get, run } = domPage(t, '<form><input id="card" autocomplete="cc-number"></form>');
  get('card').focus();
  const pay = JSON.stringify(['', '']);
  assert.deepEqual(run('focus-sensitive', { key: 'Enter' }), { error: approvalMarker + pay });
});

test('an email form with copy recipients is not a card form, and every card name still is', (t) => {
  const { get, run } = domPage(t, '<form action="/send"><input id="field" name="cc-recipients"></form>');
  get('field').focus();
  assert.deepEqual(run('focus-sensitive', { key: 'Enter' }), { sensitive: false, editable: true });
  for (const name of ['cc-name', 'cc-family-name', 'cc-num', 'cc-exp-month', 'cc_cc-csc', 'cc-type', 'cc-cvv']) {
    get('field').name = name;
    assert.match(run('focus-sensitive', { key: 'Enter' }).error, /^approval-needed:/, name);
  }
});

test('a sign-in button that names its password is pressed without asking', (t) => {
  const { get, run, snapshot } = domPage(
    t,
    `
    <form><input type="password"><button id="login" aria-label="Sign in with password">Go</button></form>
    <button aria-label="Reset password">Reset</button>
  `,
  );
  const [password, login, reset] = snapshot().elements;
  assert.equal(run('inspect', { ref: login.ref, action: 'click' }).error, undefined);
  assert.equal(run('inspect', { ref: reset.ref, action: 'click' }).error, undefined);
  assert.equal(
    run('inspect', { ref: password.ref, action: 'click' }).error,
    'Complete this sensitive action manually.',
  );
  get('login').focus();
  assert.deepEqual(run('focus-sensitive', { key: 'Enter' }), { sensitive: false, editable: false });
});

test('Space asks before it presses a payment button and types freely in a field', (t) => {
  const { get, run } = domPage(t, '<button id="pay">Pay now</button><input id="note">');
  get('pay').focus();
  const pay = JSON.stringify(['Pay now', '']);
  assert.deepEqual(run('focus-sensitive', { key: 'Space' }), { error: approvalMarker + pay });
  get('note').focus();
  assert.deepEqual(run('focus-sensitive', { key: 'Space' }), { sensitive: false, editable: true });
});

const deleteControls = [
  '<button>Delete</button>',
  '<button>Delete account</button>',
  '<button>Yes, delete</button>',
  '<button>Permanently delete 3 files</button>',
  '<button>Empty trash</button>',
  '<button>Empty the Recycle Bin</button>',
  '<a href="/item/1">Delete forever</a>',
  '<div role="button">Delete</div>',
  '<div role="menuitem">Delete</div>',
  '<input type="submit" value="Delete">',
  '<button aria-label="Delete"><svg></svg></button>',
  '<button aria-label="Item 3"><span>Delete</span></button>',
  '<button title="Delete"></button>',
  '<button><span>De\u200Blete</span></button>',
];
const otherControls = [
  '<button>Remove</button>',
  '<button>Clear</button>',
  '<button>Cancel</button>',
  '<button>Close</button>',
  '<button>Undelete</button>',
  '<button>Empty cart</button>',
  '<a href="/deleted">Deleted items</a>',
  '<a href="/file">delete.js</a>',
  '<a href="/help">How to delete a file</a>',
  '<div>Delete</div>',
  '<input type="text" value="Delete">',
];

test('a button or link that says delete or empties the trash asks before it is pressed', (t) => {
  const boxes = [...deleteControls, ...otherControls].map((markup, index) => `<div id="box${index}">${markup}</div>`);
  const { document, get, run } = domPage(t, boxes.join(''));
  const point = { x: 1, y: 1 };
  const press = (markup) => {
    const box = get(`box${[...deleteControls, ...otherControls].indexOf(markup)}`);
    const hit = box.querySelector('span') ?? box.firstElementChild;
    document.elementFromPoint = () => hit;
    return run('coordinate-point', { point });
  };
  for (const markup of deleteControls) assert.match(press(markup).error ?? '', /^approval-needed:/, markup);
  for (const markup of otherControls) assert.deepEqual(press(markup), point, markup);
});

test('hovering, scrolling and keys that press nothing ask nothing of a delete button', (t) => {
  const { document, get, run, snapshot } = domPage(t, '<button id="remove">Delete</button>');
  const point = { x: 1, y: 1 };
  document.elementFromPoint = () => get('remove');
  const card = JSON.stringify(['Delete', '', true]);
  assert.deepEqual(run('coordinate-point', { point }), { error: approvalMarker + card });
  assert.deepEqual(run('coordinate-point', { point, approved: [card] }), point);
  assert.deepEqual(run('coordinate-point', { point, passive: true }), point);
  const [button] = snapshot().elements;
  const press = (key) => run('inspect', { ref: button.ref, action: 'press', key }).error;
  assert.equal(press('Tab'), undefined);
  assert.equal(press('Enter'), approvalMarker + card);
  get('remove').focus();
  assert.deepEqual(run('focus-sensitive', { key: 'Space' }), { error: approvalMarker + card });
});

test('coordinate input checks sensitive hits, actionable ancestors and forwarded labels', (t) => {
  const { document, get, run } = domPage(
    t,
    `
    <button aria-label="Pay now"><span id="caption">Continue</span></button>
    <button id="ordinary">Open</button>
    <input id="password" type="password"><label id="secret-label" for="password">Unlock</label>
    <input id="note"><label id="note-label" for="note">Note</label><label id="orphan">Details</label>
    <div id="host"></div>
  `,
  );
  const point = { x: 5, y: 6 };
  const probe = (hit) => {
    document.elementFromPoint = () => hit;
    return run('coordinate-point', { point });
  };
  const sensitive = { error: 'Complete this sensitive action manually.' };
  assert.deepEqual(probe(get('password')), sensitive);
  assert.deepEqual(probe(get('secret-label')), sensitive);
  assert.deepEqual(probe(get('caption')), { error: approvalMarker + JSON.stringify(['Pay now', '']) });
  for (const id of ['ordinary', 'note-label', 'orphan']) assert.deepEqual(probe(get(id)), point);
  assert.deepEqual(probe(null), point);

  const host = get('host');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<input type="password">';
  root.elementFromPoint = () => root.querySelector('input');
  assert.deepEqual(probe(host), sensitive);
});

test('coordinate input checks the hit in a same-origin frame without refusing frame hosts', (t) => {
  const { document, get, run } = domPage(t, '<iframe id="frame"></iframe>');
  const frame = get('frame');
  const child = frame.contentDocument;
  child.body.innerHTML = '<input type="password">';
  document.elementFromPoint = () => frame;
  frame.getBoundingClientRect = () => ({ left: 10, top: 20 });
  for (const el of [frame, document.body, document.documentElement]) el.style.transform = 'none';
  const hit = t.mock.fn(() => child.querySelector('input'));
  child.elementFromPoint = hit;
  const point = { x: 20, y: 35 };
  const probe = () => run('coordinate-point', { point });
  const sensitive = { error: 'Complete this sensitive action manually.' };
  assert.deepEqual(probe(), sensitive);
  assert.deepEqual(hit.mock.calls.at(-1).arguments, [10, 15]);
  frame.style.padding = '2px 3px';
  assert.deepEqual(probe(), sensitive);
  assert.deepEqual(hit.mock.calls.at(-1).arguments, [7, 13]);
  // A frame the walk does not enter is named, so that the controller can check the same point inside it.
  const inside = { ...point, frame: { path: [0], point: { x: 7, y: 13 }, pays: false } };
  frame.style.transform = 'rotate(15deg)';
  assert.deepEqual(probe(), inside);
  Object.defineProperty(frame, 'contentDocument', { value: null });
  assert.deepEqual(probe(), inside);
  assert.equal(hit.mock.callCount(), 2);
});

test('a frame says that it takes a payment by its label or its address', (t) => {
  const { document, get, run } = domPage(t, '<iframe id="frame"></iframe>');
  const frame = get('frame');
  Object.defineProperty(frame, 'contentDocument', { value: null });
  document.elementFromPoint = () => frame;
  const pays = (attributes) => {
    for (const name of ['title', 'aria-label', 'name', 'src']) frame.removeAttribute(name);
    for (const [name, value] of Object.entries(attributes)) frame.setAttribute(name, value);
    const reach = (extra) => run('coordinate-point', { point: { x: 1, y: 1 }, ...extra });
    let reached = reach();
    // A payment label on the frame itself asks first; the frame is looked into once the person approves.
    if (reached.error) reached = reach({ approved: [reached.error.slice(reached.error.indexOf('['))] });
    return reached.frame.pays;
  };
  const payments = [
    { title: 'Secure payment input frame' },
    { 'aria-label': 'Pay now' },
    { name: 'paypal-buttons' },
    { src: 'https://checkout.example/session' },
    { src: 'https://shop.example/pay/42' },
  ];
  for (const attributes of payments) assert.equal(pays(attributes), true, JSON.stringify(attributes));
  const others = [
    {},
    { title: 'Display advert' },
    { src: 'https://player.example/embed?back=/checkout' },
    { src: 'data:text/html,<p>Checkout</p>' },
  ];
  for (const attributes of others) assert.equal(pays(attributes), false, JSON.stringify(attributes));
});

test('inside the frame of another site a secret field takes a click', (t) => {
  const { document, get, run } = domPage(t, '<input id="secret" type="password"><button id="pay">Pay now</button>');
  const point = { x: 1, y: 1 };
  document.elementFromPoint = () => get('secret');
  assert.deepEqual(run('coordinate-point', { point }), { error: 'Complete this sensitive action manually.' });
  assert.deepEqual(run('coordinate-point', { point, framed: true }), point);
  document.elementFromPoint = () => get('pay');
  assert.match(run('coordinate-point', { point, framed: true }).error, /^approval-needed:/);
});

test('a point in a frame of another site is mapped through nested, scaled and unlisted frames', (t) => {
  const { document, get, run } = domPage(t, '<iframe id="outer"></iframe><div id="host"></div>');
  const outer = get('outer');
  const child = outer.contentDocument;
  child.body.innerHTML = '<iframe></iframe><iframe></iframe>';
  const inner = child.querySelectorAll('iframe')[1];
  Object.defineProperty(inner, 'contentDocument', { value: null });
  document.elementFromPoint = () => outer;
  child.elementFromPoint = () => inner;
  for (const el of [outer, document.body, document.documentElement]) el.style.transform = 'none';
  const point = { x: 41, y: 61 };
  const probe = () => run('coordinate-point', { point });
  assert.deepEqual(probe().frame.path, [0, 1]);

  // A frame shown at twice its layout size maps back to its own viewport.
  inner.getBoundingClientRect = () => ({ left: 1, top: 1, width: 200, height: 100 });
  Object.defineProperty(inner, 'offsetWidth', { value: 100 });
  Object.defineProperty(inner, 'offsetHeight', { value: 50 });
  outer.getBoundingClientRect = () => ({ left: 0, top: 0 });
  assert.deepEqual(probe().frame.point, { x: 20, y: 30 });

  const root = get('host').attachShadow({ mode: 'open' });
  root.innerHTML = '<iframe></iframe>';
  const shadowed = root.querySelector('iframe');
  Object.defineProperty(shadowed, 'contentDocument', { value: null });
  Object.defineProperty(shadowed, 'contentWindow', { value: { parent: document.defaultView } });
  document.elementFromPoint = () => shadowed;
  assert.equal(probe().frame.path, null, 'a frame its parent does not list has no path');

  root.innerHTML = '<iframe></iframe>';
  const detached = root.querySelector('iframe');
  Object.defineProperty(detached, 'contentDocument', { value: null });
  Object.defineProperty(detached, 'contentWindow', { value: null });
  document.elementFromPoint = () => detached;
  assert.equal(probe().frame.path, null, 'a frame without a window has no path');
});

test('page probes skip the indicator host and everything below it', (t) => {
  const { get, run, snapshot } = domPage(
    t,
    '<button>Page control</button><div id="indicator"><button>AINSEP is working here</button></div>',
  );
  globals(t, { __ainsepAgentGlow: { host: get('indicator') } });
  const result = snapshot();
  assert.deepEqual(
    result.elements.map(({ label }) => label),
    ['Page control'],
  );
  assert.equal(result.text, 'Page control');
  assert.deepEqual(run('read-find', { query: 'AINSEP is working here' }).matches, []);
});

test('snapshot labels honor ARIA references and native labels while masking sensitive fields', (t) => {
  const { get, run, snapshot } = domPage(
    t,
    `
    <span id="public-name" hidden>Referenced details</span>
    <button id="named" aria-labelledby="missing public-name">Fallback</button>
    <label for="search">Search <span hidden>Hidden text</span><span id="draft" contenteditable="true">Draft</span></label>
    <input id="search">
    <label for="verification" hidden>Verification code</label><input id="verification" aria-label="Verify details">
    <input type="button" value="Show summary">
    <svg><text>Graphic label</text></svg>
  `,
  );
  // jsdom omits isContentEditable, so mark the draft editable to exercise text exclusion.
  Object.defineProperty(get('draft'), 'isContentEditable', { value: true });
  const { elements, text } = snapshot();
  assert.deepEqual(
    elements.map(({ label, manual }) => [label, manual]),
    [
      ['Referenced details', false],
      ['textbox', false],
      ['Search', false],
      ['Sensitive field', true],
      ['Show summary', false],
    ],
    'uses referenced, rendered native, and input captions while redacting a field with a sensitive native label',
  );
  assert.ok(!text.includes('Draft'), 'omits editable text from the page excerpt');
  assert.ok(text.includes('Graphic label'), 'reads visible SVG text without requiring an HTML shadow-root API');
  const sensitive = elements[3].ref;
  assert.deepEqual(
    run('read-ref', { ref: sensitive }),
    { tag: 'input', role: 'textbox', label: 'Sensitive field', disabled: false, manual: true },
    'a sensitive ref does not expose public state',
  );
  assert.deepEqual(
    run('inspect', { ref: sensitive, action: 'click' }),
    { error: 'Complete this sensitive action manually.' },
    'the native label also enforces the manual-action guard',
  );
  Object.defineProperty(get('named'), 'getRootNode', { value: undefined });
  assert.equal(snapshot().elements[0].label, 'Referenced details', 'falls back to the document for ID resolution');
  get('named').hidden = true;
  assert.deepEqual(run('read-find', { query: 'Referenced details' }).matches, [], 'search skips hidden references');
  get('search').setAttribute('aria-label', 'Renamed search');
  assert.deepEqual(
    run('read-find', { query: 'Renamed search' }).matches,
    [],
    'search skips a stale reference signature',
  );
  assert.deepEqual(run('read-find', { query: 'Verify details' }).matches, [], 'search omits sensitive references');
  assert.deepEqual(
    run('read-ref', { ref: elements[0].ref }),
    { error: 'The element is no longer visible. Take a fresh snapshot.' },
    'a hidden reference cannot be read',
  );
});

test('accessible labels stop at the node and character budgets', (t) => {
  const { get, snapshot } = domPage(
    t,
    '<button id="nodes" name="Fallback"></button><span id="text"></span><button aria-labelledby="text"></button>',
  );
  const many = get('nodes');
  many.append(...Array.from({ length: 5_000 }, () => many.ownerDocument.createComment('')), 'Past the node budget');
  const long = get('text');
  long.append('a'.repeat(2_000), ' API key');
  assert.deepEqual(
    snapshot().elements.map(({ label, manual }) => [label, manual]),
    [
      ['Fallback', false],
      ['a'.repeat(160), false],
    ],
    'stops both label scans while preserving the short fallback and clipping the long referenced label',
  );
});

test('snapshots, tree reads and ref reads mark required fields without tying a reference to that state', (t) => {
  const { get, run, snapshot } = domPage(
    t,
    `
    <input id="name" aria-label="Name" required>
    <select aria-label="Plan" required><option>Basic</option></select>
    <div role="textbox" tabindex="0" aria-label="Notes" aria-required="true"></div>
    <input aria-label="Company">
    <input aria-label="Contradicting" required aria-required="false">
    <div role="textbox" tabindex="0" aria-label="Optional" aria-required="false"></div>
    <input type="password" required>
  `,
  );
  const { elements } = snapshot();
  const expected = [
    ['Name', true],
    ['Plan', true],
    ['Notes', true],
    ['Company', undefined],
    ['Contradicting', true],
    ['Optional', undefined],
    ['Sensitive field', true],
  ];
  assert.deepEqual(
    elements.map(({ label, required }) => [label, required]),
    expected,
    'the native attribute wins over a contradicting ARIA attribute',
  );
  const { tree } = run('read-tree', { snapshotId: 'tree', budget: 10_000, filter: 'interactive' });
  assert.deepEqual(
    tree.map(({ state }) => state?.required),
    expected.map(([, required]) => required),
    'a tree read marks the same fields as a snapshot',
  );
  const required = (index) => run('read-ref', { ref: elements[index].ref }).required;
  assert.deepEqual([required(0), required(3), required(4), required(5)], [true, false, true, false]);
  get('name').required = false;
  assert.equal(required(0), false, 'a reference still works after the page stops requiring its field');
});

test('snapshot and ref reads report ARIA check states, native radios, and selected options', (t) => {
  const { run, snapshot } = domPage(
    t,
    `
    <div role="checkbox" aria-label="First" aria-checked="true"></div>
    <div role="switch" aria-label="Second" aria-checked="false"></div>
    <div role="menuitemcheckbox" aria-label="Third" aria-checked="mixed"></div>
    <div role="checkbox" aria-label="Fourth"></div>
    <input type="radio" aria-label="Fifth" checked>
    <select><option selected>One</option><option disabled>Two</option></select>
    <select size="2">
      <option role="option" aria-label="One" selected>One</option>
      <option>Two</option>
    </select>
  `,
  );
  const { elements } = snapshot();
  assert.deepEqual(
    elements.map(({ label, checked }) => [label, checked]),
    [
      ['First', true],
      ['Second', false],
      ['Third', 'mixed'],
      ['Fourth', undefined],
      ['Fifth', true],
      ['combobox', undefined],
      ['listbox', undefined],
      ['One', undefined],
    ],
    'reports ARIA and native check states, select fallback labels, and the visible option label',
  );
  assert.deepEqual(elements[5].options, ['One'], 'omits disabled options from the select summary');
  assert.equal(run('read-ref', { ref: elements[7].ref }).selected, true, 'reports the live native option selection');
  assert.deepEqual(
    run('inspect', { ref: elements[3].ref, action: 'check', checked: true }),
    { error: 'Choose a checkbox or switch with an observable checked state.' },
    'rejects an action on an ARIA checkbox without a reported state',
  );
  assert.deepEqual(
    run('inspect', { ref: elements[5].ref, action: 'select', label: 'Three' }),
    { error: 'Choose a unique option from a single-choice dropdown.' },
    'rejects an option that the dropdown does not have',
  );
  assert.deepEqual(
    run('inspect', { ref: elements[5].ref, action: 'select', date: '2026-08-12' }),
    { error: 'Choose a date field or a calendar.' },
    'rejects a date for a native dropdown',
  );
});

test('ref reads suppress unsupported link destinations and submit controls honor form action overrides', (t) => {
  const { get, run, snapshot } = domPage(
    t,
    `
    <a href="https://other.test/reports">External</a>
    <a href="blob:https://fixture.test/example">Local blob</a>
    <form action="/save"><button id="submit" type="submit" formaction="https://other.test/submit">Save</button></form>
    <form action="https://other.test/login"><input type="password"><button type="submit">Sign in</button></form>
  `,
  );
  const submit = get('submit');
  // jsdom omits formAction, so reflect the override attribute for the destination check.
  Object.defineProperty(submit, 'formAction', { value: submit.getAttribute('formaction') });
  const [external, blob, save, , login] = snapshot().elements;
  for (const link of [external, blob]) {
    assert.equal(run('read-ref', { ref: link.ref }).href, undefined, `suppresses the path for ${link.label}`);
  }
  assert.equal(run('inspect', { ref: external.ref, action: 'click' }).label, 'External');
  assert.equal(run('inspect', { ref: save.ref, action: 'click' }).label, 'Save');
  assert.equal(run('inspect', { ref: blob.ref, action: 'click' }).label, 'Local blob', 'allow a non-web link');
  assert.equal(
    run('inspect', { ref: login.ref, action: 'click' }).error,
    undefined,
    'a sign-in button stays clickable',
  );
});

test('structured extraction uses referenced headings and table captions and pages rows by part', (t) => {
  const long = 'a'.repeat(500);
  const cell = 'x'.repeat(500);
  const { run } = domPage(
    t,
    `
    <span id="heading-label">Referenced heading</span><h2 aria-labelledby="heading-label">Fallback heading</h2>
    <h2>${long}</h2><a href="/${long}">${long}</a>
    <table hidden><caption>Inventory</caption></table>
    <table></table>
    <span id="table-label">Different table</span><table aria-labelledby="table-label"></table>
    <table><caption>Inventory</caption><tbody>${`<tr>${`<td>${cell}</td>`.repeat(9)}</tr>`.repeat(12)}</tbody></table>
  `,
  );
  const rows = { name: 'rows', kind: 'table', match: 'inventory' };
  const row = Array(9).fill(cell);
  assert.deepEqual(
    run('extract', { fields: [rows] }),
    {
      fields: { rows: Array(7).fill(row) },
      omitted: ['rows'],
      omissions: { rows: [{ reason: 'limit', count: 5, next: 7 }] },
    },
    'skips hidden and nonmatching tables and returns whole rows until the reply is full',
  );
  assert.deepEqual(run('extract', { fields: [{ ...rows, start: 7 }] }), {
    fields: { rows: Array(5).fill(row) },
    omitted: [],
  });
  const fields = [
    { name: 'sections', kind: 'headings' },
    { name: 'links', kind: 'links' },
  ];
  assert.deepEqual(run('extract', { fields }), {
    fields: {
      sections: [
        { text: 'Referenced heading', level: 2 },
        { text: long, level: 2 },
      ],
      links: [{ text: long, path: `/${long}` }],
    },
    omitted: [],
  });
  const matched = { name: 'matched', kind: 'headings', match: 'referenced' };
  assert.deepEqual(run('extract', { fields: [matched] }), {
    fields: { matched: [{ text: 'Referenced heading', level: 2 }] },
    omitted: [],
  });
});

test('extraction cuts one very long name or cell and reports it', (t) => {
  const huge = 'y'.repeat(100_001);
  const shown = 'y'.repeat(100_000);
  const { run } = domPage(
    t,
    `<h2>${huge}</h2><a href="/a">${huge}</a><table><tbody><tr><td>${huge}</td></tr></tbody></table>`,
  );
  const fields = [
    { name: 'sections', kind: 'headings' },
    { name: 'links', kind: 'links' },
    { name: 'rows', kind: 'table' },
  ];
  const cut = [{ reason: 'truncated', count: 1 }];
  assert.deepEqual(run('extract', { fields }), {
    fields: { sections: [{ text: shown, level: 2 }], links: [{ text: shown, path: '/a' }], rows: [[shown]] },
    omitted: ['sections', 'links', 'rows'],
    omissions: { sections: cut, links: cut, rows: cut },
  });
});

test('a long paragraph is returned in parts that join back to the same text', (t) => {
  const words = 'word '.repeat(2000).trim();
  const { run } = domPage(t, `<p>${words}</p><p>${'x'.repeat(9000)}</p>`);
  const { fields, omitted } = run('extract', { fields: [{ name: 'report', kind: 'text' }] });
  const unbroken = [4000, 4000, 1000].map((length) => 'x'.repeat(length)).join(' ');
  assert.equal(fields.report, `${words} ${unbroken}`);
  assert.deepEqual(omitted, []);
});

const orders = `
  <section id="open">
    <article class="order"><h3>Desk</h3><p class="total">$1,<b>234.50</b></p><time datetime="2026-03-05">5 March</time>
      <label><input type="checkbox" checked> Paid</label><a href="/orders/1?view=full">Details</a><em>Fragile</em>
      <span class="card">4111 1111 <b>1111 1111</b></span></article>
    <article class="order"><h3>Lamp</h3><p class="total">On request</p><p class="total">$9</p>
      <label><input type="checkbox"> Paid</label><a href="https://other.example/2">Details</a>
      <span class="card">Invoice</span><input class="card" name="card number" value="private"></article>
    <article class="order" hidden><h3>Draft</h3></article>
    <iframe></iframe><iframe hidden></iframe>
  </section>
  <section id="closed"><article class="order"><h3>Chair</h3><time hidden>2026-01-01</time></article></section>`;

function readRecords(page, request) {
  const { fields, omitted, omissions, error } = page.run('extract', {
    fields: [{ name: 'rows', kind: 'records', ...request }],
  });
  return error ? { error } : { rows: fields.rows, omitted, omissions: omissions.rows };
}

test('records give typed values for one of two similar sections and report what was left out', (t) => {
  const page = domPage(t, orders);
  const columns = [
    { name: 'title', selector: 'h3' },
    { name: 'total', selector: '.total', type: 'number' },
    { name: 'due', selector: 'time', type: 'date' },
    { name: 'paid', selector: 'input[type=checkbox]', type: 'boolean' },
    { name: 'link', selector: 'a', type: 'link' },
    { name: 'note', selector: 'em', optional: true },
    { name: 'card', selector: '.card' },
  ];
  const opened = readRecords(page, { within: '#open', item: '.order', columns });
  assert.deepEqual(opened, {
    rows: [
      {
        title: 'Desk',
        total: 1234.5,
        due: '2026-03-05',
        paid: true,
        link: `${origin}/orders/1?view=full`,
        note: 'Fragile',
        card: '[masked]',
      },
      {
        title: 'Lamp',
        total: null,
        due: null,
        paid: false,
        link: 'https://other.example/2',
        note: null,
        card: 'Invoice',
      },
    ],
    omitted: [],
    omissions: [
      { reason: 'hidden', count: 1 },
      { reason: 'embedded-frame', count: 1 },
      { column: 'card', reason: 'sensitive', records: [0] },
      { column: 'total', reason: 'type', text: 'On request', records: [1] },
      { column: 'due', reason: 'missing', records: [1] },
      { column: 'card', reason: 'first-of-several', records: [1] },
    ],
  });
  const closed = readRecords(page, { within: '#closed', item: '.order', columns: columns.slice(0, 3) });
  assert.deepEqual(closed.rows, [{ title: 'Chair', total: null, due: null }]);
  assert.deepEqual(closed.omissions, [
    { column: 'total', reason: 'missing', records: [0] },
    { column: 'due', reason: 'hidden', records: [0] },
  ]);
  const filtered = readRecords(page, {
    item: '.order',
    match: 'INVOICE',
    columns: [{ name: 'title', selector: 'h3' }],
  });
  assert.deepEqual(filtered.rows, [{ title: 'Lamp' }], 'the filter reads the text of the whole record');
});

test('records refuse an unclear section or an invalid selector and accept an empty list', (t) => {
  const page = domPage(t, orders);
  const columns = [{ name: 'title', selector: 'h3' }];
  const item = '.order';
  const unclear = (count) => ({
    error: `rows: The within selector matched ${count} visible elements. Choose one section.`,
  });
  assert.deepEqual(readRecords(page, { within: 'section', item, columns }), unclear(2));
  assert.deepEqual(readRecords(page, { within: '#missing', item, columns }), unclear(0));
  for (const request of [
    { item: '[', columns },
    { item, within: '[', columns },
    { item, columns: [{ name: 'title', selector: '[' }] },
  ]) {
    assert.deepEqual(readRecords(page, request), { error: 'rows: Invalid CSS selector.' });
  }
  assert.deepEqual(readRecords(page, { item: '.missing', columns }).rows, []);
});

test('record types convert only text with one clear reading', (t) => {
  const samples = {
    number: [
      ['$1,234.50', 1234.5],
      ['-€5', -5],
      ['EUR 12', 12],
      ['+7 USD', 7],
      ['\u22123', -3],
      ['12.5%', 12.5],
      ['0.125', 0.125],
      ['1.234', null],
      ['1.234,50', null],
      ['5k', null],
      ['3 of 4', null],
    ],
    boolean: [
      ['Yes', true],
      ['false', false],
      ['constructor', null],
      ['<i role="switch" aria-checked="true">On</i>', true],
    ],
    date: [
      ['2026-03-05', '2026-03-05'],
      ['2026-03-05T10:20Z', '2026-03-05T10:20Z'],
      ['03/05/2026', null],
      ['2026-13-45', null],
    ],
    link: [['No link', null]],
  };
  const lists = Object.entries(samples).map(
    ([type, rows]) => `<ul id="${type}">${rows.map(([text]) => `<li>${text}</li>`).join('')}</ul>`,
  );
  const page = domPage(t, lists.join(''));
  for (const [type, rows] of Object.entries(samples)) {
    const column = { name: 'value', type };
    const read = readRecords(page, {
      within: `#${type}`,
      item: type === 'boolean' ? 'li, i' : 'li',
      columns: [column],
    });
    const values = read.rows.map(({ value }) => value);
    const expected = rows.map(([, value]) => value);
    // The switch is a record inside the last list item, whose own text is not a yes or no.
    if (type === 'boolean') expected.splice(-1, 0, null);
    assert.deepEqual(values, expected, type);
  }
});

test('records join inline text, name icons, withhold secrets and keep nested records apart', (t) => {
  const page = domPage(
    t,
    `<ul><li class="row"><b>Nor</b>th<div>East</div>West<br>End
      <ul><li class="row"><i role="img" aria-label="4 stars"></i><span id="cvv">123</span></li></ul></li></ul>
      <li class="row" id="flat" style="display: contents"><i></i></li>
      <li class="row"><p id="host"></p><p id="sealed"></p><p id="secret">Hidden key <i>7</i></p></li>`,
  );
  const open = page.get('host').attachShadow({ mode: 'open' });
  open.innerHTML = '<i>Shadow value</i>';
  const sealed = page.get('sealed').attachShadow({ mode: 'closed' });
  sealed.innerHTML = '<i>Sealed value</i>';
  page.closedRoots.set(page.get('sealed'), sealed);
  page.get('flat').getClientRects = () => [];
  const columns = [
    { name: 'all' },
    { name: 'icon', selector: 'i' },
    { name: 'size', selector: '#cvv', type: 'number', optional: true },
  ];
  const { rows, omissions } = readRecords(page, { item: '.row', columns });
  assert.deepEqual(rows, [
    { all: 'North East West End', icon: null, size: null },
    { all: null, icon: '4 stars', size: null },
    { all: null, icon: null, size: null },
    { all: 'Shadow value Sealed value', icon: 'Shadow value', size: null },
  ]);
  assert.deepEqual(omissions, [
    // The first record's own text also leaves out the private value of the record inside it.
    { column: 'all', reason: 'sensitive', records: [0, 1, 3] },
    { column: 'icon', reason: 'missing', records: [0, 2] },
    { column: 'size', reason: 'sensitive', records: [1] },
    { column: 'all', reason: 'missing', records: [2] },
    { column: 'icon', reason: 'first-of-several', records: [3] },
  ]);
  const secret = readRecords(page, { item: '#secret i', columns: [{ name: 'all' }] });
  assert.deepEqual(secret.rows, [{ all: null }], 'a value inside a sensitive element stays private');
});

test('record text splits where the page shows a new line, whatever the element is', (t) => {
  const page = domPage(
    t,
    `<ul><li><span style="display: block">Two</span>lines</li>
      <li>One<div style="display: inline">word</div></li>
      <li>$<b>1</b>,<b>250</b></li></ul>`,
  );
  const columns = [{ name: 'text' }, { name: 'number', type: 'number', optional: true }];
  assert.deepEqual(readRecords(page, { item: 'li', columns }).rows, [
    { text: 'Two lines', number: null },
    { text: 'Oneword', number: null },
    { text: '$1,250', number: 1250 },
  ]);
});

test('a long record list continues from the reported position and always advances', (t) => {
  const total = 30;
  const long = 'x'.repeat(2100);
  const page = domPage(t, `<ol>${`<li>${long}</li>`.repeat(total)}</ol><p>${long}</p><b>${'z'.repeat(100_001)}</b>`);
  const request = { item: 'li', columns: [{ name: 'text' }] };
  const first = readRecords(page, request);
  const count = first.rows.length;
  assert.ok(count > 1 && count < total);
  assert.equal(first.rows[0].text.length, 2100);
  assert.deepEqual(first.omitted, ['rows']);
  assert.deepEqual(first.omissions, [{ reason: 'limit', count: total - count, next: count }]);
  const rest = readRecords(page, { ...request, start: count });
  assert.equal(rest.rows.length, total - count);
  assert.deepEqual(rest.omitted, []);
  assert.deepEqual(readRecords(page, { ...request, start: total + 1 }).rows, []);
  const wide = Array.from({ length: 25 }, (_, index) => ({ name: `text${index}` }));
  const whole = readRecords(page, { item: 'p', columns: wide });
  assert.deepEqual(
    [whole.rows.length, whole.omitted, whole.omissions],
    [1, [], []],
    'a record that is larger than a whole reply still comes back',
  );
  const cut = readRecords(page, { item: 'b', columns: [{ name: 'text' }] });
  assert.equal(cut.rows[0].text.length, 100_000);
  assert.deepEqual(cut.omissions, [{ column: 'text', reason: 'truncated', records: [0] }]);
});

test('records do not take space from other fields', (t) => {
  const page = domPage(t, `<h1>${'a'.repeat(150)}</h1>${`<h2>${'b'.repeat(150)}</h2>`.repeat(9)}<p>Item</p>`);
  const headings = { name: 'headings', kind: 'headings' };
  const records = { name: 'rows', kind: 'records', item: 'p', columns: [{ name: 'text' }] };
  const alone = page.run('extract', { fields: [headings] });
  const both = page.run('extract', { fields: [headings, records] });
  assert.deepEqual(both.fields, { ...alone.fields, rows: [{ text: 'Item' }] });
  assert.deepEqual(both.omissions, { rows: [] });
  assert.equal('omissions' in alone, false);
});

test('local pointer hit testing descends open roots and stops on missing, repeated, or unrelated hits', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    '<div id="host" role="button" aria-label="Details"></div><div id="cover"></div>',
  );
  const host = get('host');
  const cover = get('cover');
  const root = host.attachShadow({ mode: 'open' });
  const container = document.createElement('section');
  const nested = document.createElement('span');
  container.append(nested);
  root.append(container);
  const [{ ref }] = snapshot().elements;
  const inspection = run('pointer-inspect', { action: 'hover', ref });
  const hover = (options) =>
    run('pointer-point', { action: 'hover', ref, signature: inspection.signature, ...options });
  let reveals = 0;
  document.elementFromPoint = () => null;
  // jsdom lacks scrollIntoView, so record the reveal call and check its scroll options.
  host.scrollIntoView = (options) => {
    assert.deepEqual(
      options,
      { block: 'nearest', inline: 'nearest', behavior: 'instant' },
      'pointer reveal scrolls only enough to show the target',
    );
    reveals++;
  };
  // jsdom lacks elementFromPoint, so supply hits on the host and inside its shadow root.
  document.elementFromPoint = () => host;
  root.elementFromPoint = () => nested;
  assert.deepEqual(
    hover({ reveal: true }),
    { x: 5, y: 5 },
    'uses the internal hit linked to the host by composed ancestry',
  );
  assert.equal(reveals, 1, 'reveal requests one scroll');
  for (const hit of [null, host, cover]) {
    root.elementFromPoint = () => hit;
    assert.deepEqual(
      hover(),
      { error: 'The pointer would enter a frame or control without a verified target.' },
      'keeps the boundary when a root provides no new composed descendant',
    );
  }
  document.elementFromPoint = () => cover;
  assert.match(hover().error, /covered, out of view/, 'rejects a hit outside the target ancestry');
  assert.match(
    hover({ signature: 'stale' }).error,
    /target changed/,
    'rejects a point whose inspected signature is stale',
  );
  assert.match(hover({ ref: 'missing' }).error, /no longer available/, 'rejects a point with an unavailable reference');
  // jsdom does no layout, so place the host beyond the fixture viewport to exercise offscreen rejection.
  host.getBoundingClientRect = () => ({ left: 110, right: 120, top: 1, bottom: 9 });
  document.elementFromPoint = () => assert.fail('offscreen targets must be rejected before hit testing');
  assert.match(hover().error, /covered, out of view/, 'an offscreen target has no viewport center');
});

test('pointer inspection refuses closed roots, private controls, and labels that activate another control', (t) => {
  const { closedRoots, document, get, run, snapshot } = domPage(
    t,
    `
    <div id="closed" role="button" aria-label="Container"></div>
    <button disabled>Unavailable</button><input type="password">
    <form><input type="password"><button type="submit">Sign in</button></form>
    <label id="label" aria-label="Toggle preference" for="choice">Preference</label><input id="choice" type="checkbox">
  `,
  );
  const host = get('closed');
  const root = host.attachShadow({ mode: 'closed' });
  const privateButton = document.createElement('button');
  privateButton.textContent = 'Private caption';
  root.append(privateButton);
  closedRoots.set(host, root);
  const { elements, text } = snapshot();
  assert.equal(elements.length, 8, 'includes the control inside the closed shadow root');
  assert.ok(text.includes('Private caption'), 'reads prose inside the closed shadow root');
  const [closed, , disabled, firstPassword, , submit, label] = elements;
  assert.deepEqual(
    run('pointer-inspect', { ref: closed.ref, action: 'hover' }),
    { error: 'Select a specific control instead of its frame or container.' },
    'requires a more specific target than a closed shadow host',
  );
  assert.equal(run('pointer-inspect', { ref: submit.ref, action: 'hover' }).error, undefined, 'signs in');
  for (const { ref, label } of [disabled, firstPassword]) {
    assert.deepEqual(
      run('pointer-inspect', { ref, action: 'hover' }),
      { error: 'This pointer target requires manual interaction.' },
      `blocks a non-click pointer gesture for ${label}`,
    );
  }
  const request = { ref: label.ref, action: 'click' };
  const { signature } = run('pointer-inspect', request);
  // jsdom lacks elementFromPoint, so report a hit on the label that would activate the input.
  document.elementFromPoint = () => get('label');
  assert.deepEqual(
    run('pointer-point', { ...request, signature }),
    { error: 'The pointer would activate a different control. Select that control from the snapshot.' },
    'does not click a label that would activate its associated input',
  );
});

test('native key verification checks the inspected signature and viewport before focusing', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    '<input id="outside" aria-label="Outside"><form><button type="reset">Reset</button><input id="inside"></form>',
  );
  const [outside, , inside] = snapshot().elements;
  const request = { ref: outside.ref, native: true, action: 'press', key: 'Enter' };
  const { signature } = run('inspect', request);
  assert.equal(typeof signature, 'string', 'allows Enter on a field without an enclosing form');
  assert.equal(
    run('inspect', { ...request, key: 'Tab' }).signature,
    signature,
    'allows a native navigation key without checking for form submission',
  );
  assert.equal(
    typeof run('inspect', { ...request, ref: inside.ref }).signature,
    'string',
    'allows Enter in a same-origin form with a reset button but no submit control',
  );
  assert.deepEqual(
    run('key-focus', { ...request, signature: 'stale' }),
    { error: 'The key target changed. Take a fresh snapshot.' },
    'a stale inspection cannot focus the target',
  );
  // jsdom lacks elementFromPoint, so report a hit on the wrong input to exercise the focus guard.
  document.elementFromPoint = () => get('inside');
  assert.deepEqual(
    run('key-focus', { ...request, signature }),
    { error: 'The key target is covered or out of view.' },
    'checks the live hit before moving focus',
  );
  assert.notEqual(document.activeElement, get('outside'), 'failed key verification leaves focus untouched');
});

test('click actions check live signatures and report observed page changes', (t) => {
  const { document, get, run, snapshot } = domPage(t, '<button id="details">Details</button><div id="cover"></div>');
  const button = get('details');
  const [{ ref }] = snapshot().elements;
  const request = { ref, action: 'click' };
  const { signature } = run('inspect', request);
  let clicks = 0;
  button.addEventListener('click', () => {
    clicks++;
    if (clicks === 2) document.title = 'Updated title';
  });
  assert.deepEqual(
    run('act', { ...request, signature: 'stale' }),
    { error: 'The target changed. Take a fresh snapshot.' },
    'rejects an action that no longer matches its inspection',
  );
  // jsdom lacks elementFromPoint, so supply hits for both the covered and exposed button.
  document.elementFromPoint = () => get('cover');
  assert.deepEqual(
    run('act', { ...request, signature }),
    { error: 'The element is covered or out of view.' },
    'does not dispatch when the live hit test fails',
  );
  assert.equal(clicks, 0, 'failed checks leave the control untouched');
  document.elementFromPoint = () => button;
  assert.deepEqual(
    run('act', { ...request, signature }),
    { dispatched: true, observed: 'No immediate page change was observed.' },
    'reports a click with no observed change',
  );
  assert.deepEqual(
    run('act', { ...request, signature }),
    { dispatched: true, observed: 'Page text, title, URL or control state changed.' },
    'reports the title changed by the next click',
  );
  assert.equal(clicks, 2, 'each successful action dispatches one click');
});

test('clicking a text field focuses it before the click, and clicking a button leaves focus alone', (t) => {
  const { document, get, run, snapshot } = domPage(t, '<input id="name" aria-label="Name"><button id="go">Go</button>');
  const [field, button] = snapshot().elements;
  const focusedAtClick = [];
  document.addEventListener('click', () => focusedAtClick.push(document.activeElement.id));
  const click = (id, ref) => {
    // jsdom lacks elementFromPoint, so report a hit on the clicked control.
    document.elementFromPoint = () => get(id);
    const request = { ref, action: 'click' };
    return run('act', { ...request, signature: run('inspect', request).signature });
  };
  assert.equal(click('name', field.ref).dispatched, true);
  assert.equal(click('go', button.ref).dispatched, true);
  assert.deepEqual(focusedAtClick, ['name', 'name']);
});

test('synthetic Space and Enter activate the supported controls after key events', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    '<button id="button">Details</button><input id="choice" type="checkbox" aria-label="Choice"><a id="link" href="/more">More</a>',
  );
  const controls = snapshot().elements;
  const eventTypes = ['keydown', 'keyup', 'click'];
  const cases = [
    { id: 'button', ref: controls[0].ref, key: 'Space', activates: true },
    { id: 'choice', ref: controls[1].ref, key: 'Space', activates: true },
    { id: 'link', ref: controls[2].ref, key: 'Enter', activates: true },
    { id: 'link', ref: controls[2].ref, key: 'Space', activates: false },
    { id: 'button', ref: controls[0].ref, key: 'ArrowDown', activates: false },
  ];
  for (const { id, ref, key, activates } of cases) {
    const element = get(id);
    // jsdom lacks elementFromPoint, so let each target pass the hit check before key dispatch.
    document.elementFromPoint = () => element;
    const events = [];
    const record = (event) => {
      events.push([event.type, event.key]);
      if (event.type === 'click') event.preventDefault();
    };
    for (const type of eventTypes) element.addEventListener(type, record);
    const request = { ref, key, action: 'press' };
    const { signature } = run('inspect', request);
    assert.equal(run('act', { ...request, signature }).dispatched, true, `dispatches ${key} on ${id}`);
    const value = key === 'Space' ? ' ' : key;
    assert.deepEqual(
      events,
      [['keydown', value], ['keyup', value], ...(activates ? [['click', undefined]] : [])],
      `reports the DOM event order for ${key} on ${id}`,
    );
    for (const type of eventTypes) element.removeEventListener(type, record);
  }
});

test('typing uses native input and textarea setters and reports page changes after the input event', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    '<input id="input" value="Before"><textarea id="textarea">Before</textarea><div id="editable" contenteditable="true">Draft</div>',
  );
  const editable = get('editable');
  // jsdom omits isContentEditable, so mark the draft editable for value verification.
  Object.defineProperty(editable, 'isContentEditable', { value: true });
  const [input, textarea, draft] = snapshot().elements;
  assert.deepEqual(
    run('verify-ref', { ref: draft.ref, condition: 'value', value: 'Draft' }),
    { matched: true },
    'value verification reads a public editable text region',
  );

  const field = get('input');
  const area = get('textarea');
  let inputValue;
  field.addEventListener('input', () => {
    inputValue = field.value;
    field.value = 'Replaced by page';
  });
  // jsdom lacks elementFromPoint, so report the current field as the hit before typing.
  document.elementFromPoint = () => field;
  const typeInput = { ref: input.ref, action: 'type', text: 'After' };
  const inputInspection = run('inspect', typeInput);
  assert.deepEqual(
    run('act', { ...typeInput, signature: inputInspection.signature }),
    { dispatched: true, verified: false, observed: 'No matching field value was observed.' },
    'detects an input listener replacing the requested value',
  );
  assert.equal(inputValue, 'After', 'the native input value is set before dispatch');

  document.elementFromPoint = () => area;
  const typeArea = { ref: textarea.ref, action: 'type', text: 'Textarea update' };
  const areaInspection = run('inspect', typeArea);
  assert.deepEqual(
    run('act', { ...typeArea, signature: areaInspection.signature }),
    { dispatched: true, verified: true, observed: 'The field reflects the requested value.' },
    'writes a textarea through its native value setter',
  );
  assert.equal(area.value, 'Textarea update', 'the textarea retains the requested value');
  field.addEventListener('focus', () => field.setAttribute('aria-label', 'Changed field'));
  document.elementFromPoint = () => field;
  assert.deepEqual(
    run('act', { ...typeInput, signature: inputInspection.signature }),
    { error: 'Focus moved or the field changed before input.' },
    'refuses to type if a focus handler changes the field identity',
  );
  assert.equal(field.value, 'Replaced by page', 'the failed focus check preserves the existing field value');
});

test('checkbox and select actions report if the requested state did not persist', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    `
    <input type="checkbox" id="checkbox" aria-label="Option">
    <select id="select"><option>First</option><option>Second</option></select>
  `,
  );
  const [checkbox, select] = snapshot().elements;
  const control = get('checkbox');
  // jsdom lacks elementFromPoint, so report the control being checked or selected as the hit.
  document.elementFromPoint = () => control;
  const check = { ref: checkbox.ref, action: 'check', checked: true };
  const inspected = run('inspect', check);
  control.addEventListener(
    'click',
    (event) => {
      event.preventDefault();
      control.remove();
    },
    { once: true },
  );
  assert.deepEqual(
    run('act', { ...check, signature: inspected.signature }),
    { dispatched: true, checked: null, observed: 'The click ran. Check the page before trying another change.' },
    'cannot verify the checked state of a control removed during the click',
  );

  const menu = get('select');
  document.elementFromPoint = () => menu;
  menu.addEventListener('change', () => {
    menu.selectedIndex = 0;
  });
  const choose = { ref: select.ref, action: 'select', label: 'Second' };
  const selection = run('inspect', choose);
  assert.deepEqual(
    run('act', { ...choose, signature: selection.signature }),
    { dispatched: true, verified: false, observed: 'Selection changed after input.' },
    'detects a listener undoing the option selection',
  );
});

const regions = `
  <select id="regions" multiple aria-label="Regions">
    <option value="n" selected>North</option><option value="s">South</option><option value="e">East</option>
    <option value="w1">West</option><option value="w2">West</option><option value="x" disabled>Closed</option>
  </select>
  <select id="plan" aria-label="Plan"><option value="a">Basic</option><option value="b">Plus</option></select>
  <input id="note" aria-label="Note">`;

function regionPage(t) {
  const { document, get, run, snapshot } = domPage(t, regions);
  const { elements } = snapshot();
  const refs = Object.fromEntries(elements.map(({ label, ref }) => [label, ref]));
  const inspect = (label, args) => run('inspect', { ref: refs[label], action: 'select', ...args });
  const select = (label, args) => {
    document.elementFromPoint = () => get(label.toLowerCase());
    const { signature } = inspect(label, args);
    return run('act', { ref: refs[label], action: 'select', ...args, signature });
  };
  const values = (id) => Array.from(get(id).selectedOptions, ({ value }) => value);
  return { get, run, inspect, select, values };
}

test('selecting several options replaces the whole set and reports it after input and change', (t) => {
  const { get, select, values } = regionPage(t);
  const events = [];
  for (const type of ['input', 'change'])
    get('regions').addEventListener(type, () => events.push([type, values('regions')]));
  assert.deepEqual(select('Regions', { labels: ['South', 'e', 'South'] }), {
    dispatched: true,
    verified: true,
    selected: ['South', 'East'],
    observed: 'The requested options are selected.',
  });
  assert.deepEqual(events, [
    ['input', ['s', 'e']],
    ['change', ['s', 'e']],
  ]);
  assert.deepEqual(
    select('Regions', { labels: ['w1', 'w2'] }).selected,
    ['West', 'West'],
    'values tell equal labels apart',
  );
  assert.deepEqual(select('Regions', { labels: [] }).selected, [], 'an empty list clears the selection');
  assert.deepEqual(select('Plan', { labels: ['Plus'] }).selected, ['Plus'], 'one name also fits a dropdown');
});

test('a selection that the page changes or replaces is not reported as verified', (t) => {
  const { get, select } = regionPage(t);
  const list = get('regions');
  const drop = () => {
    list.options[1].selected = false;
  };
  list.addEventListener('change', drop);
  const changed = { dispatched: true, verified: false, observed: 'Selection changed after input.' };
  assert.deepEqual(select('Regions', { labels: ['North', 'South'] }), { ...changed, selected: ['North'] });
  list.removeEventListener('change', drop);
  const swap = () => {
    list.options[1].selected = false;
    list.options[2].selected = true;
  };
  list.addEventListener('change', swap);
  assert.deepEqual(select('Regions', { labels: ['North', 'South'] }), { ...changed, selected: ['North', 'East'] });
  list.removeEventListener('change', swap);
  list.addEventListener('change', () => list.replaceWith(list.cloneNode(true)));
  assert.deepEqual(select('Regions', { labels: ['North', 'South'] }), {
    dispatched: true,
    verified: false,
    observed: 'The page replaced this control. Take a fresh snapshot.',
  });
});

test('a choice that cannot be selected is named by its position before anything changes', (t) => {
  const { inspect, run, values } = regionPage(t);
  for (const [label, args, error] of [
    ['Regions', { labels: ['North', 'Closed'] }, 'Choice 2 is disabled.'],
    ['Regions', { labels: ['x'] }, 'Choice 1 is disabled.'],
    ['Regions', { labels: ['South', 'Unknown'] }, 'Choice 2 is not an option.'],
    ['Regions', { labels: ['West'] }, 'Choice 1 matches more than one option. Use its value.'],
    ['Regions', { label: 'South' }, 'This list takes several options. Pass them in labels.'],
    ['Plan', { labels: ['Basic', 'Plus'] }, 'This dropdown takes exactly one option.'],
    ['Plan', { labels: [] }, 'This dropdown takes exactly one option.'],
    ['Note', { labels: ['North'] }, 'Choose a dropdown or list.'],
  ]) {
    assert.deepEqual(inspect(label, args), { error });
  }
  assert.deepEqual(run('form-field', { label: 'Regions', value: ['South', 'x'] }), { error: 'Choice 2 is disabled.' });
  assert.match(run('form-field', { label: 'Note', value: ['South'] }).error, /writable field value/);
  assert.deepEqual(values('regions'), ['n'], 'a refused set leaves the earlier selection');
});

test('form fill sets several options from one field', (t) => {
  const { run, values } = regionPage(t);
  const fill = (label, value) => run('form-field', { label, value });
  assert.deepEqual(fill('Regions', ['s', 'East']), { dispatched: true, verified: true });
  assert.deepEqual(values('regions'), ['s', 'e']);
  assert.deepEqual(
    fill('Regions', 'North'),
    { dispatched: true, verified: true },
    'one value still selects one option',
  );
  assert.deepEqual(values('regions'), ['n']);
  assert.deepEqual(fill('Plan', ['Plus']), { dispatched: true, verified: true });
  assert.deepEqual(values('plan'), ['b']);
});

test('form fill matches a long label and distinguishes controls that share its prefix', (t) => {
  const label = 'Long visible form label '.repeat(20).trim();
  const value = 'Extended input '.repeat(200);
  const { get, run } = domPage(
    t,
    `
    <label>${label}<input id="target"></label>
    <label>${label} extension<input id="other"></label>
  `,
  );
  assert.deepEqual(run('form-field', { label, value }), { dispatched: true, verified: true });
  assert.equal(get('target').value, value);
  assert.equal(get('other').value, '');
});

test('CSS selectors use native matching, redact sensitive descriptions and register one pinned ref', (t) => {
  const { run } = domPage(t, '<button id="go">Go</button><input type="password" aria-label="Secret">');
  const select = (selector) => run('select-elements', { selector, matchRef: 'selector:1' });
  assert.deepEqual(select('['), { invalid: true });
  assert.deepEqual(select('#unknown'), { matches: [] });
  assert.deepEqual(select('button, input'), {
    matches: [
      { tag: 'button', label: 'Go' },
      { tag: 'input', label: 'Sensitive field' },
    ],
  });
  assert.deepEqual(select('#go'), { matches: [{ tag: 'button', label: 'Go', ref: 'selector:1' }] });
  assert.equal(run('inspect', { ref: 'selector:1', action: 'click' }).label, 'Go');
});

test('a CSS selector names an ordinary control by its caption and keeps secret and private content masked', (t) => {
  const { run } = domPage(
    t,
    `
    <label><input type="radio" name="size" value="medium"> Medium</label>
    <textarea aria-label="Comments">Typed by the user</textarea>
    <textarea name="notes">Typed by the user</textarea>
    <input type="password" aria-label="Password">
    <input autocomplete="cc-number" aria-label="Number">
    <label>Secret code <input id="code"></label>
    <div contenteditable="true"><img alt="Pasted by the user"></div>
  `,
  );
  const select = (selector) => run('select-elements', { selector }).matches.map(({ label }) => label);
  assert.deepEqual(select('input[name=size][value=medium]'), ['Medium']);
  assert.deepEqual(select('textarea'), ['Comments', 'notes']);
  const masked = 'Sensitive field';
  assert.deepEqual(select('input[type=password], input[autocomplete], #code, img'), [masked, masked, masked, masked]);
});

test('embedded screenshot geometry uses the normal masked-element selection guard', (t) => {
  const { run } = domPage(t, '<button id="go">Go</button><input id="secret" type="password">');
  const select = (selector) => run('select-elements', { selector, matchRef: 'selector:1' });
  const capture = () => run('embedded-capture-selection', { elementRef: 'selector:1' });
  select('#go');
  assert.deepEqual(capture().selection, { x: 1, y: 1, width: 8, height: 8 });
  select('#secret');
  assert.match(capture().error, /outside a masked region/);
  visualViewport.scale = 2;
  assert.match(capture().error, /unzoomed viewport/);
  visualViewport.scale = 1;
  visualViewport.offsetLeft = 1;
  assert.match(capture().error, /unzoomed viewport/);
  visualViewport.offsetLeft = 0;
  visualViewport.offsetTop = 1;
  assert.match(capture().error, /unzoomed viewport/);
});

test('explicit screenshot masks cover current elements and keep the automatic masks', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    `
    <button id="public">Preview</button><input id="secret" type="password"><button>Other</button>
  `,
  );
  layout(document, [
    [get('public'), rect([20, 30, 28, 40])],
    [get('secret'), rect([44, 56, 60, 68])],
  ]);
  const { ref } = snapshot().elements[0];
  const mask = () => run('mask', { maskRefs: [ref] });
  assert.deepEqual(mask().rects, [
    [44, 56, 16, 12],
    [20, 30, 8, 10],
  ]);
  get('public').textContent = 'Changed';
  assert.match(mask().error, /element changed.*fresh snapshot/i);
  get('public').remove();
  assert.match(mask().error, /no longer visible.*fresh snapshot/i);
});

test('privileged element shadow access distinguishes closed and light DOM hosts', (t) => {
  const { get, run } = domPage(t, '<app-root id="light"></app-root><div id="closed"></div>');
  globalThis.chrome = undefined;
  get('light').openOrClosedShadowRoot = null;
  assert.equal(run('mask').rects.length, 0);
  get('closed').openOrClosedShadowRoot = get('closed').attachShadow({ mode: 'closed' });
  assert.equal(run('mask').rects.length, 0, 'a closed root is read, not covered');
  get('closed').openOrClosedShadowRoot.innerHTML = '<input type="password">';
  assert.equal(run('mask').rects.length, 1);
});

test('a mask covers secret fields and values, and leaves other fields and images visible', (t) => {
  const { document, get, run } = domPage(
    t,
    `
    <form name="password-form" id="form"><input id="email" value="person@example.test">
      <input id="password" type="password" value="hunter2"></form>
    <input id="card" value="4111 1111 1111 1111"><textarea id="note">Hello</textarea><textarea id="key"></textarea>
    <select id="team"><option>Design</option></select>
    <select id="tokens"><option label="sk-abcdefghijklmnop">key</option></select>
    <object id="chart" data="/chart.png"></object><object id="report" type="application/pdf" data="/report.pdf"></object>
    <embed id="logo" type="image/svg+xml" src="/logo"><embed id="movie" src="/movie.swf">
    <fencedframe id="ad"></fencedframe><iframe id="detached"></iframe>
  `,
  );
  get('key').value = 'sk-abcdefghijklmnop';
  // Removed again before the page closes, which closes every frame's window.
  Object.defineProperty(get('detached'), 'contentWindow', { value: null, configurable: true });
  const ids = [
    'form',
    'email',
    'password',
    'card',
    'note',
    'key',
    'team',
    'tokens',
    'chart',
    'report',
    'logo',
    'movie',
    'ad',
    'detached',
  ];
  layout(
    document,
    ids.map((id, at) => [get(id), rect([at * 5, 20, at * 5 + 4, 24])]),
  );
  assert.deepEqual(
    run('mask').rects.map(([x]) => ids[x / 5]),
    ['password', 'card', 'key', 'tokens', 'report', 'movie', 'ad', 'detached'],
  );
  delete get('detached').contentWindow;
});

function framePage(t, styles = {}) {
  const page = domPage(
    t,
    '<iframe id="plain"></iframe><iframe id="moved"></iframe><iframe id="scaled"></iframe><iframe id="shadowed"></iframe><iframe id="gone"></iframe>',
  );
  const { document, get } = page;
  const ids = ['plain', 'moved', 'scaled', 'shadowed'];
  const windows = ids.map((id) => {
    const content = { id };
    Object.defineProperty(get(id), 'contentWindow', { value: content });
    return content;
  });
  layout(
    document,
    ids.map((id, at) => [get(id), rect([at * 20, 10, at * 20 + 10, 40])]),
  );
  get('gone').getClientRects = () => [];
  const computed = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (element) => ({ ...computed(element), ...styles[element.id] });
  // The last frame stands for one in a shadow tree, which the window does not list.
  const frames = windows.slice(0, 3);
  const own = { length: frames.length, frames, addEventListener() {} };
  own.parent = { length: 2, frames: [{}, own] };
  globalThis.window = own;
  return { ...page, own };
}

test('a mask hands each frame with a document to the caller instead of covering it', (t) => {
  const { run } = framePage(t, {
    moved: { transform: 'matrix(1, 0, 0, 1, -5, 0)', paddingLeft: '2px', paddingTop: '3px' },
    scaled: { transform: 'matrix(2, 0, 0, 2, 0, 0)' },
  });
  const mask = run('mask');
  assert.deepEqual(mask.rects, []);
  assert.deepEqual(
    mask.frames.map(({ index, origin: at, whole }) => [index, at, whole]),
    [
      [0, [0, 10], [[0, 10, 10, 30]]],
      [1, [22, 13], [[20, 10, 10, 30]]],
      [2, null, [[40, 10, 10, 30]]],
      [-1, [60, 10], [[60, 10, 10, 30]]],
    ],
  );
  assert.equal(mask.index, undefined);
});

test('a frame that is turned, resized or zoomed has no place for its fields', (t) => {
  const { run } = framePage(t, { plain: { rotate: '5deg' }, moved: { scale: '2' }, scaled: { zoom: '2' } });
  assert.deepEqual(
    run('mask').frames.map(({ origin: at }) => at),
    [null, null, null, [60, 10]],
  );
});

test('a probe inside a frame says which of its parent frames it is', (t) => {
  const { run, own } = framePage(t);
  assert.equal(run('mask', { inFrame: true }).index, 1);
  own.parent.frames = [{}, {}];
  assert.equal(run('mask', { inFrame: true }).index, -1);
});

test('SVG activation can remove a labelled target and resolves animated link destinations', (t) => {
  const { get, document, run } = domPage(
    t,
    '<span id="label">Show</span><svg><a id="link" href="/about" role="button" aria-labelledby="label"></a></svg>',
  );
  const link = get('link');
  Object.defineProperty(link, 'href', { value: { baseVal: '/about' } });
  document.elementFromPoint = () => link;
  const [{ ref }] = run('select-elements', { selector: '#link', matchRef: 'svg:1' }).matches;
  const request = { ref, action: 'click' };
  const { signature } = run('inspect', request);
  assert.equal(JSON.parse(signature).destination, '/about');
  link.addEventListener('click', () => link.remove());
  assert.equal(run('act', { ...request, signature }).dispatched, true);
  assert.equal(link.isConnected, false);
});

test('opening a combobox during focus preserves the typing signature', (t) => {
  const { get, document, run, snapshot } = domPage(t, '<input id="search" aria-expanded="false">');
  const input = get('search');
  input.onfocus = () => input.setAttribute('aria-expanded', 'true');
  document.elementFromPoint = () => input;
  const [{ ref }] = snapshot().elements;
  const request = { ref, action: 'type', text: 'books' };
  const { signature } = run('inspect', request);
  assert.equal(run('act', { ...request, signature }).dispatched, true);
  assert.equal(input.value, 'books');
});

test('a selector result detached during enumeration is excluded from the composed read', (t) => {
  const { document, get, run } = domPage(t, '<button id="go" aria-labelledby="label" aria-label="Go">Go</button>');
  const detached = get('go');
  detached.remove();
  const find = document.querySelectorAll.bind(document);
  t.mock.method(document, 'querySelectorAll', (selector) => (selector === '#go' ? [detached] : find(selector)));
  assert.deepEqual(run('select-elements', { selector: '#go', matchRef: 'detached:1' }).matches, []);
});

test('keys that type nothing work on a password field, and Space stays with the person', (t) => {
  const { run, snapshot } = domPage(t, '<input type="password">');
  const [{ ref }] = snapshot().elements;
  for (const key of ['Enter', 'Tab', 'Escape', 'ArrowLeft', 'Home', 'Backspace', 'Delete']) {
    const inspected = run('inspect', { ref, action: 'press', key, native: true });
    assert.equal(typeof inspected.signature, 'string', key);
  }
  assert.deepEqual(run('inspect', { ref, action: 'press', key: 'Space' }), {
    error: 'Complete this sensitive action manually.',
  });
});

test('account and pin controls remain visible while credential fields stay manual', (t) => {
  const { snapshot, run } = domPage(
    t,
    `
    <section id="acc-panel"><div id="pin-board">Visible board
      <button id="acc-menu">Account settings</button><button aria-label="Pin tab">Pin</button>
      <input id="occ-filter" aria-label="Filter">
    </div></section>
    <input name="pin-code"><label for="code">Card PIN</label><input id="code">
    <input autocomplete="cc-number"><input name="billing-cc-exp"><input name="payment[cc-number]">
    <input type="password"><input name="cardCvv"><input name="cvc">
  `,
  );
  const { elements, text } = snapshot();
  assert.match(text, /Visible board/);
  assert.deepEqual(
    elements.slice(0, 3).map(({ label, manual }) => [label, manual]),
    [
      ['Account settings', false],
      ['Pin tab', false],
      ['Filter', false],
    ],
  );
  assert.equal(elements.length, 11);
  for (const { ref, manual, label } of elements.slice(3)) {
    assert.equal(manual, true);
    assert.equal(label, 'Sensitive field');
    assert.deepEqual(run('inspect', { ref, action: 'click' }), { error: 'Complete this sensitive action manually.' });
  }
});

test('a control named after a secret stays usable, and one displaying a key stays masked', (t) => {
  const { run, snapshot } = domPage(
    t,
    `
    <button id="reset-password">Reset password</button><a href="/keys">API keys</a>
    <input type="file" aria-label="API key file"><button aria-label="API key">sk1234abcd</button>
  `,
  );
  const { elements } = snapshot();
  assert.deepEqual(
    elements.map(({ label, manual }) => [label, manual]),
    [
      ['Reset password', false],
      ['API keys', false],
      ['API key file', false],
      ['Sensitive field', true],
    ],
  );
  for (const { ref } of elements) assert.equal(run('inspect', { ref, action: 'click' }).error, undefined);
});

function rect([left, top, right, bottom]) {
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

// jsdom does no layout or hit testing, so give elements boxes and report the first region that contains a point.
function layout(document, regions) {
  for (const [el, ...boxes] of regions) {
    el.getClientRects = () => boxes;
    el.getBoundingClientRect = () =>
      rect([
        Math.min(...boxes.map(({ left }) => left)),
        Math.min(...boxes.map(({ top }) => top)),
        Math.max(...boxes.map(({ right }) => right)),
        Math.max(...boxes.map(({ bottom }) => bottom)),
      ]);
  }
  document.elementFromPoint = (x, y) =>
    regions.find(([, ...boxes]) =>
      boxes.some(({ left, top, right, bottom }) => x >= left && x < right && y >= top && y < bottom),
    )?.[0] ?? document.body;
}

function actionsFor(run, ref) {
  return (action, options) => {
    const request = { ref, action, ...options };
    const { signature } = run('inspect', request);
    return run('act', { ...request, signature });
  };
}

test('a control stays reachable when a widget covers its center or its text wraps', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    '<button id="wide">Wide</button><a id="wrapped" href="/next">Wrapped</a><div id="widget"></div>',
  );
  const [wide, wrapped] = snapshot().elements;
  layout(document, [
    [get('widget'), rect([30, 0, 60, 20])],
    [get('wide'), rect([0, 0, 90, 20])],
    [get('wrapped'), rect([70, 40, 100, 50]), rect([0, 50, 20, 60])],
  ]);
  const point = (ref) => {
    const { signature } = run('pointer-inspect', { ref, action: 'click' });
    return run('pointer-point', { ref, action: 'click', signature });
  };
  assert.deepEqual(point(wide.ref), { x: 9, y: 10 }, 'uses a clear side of the partly covered button');
  assert.deepEqual(point(wrapped.ref), { x: 85, y: 45 }, 'uses the first line box of the wrapped link');
  assert.equal(actionsFor(run, wide.ref)('click').dispatched, true);
  assert.equal(actionsFor(run, wrapped.ref)('click').dispatched, true);
});

test('an action scrolls past a sticky cover and still refuses a complete one', (t) => {
  const { document, get, run, snapshot } = domPage(t, '<button id="save">Save</button><div id="bar"></div>');
  const [{ ref }] = snapshot().elements;
  const button = get('save');
  const blocks = [];
  let clearAt = 'end';
  button.scrollIntoView = ({ block }) => blocks.push(block);
  document.elementFromPoint = () => (blocks.at(-1) === clearAt ? button : get('bar'));
  const click = actionsFor(run, ref);
  assert.equal(click('click').dispatched, true);
  assert.deepEqual(blocks, ['center', 'start', 'end']);
  clearAt = 'never';
  button.addEventListener('click', () => assert.fail('a covered control must not be clicked'));
  assert.deepEqual(click('click'), { error: 'The element is covered or out of view.' });
  document.elementFromPoint = () => null;
  assert.deepEqual(click('click'), { error: 'The element is covered or out of view.' }, 'nothing is painted there');
});

test('a control behind its own label is operable, but not behind anything else', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    `<input id="choice" type="checkbox"><label id="own" for="choice">Choice <a id="terms" href="/terms">terms</a></label>
    <label id="other" for="elsewhere">Other</label>`,
  );
  const choice = get('choice');
  // The snapshot records the checked state, so each change needs a fresh reference.
  const act = (...args) => {
    const { ref } = snapshot().elements.find(({ role }) => role === 'checkbox');
    return actionsFor(run, ref)(...args);
  };
  const cover = (id) => {
    document.elementFromPoint = () => get(id);
  };
  for (const id of ['terms', 'other']) {
    cover(id);
    assert.deepEqual(act('check', { checked: true }), { error: 'The element is covered or out of view.' }, id);
  }
  cover('own');
  assert.equal(act('check', { checked: true }).checked, true);
  assert.equal(choice.checked, true);
  assert.deepEqual(
    act('upload', { drop: true, files: [] }),
    { error: 'The element is covered or out of view.' },
    'a drop would land on the label instead of the control',
  );
  // A visually hidden native control is often a clipped pixel away from the label that people press.
  layout(document, [
    [get('own'), rect([20, 0, 80, 20])],
    [choice, rect([0, 0, 1, 1])],
  ]);
  const hit = document.elementFromPoint;
  document.elementFromPoint = (x, y) => (x < 1 ? document.body : hit(x, y));
  assert.equal(act('check', { checked: false }).checked, false);
});

test('SVG links appear in snapshots, page trees and searches', (t) => {
  const { document, get, run, snapshot } = domPage(
    t,
    '<svg><a id="chart"><text>Quarterly chart</text></a><a id="anchor"><text>Not a link</text></a></svg>',
  );
  const link = get('chart');
  // jsdom has no SVG link interface, so supply the animated string that browsers expose.
  Object.defineProperty(link, 'href', { value: { baseVal: '/chart' } });
  const { elements } = snapshot();
  assert.deepEqual(
    elements.map(({ role, label }) => [role, label]),
    [['link', 'Quarterly chart']],
  );
  const [ranked] = run('rank-find', { query: 'quarterly chart', snapshotId: 'rank' }).matches;
  assert.equal(ranked.role, 'link');
  const tree = run('read-tree', { snapshotId: 'tree', filter: 'interactive', budget: 16 * 1024 });
  assert.match(JSON.stringify(tree), /"link".*Quarterly chart/);
  assert.doesNotMatch(JSON.stringify(tree), /Not a link/);
  let clicks = 0;
  link.addEventListener('click', () => clicks++);
  document.elementFromPoint = () => link.firstElementChild;
  assert.equal(actionsFor(run, elements[0].ref)('click').dispatched, true);
  assert.equal(clicks, 1);
});

test('removing a requested option invalidates both selection and form fill', (t) => {
  const { get, select, run, values } = regionPage(t);
  const list = get('regions');
  const removeSouth = (event) => event.target.querySelector('option[value="s"]').remove();
  const south = list.querySelector('option[value="s"]');
  list.addEventListener('change', removeSouth);
  const selection = select('Regions', { labels: ['North', 'South'] });
  assert.equal(selection.verified, false, 'selection must verify that South is still in the list');
  assert.deepEqual(selection.selected, ['North']);
  list.append(south);
  assert.deepEqual(run('form-field', { label: 'Regions', value: ['North', 'South'] }), {
    dispatched: true,
    verified: false,
  });
  assert.deepEqual(values('regions'), ['n']);
});

test('checked Enter refuses a replacement, preserves focus and honors canceled keydown', (t) => {
  const { run, get, snapshot } = domPage(
    t,
    '<form id="form"><label>Query<input id="query"></label><button id="submit">Search</button></form><input id="other">',
  );
  const ref = snapshot().elements.find(({ label }) => label === 'Query').ref;
  const query = get('query');
  const form = get('form');
  const calls = [];
  form.requestSubmit = (button) => calls.push(button);
  query.focus();
  assert.equal(run('typed-enter-check', { ref }).native, true);
  assert.deepEqual(run('typed-enter-page', { ref }), { dispatched: true, trusted: false, canceled: false });
  assert.deepEqual(calls, [get('submit')]);
  query.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
  assert.equal(run('typed-enter-page', { ref }).canceled, true);
  assert.equal(calls.length, 1);
  get('other').focus();
  assert.match(run('typed-enter-check', { ref }).error, /lost focus/);
  query.replaceWith(query.cloneNode());
  get('query').focus();
  assert.match(run('typed-enter-check', { ref }).error, /replaced/);
});

// Chrome ignores focus() in a sandboxed frame that nobody has clicked, so these fields refuse it.
function refusingPage(t) {
  const page = domPage(
    t,
    '<form id="form"><label>Name<input id="name"></label><button id="submit">Save</button></form><input id="other">',
  );
  const field = page.get('name');
  page.document.elementFromPoint = () => field;
  const { ref } = page.snapshot().elements.find(({ label }) => label === 'Name');
  field.focus = () => {};
  const act = (request) =>
    page.run('act', { ref, ...request, signature: page.run('inspect', { ref, ...request }).signature });
  return { ...page, field, ref, act };
}

test('typing, keys and checked Enter reach a field in a frame that refuses focus', (t) => {
  const { document, field, get, run, ref, act } = refusingPage(t);
  const submitted = [];
  const keys = [];
  get('form').requestSubmit = (button) => submitted.push(button);
  field.addEventListener('keydown', ({ key }) => keys.push(key));
  const enterToken = 'refused';
  assert.equal(act({ action: 'type', text: 'Ada', enterToken }).verified, true);
  assert.equal(document.activeElement, document.body);
  assert.equal(run('typed-enter-check', { ref, enterToken }).native, false, 'native keys would miss the field');
  assert.equal(run('typed-enter-page', { ref, enterToken }).dispatched, true);
  assert.deepEqual(submitted, [get('submit')]);
  assert.equal(act({ action: 'press', key: 'ArrowDown' }).dispatched, true);
  assert.deepEqual(keys, ['Enter', 'ArrowDown']);
  get('other').focus();
  assert.match(run('typed-enter-check', { ref, enterToken }).error, /lost focus/);
});

test('a focus handler that moves focus away is not mistaken for a refusal', (t) => {
  const { field, get, act } = refusingPage(t);
  const other = get('other');
  // The handler gives focus straight back, which leaves the same element focused as before the call.
  field.focus = () => field.dispatchEvent(new field.ownerDocument.defaultView.FocusEvent('focus'));
  other.focus();
  assert.deepEqual(act({ action: 'type', text: 'Ada' }), { error: 'Focus moved or the field changed before input.' });
  assert.equal(field.value, '');
});

test('closed-root CSS and text reads follow slots, deduplicate matches and withhold sensitive values', (t) => {
  const { get, document, closedRoots, run, snapshot } = domPage(
    t,
    '<main id="host"><button slot="top" class="pick" id="slotted">Slotted choice</button><i>Unassigned text</i></main>',
  );
  const host = get('host');
  const outer = host.attachShadow({ mode: 'closed' });
  outer.innerHTML =
    '<div><slot name="top"></slot><div id="nested"></div><p>Secret <span>41111111</span><b>11111111</b></p></div>';
  closedRoots.set(host, outer);
  const nested = outer.getElementById('nested');
  const inner = nested.attachShadow({ mode: 'closed' });
  inner.innerHTML =
    '<button class="pick" id="nested-choice">Nested choice</button><label>Card number <input name="cc-number"></label><slot><p>Fallback phrase</p></slot>';
  inner.querySelector('input').value = 'never-expose';
  closedRoots.set(nested, inner);
  const picks = run('select-elements', { selector: '.pick', matchRef: 'pick:1' });
  assert.deepEqual(
    picks.matches.map(({ label }) => label),
    ['Slotted choice', 'Nested choice'],
  );
  assert.equal(
    run('verify-selector', { selector: '.pick', condition: 'visible', matchRef: 'pick:2' }).label,
    'Slotted choice',
  );
  const { elements, text } = snapshot();
  assert.equal(elements.filter(({ label }) => label === 'Slotted choice').length, 1);
  const ref = elements.find(({ label }) => label === 'Nested choice').ref;
  assert.equal(run('read-ref', { ref }).label, 'Nested choice');
  assert.deepEqual(run('verify-ref', { ref, condition: 'visible' }), { matched: true });
  assert.match(text, /Fallback phrase/);
  assert.doesNotMatch(text, /Unassigned text|never-expose|4111111111111111/);
  const plain = run('read-text').text;
  assert.match(plain, /Secret \[masked\]/);
  assert.equal(plain.split('Slotted choice').length, 2);
  assert.equal(document.querySelector('#nested-choice'), null);
});

test('computed styles and highlights use the checked element and remove their document overlay', (t) => {
  const { document, get, run, snapshot } = domPage(t, '<button id="move">Move me</button>');
  const ref = snapshot().elements[0].ref;
  const actualStyle = globalThis.getComputedStyle;
  const values = { '--theme': 'purple', color: 'rgb(20, 30, 40)', content: '4111111111111111' };
  const valuesOf = (element, pseudo) => ({
    ...actualStyle(element),
    ...Object.keys(values),
    length: 3,
    getPropertyValue: (key) => (pseudo === '::before' && key === 'color' ? 'red' : (values[key] ?? '')),
  });
  const frames = new Map();
  globals(t, {
    CSS: { supports: (_kind, color) => color === 'magenta' || color === '#2563eb' },
    CSSStyleSheet: class {
      replaceSync() {}
    },
    getComputedStyle: valuesOf,
    requestAnimationFrame: (callback) => (frames.set(callback, callback), callback),
    cancelAnimationFrame: (callback) => frames.delete(callback),
    __ainsepHighlight: undefined,
  });
  assert.match(run('highlight-show', { ref: 'missing' }).error, /no longer visible/u);
  const password = document.createElement('input');
  password.type = 'password';
  document.body.append(password);
  const passwordRef = snapshot().elements.find(({ manual }) => manual).ref;
  assert.deepEqual(run('highlight-show', { ref: passwordRef }), { highlighted: false });
  assert.equal(run('read-ref', { ref: passwordRef, styles: true }).element.manual, true);
  const selected = run('read-ref', { ref, styles: ['--theme', 'color'], pseudo: '::before' });
  assert.deepEqual(selected.styles, { '--theme': 'purple', color: 'red' });
  assert.deepEqual(run('read-ref', { ref, styles: true }).styles, { ...values, content: '[masked]' });
  const highlightId = 'overlay';
  assert.match(run('highlight-show', { ref, highlightId, color: 'invalid' }).error, /valid CSS color/);
  assert.deepEqual(run('highlight-show', { ref, highlightId, color: 'magenta' }), { highlighted: true });
  const overlay = globalThis.__ainsepHighlight;
  assert.deepEqual(run('highlight-clear', { highlightId: 'unrelated' }), { highlighted: true });
  assert.equal(overlay.host.isConnected, true);
  assert.equal(overlay.host.shadowRoot, null);
  assert.equal(overlay.box.style.borderColor, 'magenta');
  get('move').getBoundingClientRect = () => ({ left: 43, top: 17, width: 100, height: 23 });
  frames.values().next().value();
  assert.deepEqual([overlay.box.style.left, overlay.box.style.top], ['43px', '17px']);
  run('highlight-visibility', { highlightId, hidden: true });
  assert.equal(overlay.box.hidden, true);
  run('highlight-visibility', { highlightId, hidden: false });
  assert.equal(overlay.box.hidden, false);
  assert.deepEqual(run('highlight-clear', { highlightId }), { highlighted: false });
  assert.equal(document.documentElement.contains(overlay.host), false);
  assert.equal(frames.size, 0);
  assert.deepEqual(run('highlight-show', { ref, highlightId: 'next-overlay' }), { highlighted: true });
  const next = globalThis.__ainsepHighlight;
  overlay.remove();
  assert.equal(globalThis.__ainsepHighlight, next);
  next.host.remove();
  frames.values().next().value();
  assert.equal(globalThis.__ainsepHighlight, undefined);
  run('highlight-show', { ref, highlightId });
  run('snapshot', { snapshotId: 'replacement', maxElements: 10 });
  assert.equal(globalThis.__ainsepHighlight, undefined);
});

test('dismissal ranks localized declines first and requires an explicit preference or close control', (t) => {
  const { run, get } = domPage(
    t,
    `<section role="dialog" id="newsletter">
    <p>Subscribe now</p><button>Close</button></section>
    <section role="dialog" data-consent id="consent"><p>Cookies</p>
      <button id="affirm">Accept all</button><button hidden id="hidden">Reject all</button>
      <button id="manage">Manage preferences</button><button id="decline">Tout refuser</button>
    </section>`,
  );
  const scan = (input = {}) =>
    run('dismiss-scan', {
      dismissKind: 'auto',
      phrases: dismissPhrases,
      matchRef: 'candidate:1',
      overlayRef: 'overlay:1',
      ...input,
    });
  const initial = scan();
  assert.deepEqual([initial.kind, initial.choice, initial.control.label], ['cookies', 'decline', 'Tout refuser']);
  assert.equal(scan({ choice: 'accept' }).control.label, 'Accept all');
  get('decline').remove();
  assert.equal(scan().control.type, 'manage');
  const consent = get('consent');
  consent.innerHTML =
    '<label>Analytics <input id="analytics" type="checkbox" checked></label><button>Save preferences</button>';
  assert.equal(scan({ preferences: true }).control.type, 'optional');
  get('analytics').checked = false;
  assert.equal(scan({ preferences: true }).control.type, 'save');
  consent.remove();
  assert.deepEqual(run('dismiss-gone', { ref: initial.overlay }), { gone: true });
  assert.equal(scan().control.label, 'Close');
  get('newsletter').remove();
  assert.deepEqual(scan(), { found: false });
});

// Shaped like a Cookiebot first layer: the refusing button is one bare verb beside "Customize".
const cookieDialog = `<div id="CybotCookiebotDialog" role="dialog" aria-modal="true">
  <div id="CybotCookiebotDialogBodyContent"><h2>This website uses cookies</h2><p>We use cookies to personalise content.</p></div>
  <div id="CybotCookiebotDialogBodyButtons">
    <button id="CybotCookiebotDialogBodyButtonDecline">Deny</button>
    <button id="CybotCookiebotDialogBodyLevelButtonCustomize">Customize <span></span></button>
    <button id="CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll">Allow all</button>
  </div>
</div>`;

const refusingCaptions = [
  'Deny',
  'Deny all',
  'Reject',
  'Decline',
  'Refuse',
  'Disagree',
  'Reject optional cookies',
  'Rechazar',
  'Denegar',
  'Denegar todas',
  'Rejeitar',
  'Recusar',
  'Negar',
  'Recusar tudo',
  'Refuser',
  'Rejeter',
  'Tout rejeter',
  'Ablehnen',
  'Verweigern',
  '拒否',
  '拒否する',
  '同意しない',
  '거부',
  '거절',
  '모두 거절',
  '拒绝',
  '不同意',
  '拒絕',
  'Từ chối',
  'ปฏิเสธ',
  'ไม่ยอมรับ',
  'अस्वीकार करें',
  'अस्वीकार',
  'Kataa',
  'Kataa yote',
];

function cookieScan(run, input = {}) {
  return run('dismiss-scan', {
    dismissKind: 'auto',
    phrases: dismissPhrases,
    matchRef: 'candidate:1',
    overlayRef: 'overlay:1',
    ...input,
  });
}

test('dismissal picks a bare refusing button over the manage button beside it in every language', (t) => {
  const { run, get } = domPage(t, cookieDialog);
  const button = get('CybotCookiebotDialogBodyButtonDecline');
  for (const caption of refusingCaptions) {
    button.textContent = caption;
    const { control } = cookieScan(run);
    assert.deepEqual([control.label, ['reject', 'decline'].includes(control.type)], [caption, true], caption);
  }
});

test('dismissal opens preferences beside an unrecognised button and never clicks that button', (t) => {
  const { run, get } = domPage(t, cookieDialog);
  get('CybotCookiebotDialogBodyButtonDecline').textContent = 'Essentials, thanks';
  assert.deepEqual([cookieScan(run).control.type, cookieScan(run).control.label], ['manage', 'Customize']);
  get('CybotCookiebotDialogBodyButtons').innerHTML = '<button>Essentials, thanks</button><button>Allow all</button>';
  const panel = cookieScan(run, { preferences: true });
  assert.deepEqual([panel.found, panel.control], [true, undefined], 'no recognised way out leaves the panel open');
});

const bareVerbDialogs = {
  'a timesheet that mentions tracking': `<div role="dialog" aria-modal="true"><p>Time tracking, week 51</p>
    <button>Approve</button><button>Reject</button></div>`,
  'a consent form': `<form id="consent-form"><p>I agree to the processing of my data</p>
    <button>Accept</button><button>Decline</button></form>`,
};

for (const [name, markup] of Object.entries(bareVerbDialogs)) {
  test(`dismissal leaves the bare refusing button of ${name} alone`, (t) => {
    const scan = cookieScan(domPage(t, markup).run);
    assert.deepEqual([scan.found, scan.control], [true, undefined]);
  });
}

test('dismissal counts the localized word for cookie beside a bare refusing button', (t) => {
  const { run } = domPage(t, '<div role="dialog"><p>クッキーを使用します</p><button>拒否</button></div>');
  assert.equal(cookieScan(run).control.label, '拒否');
});

test('element handoff delivers the exact open-root node and guards stale, private and closed-root refs', (t) => {
  const { run, get, snapshot, closedRoots } = domPage(
    t,
    '<div id="open"></div><div id="closed"></div><input type="password" id="secret">',
  );
  const open = get('open').attachShadow({ mode: 'open' });
  const closed = get('closed').attachShadow({ mode: 'closed' });
  closedRoots.set(get('closed'), closed);
  open.innerHTML = '<button>Open target</button>';
  closed.innerHTML = '<button>Closed target</button>';
  const { elements } = snapshot();
  const find = (label) => elements.find((item) => item.label === label).ref;
  const deliver = (ref) => run('deliver-ref', { ref, eventName: 'exact-target' });
  const seen = [];
  get('open').addEventListener('exact-target', (event) => seen.push(event.composedPath()[0]));
  assert.deepEqual(deliver(find('Open target')), { delivered: true });
  assert.deepEqual(seen, [open.querySelector('button')]);
  assert.match(deliver(find('Closed target')).error, /closed shadow root/u);
  assert.match(deliver(find('Sensitive field')).error, /manual inspection/u);
  open.replaceChildren();
  assert.match(deliver(find('Open target')).error, /no longer visible/u);
  assert.equal(seen.length, 1);
});

test('fetched HTML strips private and inert content while preserving headings and safe links', (t) => {
  const { run } = domPage(t, '<main>Present document</main>');
  globals(t, { DOMParser: window.DOMParser });
  const { tokens } = run('fetched-html', {
    base: origin + '/folder/report',
    markup: `<!doctype html><title>Ignore title</title><main><!-- ignore comment -->
      <h2>Report</h2><p>New line<br><a href="../public?q=private#hidden">Public link</a></p>
      <p><a>Missing target</a> <a href="http://%">Invalid URL</a>
      <a href="https://user:secret@example.test/private">Without credentials</a>
      <a href="https://user:@example.test/private">Without username</a>
      <a href="https://:pass@example.test/private">Without password</a>
      <a href="ftp://example.test/file">Without scheme</a></p>
      <p aria-hidden="true">Hidden content</p><input value="private value"><script>Private script</script></main>`,
  });
  assert.ok(tokens.some(({ tag, level }) => tag === 'heading' && level === 2));
  assert.ok(tokens.some(({ tag }) => tag === 'br'));
  assert.deepEqual(
    tokens.filter(({ href }) => href),
    [{ tag: 'a', href: origin + '/public' }],
  );
  const publicText = tokens.filter((token) => typeof token === 'string').join('');
  assert.match(publicText, /Missing target/u);
  assert.match(publicText, /Without credentials/u);
  assert.doesNotMatch(
    publicText,
    /Hidden content|private value|Private script|Present document|Ignore title|ignore comment/u,
  );
  const standalone = run('fetched-html', { base: origin, markup: '<aside>Without a landmark</aside>' });
  assert.deepEqual(standalone.tokens, ['Without a landmark']);
});

test('dismissal uses fixed overlay geometry, verifies refs, and keeps unresolved preferences open', (t) => {
  const { run, get, snapshot } = domPage(
    t,
    `
    <div style="position:fixed" id="tiny">Small fixed control</div>
    <div style="position:fixed" id="bar">Thin fixed bar</div>
    <div style="position:fixed" id="cookie"><p>Cookie choices</p>
      <button id="reject">Reject all</button></div>
    <section role="dialog" id="focus"><p>News</p><button id="elsewhere">Subscribe</button></section>
    <section role="dialog"><button>Keep reading</button></section>`,
  );
  get('tiny').getBoundingClientRect = () => ({ width: 2, height: 80 });
  get('bar').getBoundingClientRect = () => ({ width: 80, height: 2 });
  get('cookie').getBoundingClientRect = () => ({ width: 80, height: 80 });
  const refs = Object.fromEntries(snapshot().elements.map(({ label, ref }) => [label, ref]));
  const scan = (options = {}) =>
    run('dismiss-scan', {
      dismissKind: 'auto',
      phrases: dismissPhrases,
      matchRef: 'candidate:1',
      overlayRef: 'overlay:1',
      ...options,
    });
  assert.equal(scan({ ref: refs['Reject all'] }).control.label, 'Reject all');
  assert.equal(scan({ dismissKind: 'overlay' }).control, undefined);
  get('elsewhere').focus();
  assert.equal(scan({ dismissKind: 'overlay' }).control.type, 'escape');
  assert.equal(scan({ ref: refs.Subscribe, choice: 'accept' }).control, undefined);
  get('reject').remove();
  assert.match(scan({ ref: refs['Reject all'] }).error, /no longer on the page/u);
  get('cookie').innerHTML = '<button>Save preferences</button>';
  // The text still identifies the panel even with no choice that disables optional categories.
  get('cookie').append('Cookies');
  assert.equal(scan({ dismissKind: 'cookies', preferences: true }).control, undefined);
});

for (const state of ['covered', 'offscreen']) {
  test(`dismissal prefers a reachable banner to a ${state} banner`, (t) => {
    const { document, get, run } = domPage(
      t,
      `
      <section data-consent><button id="first">Reject all</button></section>
      <section data-consent><button id="second">Decline all</button></section>
      <div id="cover"></div>`,
    );
    const first = get('first');
    const second = get('second');
    const top = state === 'offscreen' ? 120 : 20;
    const box = { left: 10, top, right: 30, bottom: top + 10, width: 20, height: 10 };
    first.getBoundingClientRect = () => box;
    first.getClientRects = () => [box];
    document.elementFromPoint = (_x, y) => (y >= 20 ? get('cover') : second);
    assert.equal(cookieScan(run).control.label, 'Decline all');
    second.remove();
    assert.equal(cookieScan(run).control.label, 'Reject all', 'the checked action can still try to reveal it');
  });
}

test('dismissal keeps a reachable close ahead of a covered consent banner and retains the consent fallback', (t) => {
  const { document, get, run } = domPage(
    t,
    `
    <section role="dialog"><button id="close">Close</button></section>
    <section data-consent><button>Reject all</button></section>
    <div id="cover"></div>`,
  );
  document.elementFromPoint = () => get('close');
  assert.equal(cookieScan(run).control.label, 'Close');
  document.elementFromPoint = () => get('cover');
  assert.equal(cookieScan(run).control.label, 'Reject all');
  const close = get('close');
  close.closest('section').setAttribute('data-consent', '');
  close.textContent = 'Decline all';
  assert.equal(cookieScan(run).control.label, 'Decline all', 'two covered consent banners keep the first fallback');
});

test('dismissal can use its checked action path inside an accessible closed root', (t) => {
  const { get, run, document, closedRoots } = domPage(t, '<div id="host"></div>');
  const host = get('host');
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<section data-consent role="dialog"><button>Reject all</button></section>';
  closedRoots.set(host, root);
  const button = root.querySelector('button');
  document.elementFromPoint = () => host;
  root.elementFromPoint = () => button;
  const { control } = run('dismiss-scan', {
    dismissKind: 'auto',
    phrases: dismissPhrases,
    matchRef: 'closed:1',
    overlayRef: 'closed:2',
  });
  const close = actionsFor(run, control.ref);
  button.onclick = () => {
    root.replaceChildren();
  };
  assert.equal(close('click').dispatched, true);
  assert.equal(root.querySelector('button'), null);
});

test('checked Enter edits textareas and rich text, submits a sign-in form and asks before a card form', (t) => {
  const { run, get, document, snapshot } = domPage(
    t,
    '<textarea aria-label="Notes" id="notes"></textarea><div contenteditable="true" tabindex="0" role="textbox" aria-label="Editor" id="editor"></div><input id="standalone" aria-label="Standalone"><form><input aria-label="Account" id="ordinary"><input type="password"></form><form action="/pay"><input aria-label="Amount" id="amount"><input autocomplete="cc-number" aria-label="Card"></form>',
  );
  const editor = get('editor');
  Object.defineProperty(editor, 'isContentEditable', { value: true });
  const refs = Object.fromEntries(snapshot().elements.map(({ label, ref }) => [label, ref]));
  const commands = [];
  document.execCommand = (...args) => commands.push(args);
  get('notes').focus();
  assert.equal(run('typed-enter-page', { ref: refs.Notes }).dispatched, true);
  editor.focus();
  assert.equal(run('typed-enter-page', { ref: refs.Editor }).canceled, false);
  assert.deepEqual(commands, [['insertText', false, '\n'], ['insertParagraph']]);
  get('standalone').focus();
  assert.equal(run('typed-enter-page', { ref: refs.Standalone }).dispatched, true);
  get('standalone').addEventListener('keypress', () => editor.focus(), { once: true });
  assert.equal(run('typed-enter-page', { ref: refs.Standalone }).dispatched, true);
  get('ordinary').focus();
  assert.equal(run('typed-enter-check', { ref: refs.Account }).error, undefined);
  get('amount').focus();
  const pay = JSON.stringify(['', '/pay']);
  assert.equal(run('typed-enter-check', { ref: refs.Amount }).error, approvalMarker + pay);
});

test('page reads omit sensitive descendants from control labels and keep eligible rich text', (t) => {
  const { run, get, snapshot } = domPage(
    t,
    '<main><button id="button">Details <span id="api-key">private label</span></button><div id="editor" contenteditable="true">Public draft</div><textarea>Omit textarea body</textarea><button aria-labelledby="absent" aria-label="Fallback" id="fallback"></button></main>',
  );
  Object.defineProperty(get('editor'), 'isContentEditable', { value: true });
  get('fallback').getRootNode = () => get('fallback');
  const { elements } = snapshot();
  const ref = elements.find(({ label }) => label.startsWith('Details')).ref;
  assert.equal(run('read-ref', { ref }).label, 'Details');
  assert.ok(elements.some(({ label }) => label === 'Fallback'));
  assert.match(run('read-text').text, /Public draft/u);
  assert.doesNotMatch(run('read-text').text, /private label|Omit textarea body/u);
});

test('a long text field continues from the reported part until it has every part', (t) => {
  const paragraphs = Array.from({ length: 150 }, (_, number) => `<p>Report ${number} ${'words '.repeat(50)}</p>`);
  const { run } = domPage(t, `<article>${paragraphs.join('')}</article>`);
  const read = (start) => run('extract', { fields: [{ name: 'report', kind: 'text', start }] });
  const first = read();
  assert.deepEqual(first.omitted, ['report']);
  const [{ next, count }] = first.omissions.report;
  assert.equal(next + count, paragraphs.length);
  assert.doesNotMatch(first.fields.report, /Report 149 /u);
  const rest = read(next);
  assert.deepEqual(rest.omitted, []);
  assert.match(rest.fields.report, /Report 149 words/u);
});

test('closed labels classify sensitive fields for refs, style reads and typed actions', (t) => {
  const { get, run, closedRoots } = domPage(
    t,
    '<label for="field"><span id="label-host"></span></label><input id="field" value="private-code">',
  );
  const host = get('label-host');
  const root = host.attachShadow({ mode: 'closed' });
  root.textContent = 'Security code';
  closedRoots.set(host, root);
  const [{ ref }] = run('select-elements', { selector: '#field', matchRef: 'field:1' }).matches;
  const read = run('read-ref', { ref, styles: ['color'] });
  assert.equal(read.element.manual, true);
  assert.equal(read.styles, undefined);
  assert.equal(run('read-ref', { ref }).value, undefined);
  assert.match(run('inspect', { ref, action: 'type' }).error, /manually|sensitive/iu);
});

test('actions prefer a document selector and rediscover it in a closed root when absent', (t) => {
  const { get, run, document, closedRoots } = domPage(
    t,
    '<button id="submit">Light button</button><div id="host"></div><span id="cover">Cover</span>',
  );
  const host = get('host');
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<button id="submit">Closed button</button>';
  closedRoots.set(host, root);
  const shared = { selector: '#submit', matchRef: 'submit:1' };
  assert.deepEqual(
    run('select-elements', shared).matches.map(({ label }) => label),
    ['Light button', 'Closed button'],
  );
  const select = () => run('select-elements', { ...shared, documentFirst: true }).matches[0];
  assert.equal(select().label, 'Light button');
  get('submit').remove();
  const button = root.querySelector('button');
  const { ref } = select();
  assert.equal(select().label, 'Closed button');
  let covered = false;
  document.elementFromPoint = () => (covered ? get('cover') : host);
  root.elementFromPoint = () => button;
  const act = actionsFor(run, ref);
  let clicks = 0;
  button.onclick = () => clicks++;
  assert.equal(act('click').dispatched, true);
  covered = true;
  assert.match(act('click').error, /covered|view/u);
  assert.equal(clicks, 1);
});

test('composed Markdown and embedded content mask text joined across inline formats', (t) => {
  const { run } = domPage(
    t,
    '<main><p>Code <span>41111111</span><em>11111111</em>, another <b>42424242</b><code>42424242</code></p></main>',
  );
  for (const embedded of [false, true]) {
    const reply = run('read-content', { embedded });
    const text = reply.tokens.filter((token) => typeof token === 'string').join('');
    assert.equal(text, 'Code [masked], another [masked]');
    assert.doesNotMatch(JSON.stringify(reply.tokens), /41111111|42424242|11111111/u);
  }
});

test('composed plain text keeps explicit line breaks, collapsed whitespace and code indentation', (t) => {
  const { run } = domPage(
    t,
    '<main><div>One     <span> two</span><br><br>  Three</div><pre>  boxed\n    code  </pre></main>',
  );
  assert.equal(run('read-text').text, 'One two\n\nThree\n  boxed\n    code  ');
  const content = run('read-content').tokens.find((token) => token.tag === 'pre');
  assert.equal(content.text, '  boxed\n    code  ');
});

test('plain reads use rendered browser text until composed or sensitive content needs a guarded traversal', (t) => {
  const { get, run, closedRoots } = domPage(t, '<main id="main"><div id="host"></div></main>');
  Object.defineProperty(get('main'), 'innerText', { value: 'One\n\n  code\n4111111111111111' });
  assert.equal(run('read-text').text, 'One\n\n  code\n[masked]');
  const host = get('host');
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<div>Current<br>Shadow</div><textarea aria-label="Card number">4111111111111111</textarea>';
  closedRoots.set(host, root);
  assert.equal(run('read-text').text, 'Current\nShadow');
});

test('composed page text separates table cells with tabs and table rows with newlines', (t) => {
  const { get, run, closedRoots } = domPage(t, '<main><div id="host"></div></main>');
  const host = get('host');
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<table><tr><th>City</th><th>Score</th></tr><tr><td>Oslo</td><td>12</td></tr></table>';
  closedRoots.set(host, root);
  assert.equal(run('read-text').text, 'City\tScore\nOslo\t12');
});

test('declining preferences uses a styled checkbox label and allows Save with locked options listed', (t) => {
  const { document, get, run } = domPage(
    t,
    `<section role="dialog" data-consent>
    <label>Analytics <input type="checkbox"></label>
    <label id="switch">Social media <input type="checkbox" checked id="social"></label>
    <label>Strictly necessary cookies <input type="checkbox" checked></label>
    <button id="save">Save preferences</button></section>`,
  );
  const scan = () =>
    run('dismiss-scan', {
      dismissKind: 'cookies',
      choice: 'decline',
      preferences: true,
      phrases: dismissPhrases,
      matchRef: 'pref:1',
      overlayRef: 'pref:2',
    });
  const checkbox = get('social');
  checkbox.getClientRects = () => [];
  const { control } = scan();
  assert.equal(control.label, 'Social media');
  assert.deepEqual(scan().leftOn, ['Social media']);
  document.elementFromPoint = () => get('switch');
  assert.equal(actionsFor(run, control.ref)('click').dispatched, true);
  assert.equal(checkbox.checked, false);
  checkbox.checked = true;
  checkbox.disabled = true;
  const locked = scan();
  assert.equal(locked.control.type, 'save');
  assert.deepEqual(locked.leftOn, ['Social media']);
  document.elementFromPoint = () => get('save');
  const receipt = actionsFor(run, locked.control.ref)('click', {
    consentSave: { overlay: locked.overlay, phrases: dismissPhrases },
  });
  assert.equal(receipt.dispatched, true);
  assert.deepEqual(receipt.leftOn, ['Social media']);
});

test('Enter rejects mutations after verified append and rich-editor input', async (t) => {
  const { document, get, snapshot, run } = domPage(
    t,
    '<input id="append" value="Before " aria-label="Append"><div id="editor" contenteditable="true" tabindex="0" role="textbox" aria-label="Editor"></div>',
  );
  globals(t, { StaticRange: window.StaticRange });
  const editor = get('editor');
  const append = get('append');
  Object.defineProperty(editor, 'isContentEditable', { value: true });
  document.execCommand = (_command, _ui, value) => {
    editor.textContent = value;
    return true;
  };
  const refs = Object.fromEntries(snapshot().elements.map(({ ref, label }) => [label, ref]));
  for (const [name, element, options] of [
    ['Append', append, { append: true }],
    ['Editor', editor, {}],
  ]) {
    document.elementFromPoint = () => element;
    const ref = refs[name];
    const enterToken = 'proof-' + name;
    const type = actionsFor(run, ref);
    assert.equal((await type('type', { text: 'typed', enterToken, ...options })).verified, true);
    assert.equal(run('typed-enter-check', { ref, enterToken }).native, true);
    if (element === editor) {
      element.innerHTML = '<b>typed</b>';
      assert.equal(run('typed-enter-check', { ref, enterToken }).native, true);
      // An editor can add a trailing line break and a zero-width caret holder.
      Object.defineProperty(element, 'innerText', { value: 'typed\n\u200B', configurable: true });
      assert.equal(run('typed-enter-check', { ref, enterToken }).native, true);
      Object.defineProperty(element, 'innerText', { value: 'a different visible value' });
    } else element.value += 'changed';
    assert.match(run('typed-enter-page', { ref, enterToken }).error, /typed value changed/u);
    assert.deepEqual(run('typed-enter-clear', { enterToken: 'another-call' }), { cleared: true });
    assert.equal(globalThis.__ainsepTypedValue.token, enterToken);
    assert.deepEqual(run('typed-enter-clear', { enterToken }), { cleared: true });
  }
});

test('the checked save path revalidates switches after the preferences scan', (t) => {
  const { get, run, document } = domPage(
    t,
    `<section data-consent role="dialog">
    <label>Social media <input type="checkbox" id="social"></label><button id="save">Save preferences</button></section>`,
  );
  const { control, overlay } = run('dismiss-scan', {
    dismissKind: 'cookies',
    choice: 'decline',
    preferences: true,
    phrases: dismissPhrases,
    matchRef: 'saved:1',
    overlayRef: 'saved:2',
  });
  assert.equal(control.type, 'save');
  get('social').checked = true;
  document.elementFromPoint = () => get('save');
  let saves = 0;
  get('save').onclick = () => saves++;
  const save = actionsFor(run, control.ref);
  const receipt = save('click', { consentSave: { overlay, phrases: dismissPhrases } });
  assert.equal(receipt.dispatched, false);
  assert.deepEqual(receipt.leftOn, ['Social media']);
  assert.equal(saves, 0);
  get('social').checked = false;
  assert.equal(save('click', { consentSave: { overlay, phrases: dismissPhrases } }).dispatched, true);
  assert.equal(saves, 1);
  document.body.append(get('save'));
  assert.equal(save('click', { consentSave: { overlay, phrases: dismissPhrases } }).dispatched, false);
  assert.equal(saves, 1);
});

test('sharing a selection keeps line boundaries and masks rendered cards without reading private fields', (t) => {
  const { document, get, run } = domPage(
    t,
    `<main id="text"><p>Q<em>uarterly</em> report<br>Numbers</p>
    <p>4111 <b>1111</b> 1111</p><p>1111</p><div contenteditable>hidden editor text</div>
    <input type="password" value="secret"><p style="display:none">hidden node</p></main>`,
  );
  const range = document.createRange();
  range.selectNodeContents(get('text'));
  document.getSelection().addRange(range);
  assert.equal(run('share-selection').text, 'Quarterly report\nNumbers\n[masked]');
  const trimmed = document.createRange();
  trimmed.setStart(get('text').querySelector('p').firstChild, 1);
  trimmed.setEnd(get('text').querySelector('em').firstChild, 4);
  document.getSelection().removeAllRanges();
  document.getSelection().addRange(trimmed);
  assert.equal(run('share-selection').text, 'uart');
});

test('the context target and picker use the current document’s element descriptions and remove their handlers', async (t) => {
  const { document, run, get, snapshot } = domPage(
    t,
    '<button id="report"><span id="part">Download report</span></button><input id="pass" type="password">',
  );
  const handlers = new Map();
  const win = document.defaultView;
  const add = win.addEventListener.bind(win);
  t.mock.method(win, 'addEventListener', (name, callback, options) => {
    handlers.set(name, callback);
    return add(name, callback, options);
  });
  globals(t, {
    AbortController: win.AbortController,
    __ainsepContextElement: new WeakRef(get('part')),
    __ainsepPagePicker: undefined,
  });
  snapshot();
  const result = run('share-context-element');
  assert.equal(result.text, 'Download report');
  assert.equal(result.element.role, 'button');
  assert.equal(result.refs.length, 1);
  assert.deepEqual(run('share-context-element'), {});
  globalThis.__ainsepContextElement = new WeakRef(get('pass'));
  assert.deepEqual(run('share-context-element'), {});
  const first = run('share-pick-start', { pickerId: 'first' });
  const second = run('share-pick-start', { pickerId: 'next' });
  assert.deepEqual(await first, { closed: true });
  run('share-pick-stop', { pickerId: 'first' });
  assert.ok(document.querySelector('[data-ainsep-page-picker]'));
  const event = {
    isTrusted: true,
    composedPath: () => [get('part')],
    preventDefault() {},
    stopImmediatePropagation() {},
  };
  handlers.get('pointermove')({ isTrusted: false });
  handlers.get('pointermove')({ ...event, composedPath: () => [] });
  handlers.get('pointermove')(event);
  assert.equal(document.querySelector('[data-ainsep-page-picker]').style.display, 'block');
  handlers.get('pointerdown')({ isTrusted: false });
  handlers.get('pointerup')(event);
  let swallowed = 0;
  const counted = { ...event, stopImmediatePropagation: () => swallowed++ };
  for (const type of ['mousedown', 'mouseup', 'auxclick', 'dblclick', 'contextmenu']) handlers.get(type)(counted);
  assert.equal(swallowed, 5);
  handlers.get('click')({ isTrusted: false });
  handlers.get('click')(event);
  assert.deepEqual(await second, result);
  assert.equal(document.querySelector('[data-ainsep-page-picker]'), null);
  const cancelled = run('share-pick-start', { pickerId: 'cancel' });
  handlers.get('keydown')({ isTrusted: false });
  handlers.get('keydown')({ ...event, key: 'Enter' });
  handlers.get('keydown')({ ...event, key: 'Escape' });
  assert.deepEqual(await cancelled, { cancelled: true });
  const closed = run('share-pick-start', { pickerId: 'closed' });
  handlers.get('pagehide')();
  assert.deepEqual(await closed, { closed: true });
  const dismissed = run('share-pick-start', { pickerId: 'dismiss' });
  run('share-pick-stop', { pickerId: 'dismiss' });
  assert.deepEqual(await dismissed, { closed: true });
});

test('the context listener keeps only real pointer targets from this document', async (t) => {
  const { document, get } = domPage(t, '<button id="target">Download</button>');
  globals(t, {
    Element: document.defaultView.Element,
    __ainsepContextElement: undefined,
    __ainsepContextPointer: undefined,
  });
  const add = t.mock.method(document.defaultView, 'addEventListener', () => {});
  await import('../../../../src/core/page/context-pointer.js');
  // The query evaluates the script again, as a second injection into one tab does.
  await import('../../../../src/core/page/context-pointer.js?again');
  assert.equal(add.mock.callCount(), 1);
  const [name, receive] = add.mock.calls[0].arguments;
  assert.equal(name, 'contextmenu');
  receive({ isTrusted: false });
  receive({ isTrusted: true, composedPath: () => [document] });
  assert.equal(globalThis.__ainsepContextElement, undefined);
  receive({ isTrusted: true, composedPath: () => [get('target'), document] });
  assert.equal(globalThis.__ainsepContextElement.deref(), get('target'));
});

test('page messages handle absent selections, unnamed elements and invisible targets', (t) => {
  const { document, run, get } = domPage(
    t,
    '<div id="empty"><span role="textbox" id="card-number">Do not send</span></div><span id="invisible" style="visibility:hidden">Hidden</span>',
  );
  t.mock.method(document, 'getSelection', () => null);
  assert.equal(run('share-selection').text, '');
  globals(t, { __ainsepContextElement: new WeakRef(get('empty')) });
  assert.deepEqual(run('share-context-element'), {
    text: 'generic',
    element: { role: 'generic', label: '' },
    refs: [],
  });
  globalThis.__ainsepContextElement = new WeakRef(get('invisible'));
  assert.deepEqual(run('share-context-element'), {});
});

test('a sign-in submit is a plain button and a card submit asks first', (t) => {
  const { document, run, snapshot } = domPage(
    t,
    `
    <form action="/login"><input autocomplete="one-time-code"><button>Verify</button></form>
    <form action="/order"><label>Card number <input></label><button>Continue</button></form>
  `,
  );
  const buttons = snapshot().elements.filter(({ role }) => role === 'button');
  for (const button of document.querySelectorAll('button')) button.getClientRects = () => [{ width: 10, height: 10 }];
  const [verify, order] = buttons.map(({ ref }) => run('inspect', { ref, action: 'click' }));
  assert.equal(verify.error, undefined);
  assert.ok(order.error.startsWith(approvalMarker), order.error);
});

test('grant-access buttons can use client approval while payment and card forms still ask in the sidebar', (t) => {
  const { run, snapshot } = domPage(
    t,
    `<button aria-label="Settings"><span>Grant access</span></button>
    <button aria-label="Authorize app">Pay now</button>
    <form><input autocomplete="cc-number"><button type="submit">Delete</button></form>`,
  );
  const buttons = snapshot().elements.filter(({ role }) => role === 'button');
  const approval = ({ ref }) => run('inspect', { ref, action: 'click' }).error;
  assert.deepEqual(buttons.map(approval), [
    approvalMarker + JSON.stringify(['Settings', '', true]),
    approvalMarker + JSON.stringify(['Authorize app', '']),
    approvalMarker + JSON.stringify(['Delete', origin + '/start']),
  ]);
});
