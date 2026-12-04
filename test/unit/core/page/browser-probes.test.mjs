import assert from 'node:assert/strict';
import test from 'node:test';
import { frameChain } from '../../../../src/core/frame-chain.js';
import { frameGeometry } from '../../../../src/core/page/frame-geometry.js';
import { operateOnDocument } from '../../../../src/core/page/page.js';
import { createInteractionDriver } from '../../../../src/chrome/interactions.js';
import { observeVisualPointer } from '../../../../src/chrome/visual/visual-pointer.js';

const origin = 'https://fixture.test';

function globals(t, values) {
  const original = Object.fromEntries(Object.keys(values).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [name, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
}

test('embedded frame chains require the active document and the verified parent document IDs', () => {
  const root = { frameId: 0, documentId: 'root', documentLifecycle: 'active' };
  const child = { frameId: 1, documentId: 'child', documentLifecycle: 'active', parentDocumentId: 'root', parentFrameId: 0 };
  const leaf = { frameId: 2, documentId: 'leaf', documentLifecycle: 'active', parentDocumentId: 'child', parentFrameId: 1 };
  assert.deepEqual(frameChain([root, child, leaf], 'leaf'), [leaf, child, root]);
  assert.deepEqual(frameChain([root, child, leaf], 'missing'), []);
  assert.deepEqual(frameChain([root, { ...child, documentId: 'replacement' }, leaf], 'leaf'), []);
  assert.deepEqual(frameChain([root, child, { ...leaf, documentLifecycle: 'cached' }], 'leaf'), []);
});

test('frame geometry verifies location, untransformed ancestry, coverage, padding, and content bounds', (t) => {
  const viewport = { scale: 1, offsetLeft: 0, offsetTop: 0 };
  const child = {};
  const owner = {
    parentElement: undefined, contentWindow: child, clientWidth: 110, clientHeight: 88, clientLeft: 2, clientTop: 3,
    matches: (selector) => selector === 'iframe, frame', getRootNode: () => ({}),
    getBoundingClientRect: () => ({ left: 40, top: 50 }),
  };
  const host = { matches: () => false, getRootNode: () => ({}), shadowRoot: {} };
  const document = {
    createTreeWalker(root) {
      const nodes = [root === document ? host : owner].values();
      return { nextNode: () => nodes.next().value };
    },
    elementFromPoint: () => owner,
  };
  const window = { frames: [child] };
  const style = { visibility: 'visible', opacity: '1', transform: 'none', paddingLeft: '5px',
    paddingTop: '4px', paddingRight: '5px', paddingBottom: '4px', zoom: 'normal' };
  globals(t, { window, document, visualViewport: viewport, location: { origin }, NodeFilter: { SHOW_ELEMENT: 1 },
    innerWidth: 300, innerHeight: 300, getComputedStyle: () => style });
  const args = { origin, index: 0, point: { x: 10, y: 12 } };
  assert.deepEqual(frameGeometry(args), { x: 57, y: 69 });
  assert.match(frameGeometry({ ...args, origin: 'https://other.test' }).error, /changed sites/);
  assert.match(frameGeometry({ ...args, index: 3 }).error, /moved/);
  assert.match(frameGeometry({ ...args, point: { x: 100, y: 4 } }).error, /outside/);
  viewport.scale = 1.25;
  assert.match(frameGeometry(args).error, /zoomed viewport/);
  viewport.scale = 1;
  style.rotate = '1deg';
  assert.match(frameGeometry(args).error, /hidden or transformed/);
  style.rotate = 'none';
  document.elementFromPoint = () => ({});
  assert.match(frameGeometry(args).error, /covered or moved/);
  document.elementFromPoint = () => ({ shadowRoot: { elementFromPoint: () => owner } });
  assert.deepEqual(frameGeometry(args), { x: 57, y: 69 });
  owner.contentWindow = {};
  assert.match(frameGeometry(args).error, /owner could not be verified/);

  window.parent = window;
  assert.match(frameGeometry({ kind: 'parent-index', origin }).error, /moved/);
  window.parent = { length: 2, frames: [{}, window] };
  assert.deepEqual(frameGeometry({ kind: 'parent-index', origin }), { index: 1 });
  window.parent.frames[1] = {};
  assert.match(frameGeometry({ kind: 'parent-index', origin }).error, /could not be located/);
});

function target() {
  const listeners = new Map();
  return {
    addEventListener(event, fn, { signal }) {
      listeners.set(event, fn);
      signal.addEventListener('abort', () => listeners.delete(event), { once: true });
    },
    emit(event, args) { listeners.get(event)?.(args); },
    count: () => listeners.size,
  };
}

test('pointer overlays accept only trusted public input on the current visible recording viewport', (t) => {
  let clock = 100;
  const window = target();
  const document = { ...target(), visibilityState: 'visible' };
  const viewport = { width: 200, height: 100, offsetLeft: 10, offsetTop: 20, scale: 1 };
  class Element {
    constructor(sensitive) { this.sensitive = sensitive; }
    matches() { return this.sensitive; }
  }
  globals(t, { window, document, visualViewport: viewport, Element, performance: { now: () => clock }, location: { origin },
    __ainsepVisualPointer: undefined });
  const action = (kind, id = 'current') => observeVisualPointer({ kind, origin, id });
  const event = { isTrusted: true, detail: 1, clientX: 50, clientY: 70, composedPath: () => [new Element(false)] };
  assert.match(observeVisualPointer({ kind: 'read', origin: 'https://other.test', id: 'current' }).error, /another site/);
  assert.deepEqual(action('read'), {});
  assert.deepEqual(action('start'), { started: true });
  assert.deepEqual(action('start'), { started: true });
  assert.equal(window.count(), 4, 'same session keeps exactly one set of listeners');
  window.emit('pointermove', { ...event, isTrusted: false });
  window.emit('click', { ...event, detail: 0 });
  assert.equal(action('read').position, undefined);
  assert.equal(action('read').click, undefined);
  window.emit('pointermove', event);
  window.emit('click', event);
  clock += 100;
  const sample = { x: 0.2, y: 0.5, ageMs: 100 };
  assert.deepEqual(action('read'), { position: sample, click: sample });
  document.emit('pointerleave', { isTrusted: false });
  assert.deepEqual(action('read').position, sample);
  document.emit('pointerleave', { isTrusted: true });
  assert.equal(action('read').position, undefined);
  viewport.width++;
  assert.equal(action('read').click, undefined);
  viewport.width--;
  clock += 1900;
  assert.equal(action('read').click, undefined);
  window.emit('click', { ...event, composedPath: () => [new Element(true)] });
  assert.equal(action('read').click, undefined);
  window.emit('click', { ...event, clientY: 1000 });
  assert.equal(action('read').click, undefined);
  window.emit('click', event);
  window.emit('blur');
  assert.equal(action('read').click, undefined);
  document.visibilityState = 'hidden';
  document.emit('visibilitychange');
  window.emit('click', event);
  assert.deepEqual(action('read'), {});
  document.visibilityState = 'visible';
  assert.deepEqual(action('read'), { position: undefined, click: undefined });
  action('start', 'next');
  assert.equal(window.count(), 4);
  assert.deepEqual(action('stop'), { stopped: true });
  assert.equal(window.count(), 4, 'stale stop leaves the active session connected');
  window.emit('pagehide');
  assert.equal(window.count(), 0);
  action('start');
  assert.deepEqual(action('stop'), { stopped: true });
  assert.equal(window.count(), 0);
});

class PageElement {
  nodeType = 1;
  isConnected = true;
  style = { visibility: 'visible', opacity: '1', display: 'block' };

  constructor(tag, { attrs = {}, matches = [], children = [] } = {}) {
    this.localName = tag;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.selectors = new Set(matches);
    this.childNodes = children.map((child) => typeof child === 'string' ? { nodeType: 3, nodeValue: child } : child);
    for (const child of this.childNodes) child.parentElement = this;
  }

  matches(selectors) {
    return selectors.split(/,\s*/u).some((selector) => (
      selector === this.localName || this.selectors.has(selector)
      || (/^\[[\w-]+\]$/u.test(selector) && Object.hasOwn(this.attrs, selector.slice(1, -1)))
    ));
  }

  getAttribute(name) { return this.attrs[name] ?? null; }
  getClientRects() { return [{ width: 10, height: 10 }]; }

  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (node.matches(selector)) return node;
    }
    return null;
  }
}

class PageInput extends PageElement {
  constructor(type, attrs, value = '') {
    super('input', { attrs, matches: ['input:not([type=hidden])', `input[type=${type}]`] });
    this.type = type;
    this.value = value;
    this.checked = false;
  }
}

function pageFixture(t, children, extra = {}) {
  const body = new PageElement('body', { children });
  const document = {
    body, title: 'Fixture  Bearer abcdefghijklmno',
    createRange() {
      let node;
      return {
        selectNodeContents(selected) { node = selected; },
        getClientRects: () => node.rects ?? [{ width: 10, height: 10 }],
      };
    },
  };
  globals(t, {
    document, location: { origin, href: `${origin}/start` }, getComputedStyle: (node) => node.style,
    HTMLElement: PageElement, HTMLInputElement: PageInput, HTMLSelectElement: class {},
    HTMLButtonElement: class {}, HTMLTextAreaElement: class {}, HTMLOptionElement: class {},
    __ainsepDocumentNodes: undefined,
    ...extra,
  });
  return (kind, values) => operateOnDocument({ kind, origin, ...values });
}

const manualAction = 'Complete this action manually.';

function actionButton(label, children) {
  return new PageElement('button', { attrs: { 'aria-label': label }, children });
}

function snapshotRefs(operate) {
  const { elements } = operate('snapshot', { snapshotId: 'actions', maxElements: 20 });
  return Object.fromEntries(elements.map(({ label, ref }) => [label, ref]));
}

test('the manual guard checks names, rendered captions, and slotted text independently', (t) => {
  const split = new PageElement('span', { matches: ['[aria-hidden="true"]'], children: ['Pay', ' now'] });
  const slotted = actionButton('Preview', ['Place order']);
  const slot = new PageElement('slot');
  const assigned = slotted.childNodes[0];
  assigned.assignedSlot = slot;
  slot.assignedNodes = () => [assigned];
  slot.parentNode = slotted.shadowRoot = { mode: 'open', host: slotted, childNodes: [slot] };
  const controls = [
    actionButton('Review', [split]), actionButton('Grant access', ['Continue']), slotted,
    actionButton('Details', [new PageElement('span', { children: ['Pa'] }), 'y now']),
    ...['submit', 'button', 'reset'].map((type) => new PageInput(type, { 'aria-label': type }, 'Confirm purchase')),
  ];
  const operate = pageFixture(t, controls);
  const refs = snapshotRefs(operate);
  for (const [label, ref] of Object.entries(refs)) {
    assert.deepEqual(operate('inspect', { action: 'click', ref }), { error: manualAction });
    assert.equal(operate('read-ref', { ref }).label, label);
    assert.equal(operate('read-ref', { ref }).manual, false);
  }
  assert.equal(Object.keys(refs).length, controls.length);
});

function hiddenCaption(style = {}) {
  const span = new PageElement('span', { children: ['Pay now'] });
  Object.assign(span.style, style);
  return span;
}

test('the visible caption excludes hidden text and editable values', (t) => {
  const noArea = hiddenCaption();
  noArea.childNodes[0].rects = [{ width: 0, height: 10 }, { width: 10, height: 0 }];
  const disconnected = hiddenCaption();
  disconnected.isConnected = false;
  const unparented = hiddenCaption();
  unparented.childNodes[0].parentElement = null;
  const hiddenInput = new PageInput('button', {}, 'Pay now');
  hiddenInput.style.display = 'none';
  const zeroSizeInput = new PageInput('button', {}, 'Pay now');
  zeroSizeInput.getClientRects = () => [];
  const button = actionButton('Open details', [
    'Details', hiddenCaption({ visibility: 'hidden' }), hiddenCaption({ display: 'none' }),
    hiddenCaption({ opacity: '0' }), hiddenCaption({ contentVisibility: 'hidden' }),
    noArea, disconnected, unparented, hiddenInput, zeroSizeInput,
    new PageElement('span', { attrs: { contenteditable: 'true' }, children: ['Pay now'] }),
  ]);
  const field = new PageInput('text', { 'aria-label': 'Note' }, 'Pay now');
  const operate = pageFixture(t, [button, field]);
  for (const [label, ref] of Object.entries(snapshotRefs(operate))) {
    assert.equal(operate('inspect', { action: 'click', ref }).label, label);
  }
});

test('visible caption scanning is bounded by nodes and text length', (t) => {
  const manyNodes = actionButton('Many nodes', [...Array.from({ length: 500 }, () => new PageElement('span')), 'Buy now']);
  const longText = actionButton('Long text', ['a'.repeat(240), 'Buy now']);
  const operate = pageFixture(t, [manyNodes, longText]);
  for (const [label, ref] of Object.entries(snapshotRefs(operate))) {
    assert.equal(operate('inspect', { action: 'click', ref }).label, label);
  }
});

test('whitespace padding and zero-width characters do not hide a manual caption', (t) => {
  const padded = actionButton('Padded', [' \n\t'.repeat(200), 'Buy now']);
  const indented = actionButton('Indented', [...Array.from({ length: 120 }, () => '   '), 'Pay', ' now']);
  const zeroWidth = actionButton('Zero width', ['Pa\u200By\u2060 n\uFEFFow']);
  const labelled = actionButton('Pa\u200Dy now', ['Details']);
  const operate = pageFixture(t, [padded, indented, zeroWidth, labelled]);
  const refs = Object.values(snapshotRefs(operate));
  assert.equal(refs.length, 4);
  for (const ref of refs) {
    assert.deepEqual(operate('inspect', { action: 'click', ref }), { error: manualAction });
  }
});

test('a caption changed during approval blocks DOM, embedded and native clicks without changing the read ref', async (t) => {
  const button = actionButton('Review order', ['View details']);
  const operate = pageFixture(t, [button]);
  const ref = snapshotRefs(operate)['Review order'];
  const { label, signature } = operate('inspect', { action: 'click', ref });
  const native = operate('pointer-inspect', { action: 'click', ref });
  assert.equal(label, 'Review order');
  assert.equal(native.label, label);
  button.childNodes[0].nodeValue = 'Place order';
  button.click = () => assert.fail('DOM click dispatched');
  assert.deepEqual(operate('act', { action: 'click', ref, signature }), { error: manualAction });
  assert.deepEqual(operate('pointer-point', { action: 'click', ref, signature, forAct: true, frameLocal: true }), { error: manualAction });
  assert.deepEqual(operate('pointer-inspect', { action: 'click', ref }), { error: manualAction });
  assert.equal(operate('read-ref', { ref }).label, label);

  const driver = createInteractionDriver({ debugger: {
    async attach() {}, async detach() {},
    async sendCommand(tab, method) { assert.fail(`Unexpected native input: ${method}`); },
  } });
  await assert.rejects(driver.pointer({
    tabId: 7, gesture: 'click', check: async () => {},
    start: async () => {
      const point = operate('pointer-point', { action: 'click', ref, signature: native.signature });
      assert.equal(point.error, manualAction);
      throw new Error(point.error);
    },
  }), { message: manualAction });
});

test('the recorder excludes manual captions while saving a trusted ordinary click', async (t) => {
  const manual = actionButton('Review', ['Pay now']);
  const sensitive = actionButton('API key', ['Open']);
  const ordinary = actionButton('Open details', ['Open']);
  const recorded = [];
  const runtime = { async sendMessage(message) { recorded.push(message); throw new Error('Recorder disconnected'); } };
  const operate = pageFixture(t, [manual, sensitive, ordinary], {
    Element: PageElement, __ainsepRecorder: undefined,
    browser: { runtime }, chrome: { runtime },
  });
  const listeners = new Map();
  document.addEventListener = (name, handler) => listeners.set(name, handler);
  operate('record-start', { recordingId: 'workflow' });
  const click = (target) => listeners.get('click')({ isTrusted: true, composedPath: () => [target] });
  click(manual);
  click(sensitive);
  assert.deepEqual(recorded, []);
  click(ordinary);
  globalThis.browser = undefined;
  click(ordinary);
  const step = {
    type: 'ainsep-recorded-step', id: 'workflow', action: 'click', role: 'button', label: 'Open details', option: undefined,
  };
  assert.deepEqual(recorded, [step, step]);
  await Promise.resolve();
  operate('record-stop', { recordingId: 'workflow' });
});

function inputPage(t, children, hit) {
  const visualViewport = { width: 100, height: 100, scale: 1, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0 };
  const window = { visualViewport };
  window.top = window;
  const operate = pageFixture(t, children, {
    window, visualViewport, innerWidth: 100, innerHeight: 100, HTMLLabelElement: class {},
    KeyboardEvent: class { constructor(type) { this.type = type; } },
  });
  window.document = document;
  document.visibilityState = 'visible';
  document.elementFromPoint = () => hit;
  hit.getBoundingClientRect = () => ({ left: 1, right: 9, top: 1, bottom: 9 });
  hit.contains = (node) => node === hit;
  hit.scrollIntoView = () => {};
  hit.focus = () => { document.activeElement = hit; };
  return operate;
}

test('screenshot points check both actionable ancestors and the hit element', (t) => {
  const hit = new PageElement('span', { attrs: { 'aria-label': 'Details' }, children: ['Save'] });
  const button = actionButton('Review', [hit, 'Pay now']);
  const picture = {
    id: 'picture', rects: [], geometry: [100, 100, 0, 0],
    observer: { takeRecords: () => [] }, points: new Map(),
  };
  globals(t, { __ainsepPicture: picture });
  const operate = inputPage(t, [button], hit);
  const point = () => operate('picture-point', { pictureId: 'picture', point: { x: 5, y: 5 }, slot: 'start' });
  assert.deepEqual(point(), { error: manualAction });
  assert.equal(picture.points.size, 0);
  hit.parentElement = document.body;
  assert.deepEqual(point(), { label: 'Details', role: 'control', x: 5, y: 5 });
  assert.equal(JSON.parse(picture.points.get('start').signature).manualAction, false);
  hit.childNodes[0].nodeValue = 'Pay now';
  assert.deepEqual(point(), { error: manualAction });
});

test('native Enter rechecks the default submit caption before sending any key', async (t) => {
  const field = new PageInput('text', { 'aria-label': 'Note' });
  const submit = new PageInput('submit', { 'aria-label': 'Continue' }, 'Save note');
  field.form = { elements: [field, submit], action: origin };
  const operate = inputPage(t, [field, submit], field);
  const request = { ref: snapshotRefs(operate).Note, key: 'Enter', native: true, action: 'press' };
  const { signature } = operate('inspect', request);
  assert.match(operate('key-verify', { ...request, signature }).error, /Focus moved/);
  assert.deepEqual(operate('key-focus', { ...request, signature }), { focused: true });
  const driver = createInteractionDriver({ debugger: {
    async attach() {}, async detach() {},
    async sendCommand(tab, method) { assert.fail(`Unexpected native input: ${method}`); },
  } });
  await assert.rejects(driver.keyboard({
    tabId: 7, key: 'Enter', check: async () => {},
    prepare: async () => {
      assert.deepEqual(operate('key-focus', { ...request, signature }), { focused: true });
      submit.value = 'Pay now';
    },
    verify: async () => {
      const result = operate('key-verify', { ...request, signature });
      assert.equal(result.error, manualAction);
      throw new Error(result.error);
    },
  }), { message: manualAction });
  assert.deepEqual(operate('inspect', request), { error: manualAction });
});

test('synthetic Enter rechecks a caption after focus and before its click', (t) => {
  const button = actionButton('Review', ['Open details']);
  const operate = inputPage(t, [button], button);
  const request = { ref: snapshotRefs(operate).Review, key: 'Enter', action: 'press' };
  const { signature } = operate('inspect', request);
  const caption = button.childNodes[0];
  const focus = button.focus;
  button.focus = () => { focus(); caption.nodeValue = 'Buy now'; };
  button.dispatchEvent = () => assert.fail('DOM key dispatched after focus changed the caption');
  button.click = () => assert.fail('DOM click dispatched on a manual caption');
  assert.match(operate('act', { ...request, signature }).error, /changed before keyboard input/);

  caption.nodeValue = 'Open details';
  button.focus = focus;
  button.dispatchEvent = ({ type }) => {
    if (type === 'keyup') caption.nodeValue = 'Buy now';
    return true;
  };
  assert.equal(operate('act', { ...request, signature }).dispatched, true);

  let clicks = 0;
  caption.nodeValue = 'Open details';
  button.dispatchEvent = () => true;
  button.click = () => { clicks++; };
  assert.equal(operate('act', { ...request, signature }).dispatched, true);
  assert.equal(clicks, 1);
});

test('inspect and embedded point verification still allow an ordinary file input', (t) => {
  const input = new PageInput('file', { 'aria-label': 'Attachment' });
  input.accept = '';
  const operate = inputPage(t, [input], input);
  const ref = snapshotRefs(operate).Attachment;
  const request = { ref, action: 'upload', files: [{ name: 'note.txt', mimeType: 'text/plain' }] };
  const { label, signature } = operate('inspect', request);
  assert.equal(label, 'Attachment');
  assert.deepEqual(operate('pointer-point', { ...request, signature, forAct: true, frameLocal: true }), { x: 5, y: 5 });
});

test('page text observation searches literally and distinguishes absent, incomplete, and changed targets', (t) => {
  const button = new PageElement('button', { attrs: { 'aria-label': 'Stock [blue]+' }, children: ['Stock [blue]+'] });
  const hidden = new PageElement('div', { matches: ['[hidden]'], children: ['Hidden inventory'] });
  const privateField = new PageElement('div', { attrs: { contenteditable: 'true' }, children: ['Private draft'] });
  const publicText = new PageElement('p', { children: ['Note: sk-abcdefghijklmnop'] });
  const operate = pageFixture(t, [button, hidden, privateField, publicText]);
  const find = (query) => operate('read-find', { query });
  const wait = (values) => operate('wait-probe', values);
  const snap = operate('snapshot', { snapshotId: 'find', maxElements: 10, includeText: true });
  const ref = snap.elements[0].ref;
  assert.equal(snap.text, 'Stock [blue]+ Note: [masked]');
  assert.deepEqual(find(' stock    [blue]+ '), {
    title: 'Fixture [masked]', matches: [{ text: 'Stock [blue]+', ref }], omitted: false,
  });
  for (const phrase of ['Hidden inventory', 'Private draft', 'sk-abcdefghijklmnop', 'Stock blue']) {
    assert.deepEqual(find(phrase).matches, []);
  }
  assert.match(find('   ').error, /short literal/);
  assert.match(find('a'.repeat(181)).error, /short literal/);
  assert.match(operate('read-find', { query: 'Stock', origin: 'https://other.test' }).error, /different site/);
  assert.deepEqual(wait({ query: '[blue]+' }), { matched: true, omitted: false });
  assert.deepEqual(wait({ query: 'Absent phrase' }), { matched: false, omitted: false });
  publicText.childNodes[0].nodeValue = 'x'.repeat(1900) + ' Beyond scan';
  assert.deepEqual(wait({ query: 'Beyond scan' }), { matched: false, omitted: true });

  assert.deepEqual(wait({ ref }), { matched: true, omitted: false });
  button.style.visibility = 'hidden';
  assert.deepEqual(wait({ ref }), { matched: false, omitted: false });
  button.style.visibility = 'visible';
  button.attrs['aria-label'] = 'Replacement';
  assert.match(wait({ ref }).error, /target changed/);
  assert.match(wait({ ref: 'missing' }).error, /fresh snapshot/);
});

test('page extraction returns bounded structured fields, redacts cells, and suppresses cross-site links', (t) => {
  const heading = new PageElement('h2', { children: ['Inventory'] });
  const link = (label, href) => Object.assign(new PageElement('a', { matches: ['a[href]'], children: [label] }), { href });
  const cell = (text, attrs) => new PageElement('td', { attrs, children: [text] });
  const row = (cells) => Object.assign(new PageElement('tr', { children: cells }), { cells });
  const rows = [
    row([cell('Public item'), cell('Private detail', { 'aria-label': 'API key' })]),
    ...Array.from({ length: 9 }, (_, index) => row([cell(`Item ${index + 2}`)])),
  ];
  rows[1].style.display = 'none';
  const table = Object.assign(new PageElement('table', { attrs: { 'aria-label': 'Inventory grid' }, children: rows }), { rows });
  const body = new PageElement('p', { children: ['Section prose.'] });
  const inside = new PageElement('section', { attrs: { 'aria-label': 'Items' }, children: [
    heading, body, table,
    link('Public details', `${origin}/public-details?session=sample#notes`),
    link('Other site details', 'https://other.test/path'),
    link('Local nonmatching link', `${origin}/different-item`),
  ] });
  const publicOnly = new PageElement('p', { children: ['Unrelated outside region'] });
  const sensitive = new PageInput('password', { 'aria-label': 'Password' }, 'test-only value');
  const operate = pageFixture(t, [inside, publicOnly, sensitive]);
  const { elements } = operate('snapshot', { snapshotId: 'extract', maxElements: 20 });
  const ref = elements.find(({ label }) => label === 'Items').ref;
  const privateRef = elements.find(({ manual }) => manual).ref;
  const fields = [
    { name: 'name', kind: 'title' },
    { name: 'heading', kind: 'headings', match: ' INVENTORY ' },
    { name: 'details', kind: 'links', match: 'details' },
    { name: 'rows', kind: 'table', match: 'inventory grid' },
    { name: 'body', kind: 'text', match: 'prose' },
  ];
  assert.deepEqual(operate('extract', { ref, fields }), {
    fields: {
      name: 'Fixture [masked]',
      heading: [{ text: 'Inventory', level: 2 }],
      details: [{ text: 'Public details', path: '/public-details' }],
      rows: [['Public item', ''], ...Array.from({ length: 7 }, (_, index) => [`Item ${index + 3}`])],
      body: 'Section prose.',
    },
    omitted: ['rows'],
  });
  assert.deepEqual(operate('extract', { ref, fields: [{ name: 'body', kind: 'text', match: 'Unrelated' }] }), {
    fields: { body: '' }, omitted: [],
  });
  assert.match(operate('extract', { ref: privateRef, fields }).error, /manual inspection/);
  assert.match(operate('extract', { ref: 'previous:1', fields }).error, /target changed/);
  inside.style.opacity = '0';
  assert.match(operate('extract', { ref, fields }).error, /target changed/);
});

test('page assertions read permitted live control state while detecting a replaced identity', (t) => {
  const checkbox = new PageInput('checkbox', { 'aria-label': 'Notify on completion' });
  const textbox = new PageInput('text', { 'aria-label': 'Display name' }, 'Example');
  const password = new PageInput('password', { 'aria-label': 'Password' }, 'test-only value');
  const operate = pageFixture(t, [checkbox, textbox, password]);
  const { elements } = operate('snapshot', { snapshotId: 'assert', maxElements: 8 });
  const assertState = (ref, condition, value) => operate('verify-ref', { ref, condition, value });
  const [first, second, third] = elements.map(({ ref }) => ref);

  assert.deepEqual(assertState(first, 'unchecked'), { matched: true });
  checkbox.checked = true;
  assert.deepEqual(assertState(first, 'checked'), { matched: true });
  checkbox.indeterminate = true;
  assert.deepEqual(assertState(first, 'unchecked'), { matched: false });
  assert.deepEqual(assertState(first, 'enabled'), { matched: true });
  checkbox.selectors.add(':disabled');
  assert.deepEqual(assertState(first, 'disabled'), { matched: true });
  checkbox.isConnected = false;
  assert.deepEqual(assertState(first, 'visible'), { matched: false });
  assert.deepEqual(assertState(first, 'hidden'), { matched: true });
  assert.deepEqual(assertState(first, 'checked'), { matched: false });

  assert.deepEqual(assertState(second, 'value', 'Example'), { matched: true });
  assert.deepEqual(assertState(second, 'value', 'Different'), { matched: false });
  assert.match(assertState(second, 'checked').error, /does not report a checked state/);
  textbox.attrs['aria-label'] = 'Different control';
  assert.match(assertState(second, 'value', 'Example').error, /element changed/);
  assert.match(assertState(third, 'value', 'test-only value').error, /manual verification/);
  assert.match(assertState('missing', 'visible').error, /fresh snapshot/);
});
