import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { frameChain } from '../../../../src/core/frame-chain.js';
import { frameGeometry } from '../../../../src/core/page/frame-geometry.js';
import { stageFilePiece } from '../../../../src/core/page/file-pieces.js';
import { pageEntry } from '../../../../src/core/page/operations.js';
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
  assert.deepEqual(frameGeometry({ ...args, kind: 'owner-origin', point: { x: 100, y: 4 } }), { x: 47, y: 57 },
    'a box origin does not require the point to be inside either viewport');
  assert.match(frameGeometry({ ...args, origin: 'https://other.test' }).error, /changed sites/);
  assert.deepEqual(frameGeometry({ ...args, origin: 'null' }), { x: 57, y: 69 },
    'a page that writes a blank frame can give it an address');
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
  for (const nestedHit of [null, host]) {
    host.shadowRoot.elementFromPoint = () => nestedHit;
    document.elementFromPoint = () => host;
    assert.deepEqual(frameGeometry(args), { error: 'The embedded frame is covered or moved.' },
      'a shadow hit with no deeper target or the same host cannot verify the frame owner');
  }
  owner.contentWindow = {};
  assert.match(frameGeometry(args).error, /owner could not be verified/);

  window.parent = window;
  assert.match(frameGeometry({ kind: 'parent-index', origin }).error, /moved/);
  window.parent = { length: 2, frames: [{}, window] };
  assert.deepEqual(frameGeometry({ kind: 'parent-index', origin }), { index: 1 });
  window.parent.frames[1] = {};
  assert.match(frameGeometry({ kind: 'parent-index', origin }).error, /could not be located/);
});

test('frame geometry rejects unsafe ancestor styles and points outside either viewport', (t) => {
  const viewport = { scale: 1, offsetLeft: 0, offsetTop: 0 };
  const parent = { matches: () => false, getRootNode: () => ({}) };
  const child = {};
  const bounds = { left: 20, top: 30 };
  const owner = {
    assignedSlot: parent, contentWindow: child, clientWidth: 250, clientHeight: 250, clientLeft: 0, clientTop: 0,
    matches: (selector) => selector === 'iframe, frame', getBoundingClientRect: () => bounds,
  };
  const document = {
    createTreeWalker() {
      const nodes = [owner].values();
      return { nextNode: () => nodes.next().value };
    },
    elementFromPoint: () => owner,
  };
  const frames = [child];
  const baseStyle = { visibility: 'visible', opacity: '1', transform: 'none' };
  let parentStyle = baseStyle;
  globals(t, { window: { frames }, document, visualViewport: viewport, location: { origin },
    NodeFilter: { SHOW_ELEMENT: 1 }, innerWidth: 100, innerHeight: 100,
    getComputedStyle: (node) => node === owner ? baseStyle : parentStyle });
  const probe = (x = 1, y = 2) => frameGeometry({ origin, index: 0, point: { x, y } });
  assert.deepEqual(probe(), { x: 21, y: 32 }, 'missing CSS padding contributes zero on every side');
  for (const [property, value] of Object.entries({
    visibility: 'hidden', opacity: '0', transform: 'matrix(1, 0, 0, 1, 1, 1)', rotate: '1deg', scale: '2',
    translate: '1px', offsetPath: 'path("M 0 0 L 1 1")', zoom: '2',
  })) {
    parentStyle = { ...baseStyle, [property]: value };
    assert.match(probe().error, /hidden or transformed/, `rejects ancestor ${property}`);
  }
  parentStyle = baseStyle;
  const matches = parent.matches;
  parent.matches = () => true;
  assert.match(probe().error, /hidden or transformed/, 'rejects a hidden or inert ancestor');
  parent.matches = matches;
  for (const offset of ['offsetLeft', 'offsetTop']) {
    viewport[offset] = 1;
    assert.match(probe().error, /zoomed viewport/, `rejects a shifted ${offset}`);
    viewport[offset] = 0;
  }
  for (const [x, y] of [[-1, 0], [0, -1], [250, 0], [0, 250], [80, 0], [0, 70]]) {
    assert.match(probe(x, y).error, /outside the viewport/, `rejects out-of-bounds coordinates ${x}, ${y}`);
  }
  bounds.left = -2;
  assert.match(probe().error, /outside the viewport/, 'rejects a projected point left of the parent viewport');
  bounds.top = -3;
  bounds.left = 20;
  assert.match(probe().error, /outside the viewport/, 'rejects a projected point above the parent viewport');
  bounds.top = 30;
  document.elementFromPoint = () => {
    frames[0] = {};
    return owner;
  };
  assert.match(probe().error, /covered or moved/, 'rechecks the indexed window after hit testing');
});

function target() {
  const listeners = new Map();
  return {
    addEventListener(event, fn, { signal }) {
      listeners.set(event, fn);
      signal.addEventListener('abort', () => listeners.delete(event), { once: true });
    },
    emit(event, args) { listeners.get(event)?.(args); },
    listener: (event) => listeners.get(event),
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
  const stalePagehide = window.listener('pagehide');
  action('start', 'next');
  assert.equal(window.count(), 4);
  stalePagehide();
  assert.deepEqual(action('read', 'next'), { position: undefined, click: undefined }, 'a stale pagehide keeps the new session');
  assert.deepEqual(action('stop'), { stopped: false });
  assert.equal(window.count(), 4, 'stale stop leaves the active session connected');
  window.emit('pagehide');
  assert.equal(window.count(), 0);
  assert.deepEqual(action('stop'), { stopped: false });
  action('start');
  assert.deepEqual(action('stop'), { stopped: true });
  assert.equal(window.count(), 0);
});

test('pointer sample reads reject height and scale changes and enforce the rounded age window', (t) => {
  let clock = 100;
  const window = target();
  const document = { ...target(), visibilityState: 'visible' };
  const viewport = { width: 100, height: 80, offsetLeft: 0, offsetTop: 0, scale: 1 };
  globals(t, { window, document, visualViewport: viewport, Element: class {}, performance: { now: () => clock },
    location: { origin }, __ainsepVisualPointer: undefined });
  const probe = (kind) => observeVisualPointer({ kind, origin, id: 'age' });
  probe('start');
  window.emit('pointermove', { isTrusted: true, clientX: 50, clientY: 20, composedPath: () => [document] });
  for (const dimension of ['height', 'scale']) {
    viewport[dimension]++;
    assert.equal(probe('read').position, undefined, `rejects a changed viewport ${dimension}`);
    viewport[dimension]--;
  }
  clock = 99.4;
  assert.equal(probe('read').position, undefined, 'rejects a sample in the future');
  clock = 1900.4;
  assert.deepEqual(probe('read').position, { x: 0.5, y: 0.25, ageMs: 1800 }, 'includes the upper rounded age boundary');
  clock = 1900.6;
  assert.equal(probe('read').position, undefined, 'rejects a sample beyond the rounded age boundary');
  probe('stop');
  assert.deepEqual(probe('read'), {}, 'a stopped session has no readable state');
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
  removeAttribute(name) { delete this.attrs[name]; }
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
  return (kind, values) => pageEntry(kind)({ kind, origin, ...values });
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

test('native Enter guards sensitive, oversized, and non-web forms without a submit control', (t) => {
  const field = new PageInput('text', { 'aria-label': 'Note' });
  const password = new PageInput('password', {});
  const form = { elements: [field, password], action: `${origin}/notes` };
  field.form = form;
  const operate = inputPage(t, [field, password], field);
  const request = { ref: snapshotRefs(operate).Note, key: 'Enter', native: true, action: 'press' };
  const inspect = () => operate('inspect', request);
  const manualSubmit = 'Submit this form manually.';

  assert.equal(inspect().error, manualSubmit, 'a password field in the form requires manual submission');
  form.elements = [field, ...Array.from({ length: 159 }, () => new PageInput('text', {}))];
  assert.equal(inspect().label, 'Note', 'a same-origin form with exactly 160 ordinary controls passes inspection');
  form.elements.push(new PageInput('text', {}));
  assert.equal(inspect().error, manualSubmit, 'a form with 161 ordinary controls requires manual submission');
  form.elements = [field];
  form.action = 'https://other.test/notes';
  assert.equal(inspect().label, 'Note', 'allow a cross-origin web form');
  form.action = 'mailto:notes@example.test';
  assert.equal(inspect().error, manualSubmit, 'a non-web form requires manual submission');
});

test('native Enter follows the submit control guard', (t) => {
  const field = new PageInput('text', { 'aria-label': 'Note' });
  const submit = new PageInput('submit', { 'aria-label': 'Save note' }, 'Save note');
  const form = new PageElement('form', { children: [field, submit] });
  form.action = `${origin}/notes`;
  form.elements = [field, submit];
  form.querySelector = (selector) => form.elements.find((control) => control.matches(selector)) ?? null;
  field.form = form;
  submit.form = form;
  const operate = inputPage(t, [form], field);
  const request = { ref: snapshotRefs(operate).Note, key: 'Enter', native: true, action: 'press' };
  const { signature } = operate('inspect', request);
  assert.deepEqual(operate('key-focus', { ...request, signature }), { focused: true },
    'an enabled same-origin submit control permits focus for the native press');
  assert.deepEqual(operate('key-verify', { ...request, signature }), { focused: true },
    'the native press passes final verification');

  submit.selectors.add(':disabled');
  assert.equal(operate('key-verify', { ...request, signature }).error, 'The element is disabled.',
    'a disabled submit control returns its own action error');
});

test('native keys require a visible document and main-page control', (t) => {
  const button = actionButton('Details', []);
  const operate = inputPage(t, [button], button);
  const request = { ref: snapshotRefs(operate).Details, key: 'Enter', native: true, action: 'press' };
  const inspect = () => operate('inspect', request);
  const mainPageError = 'Native keys need a visible, main-page control.';

  window.top = {};
  assert.equal(inspect().error, mainPageError, 'native keys reject a control in an embedded document');
  window.top = window;
  document.visibilityState = 'hidden';
  assert.equal(inspect().error, mainPageError, 'native keys reject a control in a hidden main-page document');
  document.visibilityState = 'visible';
  button.style.visibility = 'hidden';
  assert.equal(inspect().error, 'The element is no longer visible. Take a fresh snapshot.',
    'the element visibility guard handles a hidden control in a visible document');
});

test('native Backspace and Delete require a writable text field', (t) => {
  const button = actionButton('Details', []);
  const readonly = new PageInput('text', { 'aria-label': 'Note' });
  readonly.readOnly = true;
  const operate = inputPage(t, [button, readonly], button);
  const refs = snapshotRefs(operate);
  const error = 'Choose a writable text field for text deletion.';
  for (const key of ['Backspace', 'Delete']) {
    const request = { key, native: true, action: 'press' };
    assert.equal(operate('inspect', { ...request, ref: refs.Details }).error, error, `${key} rejects a button`);
    assert.equal(operate('inspect', { ...request, ref: refs.Note }).error, error, `${key} rejects a read-only input`);
  }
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

test('pattern search returns nodes and text with context while skipping private content', (t) => {
  const nav = new PageElement('nav', { attrs: { 'aria-label': 'Docs' }, children: [
    new PageElement('p', { children: ['Release 12 notes'] }),
    new PageInput('password', { 'aria-label': 'Password' }, 'Release 12 secret'),
  ] });
  const nested = new PageElement('nav', { attrs: { 'aria-label': 'One' }, children: [
    new PageElement('nav', { attrs: { 'aria-label': 'Two' }, children: [
      new PageElement('nav', { attrs: { 'aria-label': 'Three' }, children: [
        new PageElement('p', { children: ['Release 12 deep'] }),
      ] }),
    ] }),
  ] });
  const operate = pageFixture(t, [nav, nested]);
  const result = operate('pattern-find', { pattern: 'Release\\s+1\\d', snapshotId: 'pattern' });
  const contexts = result.matches.filter(({ text }) => text).map(({ context }) => context);
  assert.deepEqual(contexts, ['navigation Docs', 'navigation One > navigation Two > navigation Three']);
  assert.ok(!JSON.stringify(result).includes('secret'), 'a sensitive value is never searched or returned');
  assert.deepEqual(operate('pattern-find', { pattern: '(' }), { error: 'Invalid search pattern.' });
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
  assert.match(find('   ').error, /literal search term/);
  assert.deepEqual(find('a'.repeat(181)).matches, []);
  assert.match(operate('read-find', { query: 'Stock', origin: 'https://other.test' }).error, /different site/);
  assert.deepEqual(wait({ query: '[blue]+' }), { matched: true, omitted: false });
  assert.deepEqual(wait({ query: 'Absent phrase' }), { matched: false, omitted: false });
  publicText.childNodes[0].nodeValue = 'x'.repeat(1900) + ' Beyond scan';
  assert.deepEqual(wait({ query: 'Beyond scan' }), { matched: false, omitted: true });
  assert.deepEqual(wait({ query: 'x'.repeat(1900) }), { matched: true, omitted: false });

  assert.deepEqual(wait({ ref }), { matched: true, omitted: false });
  button.style.visibility = 'hidden';
  assert.deepEqual(wait({ ref }), { matched: false, omitted: false });
  button.style.visibility = 'visible';
  button.attrs['aria-label'] = 'Replacement';
  assert.match(wait({ ref }).error, /target changed/);
  assert.match(wait({ ref: 'missing' }).error, /fresh snapshot/);
  assert.match(wait({ ref: 'missing', origin: 'null' }).error, /fresh snapshot/,
    'a blank frame that its page gave an address is read');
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
      rows: [['Public item', ''], ...Array.from({ length: 8 }, (_, index) => [`Item ${index + 3}`])],
      body: 'Section prose.',
    },
    omitted: [],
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

test('extraction keeps a byte budget per reply and skips hidden or invalid candidates', (t) => {
  const hiddenHeading = new PageElement('h1', { matches: ['[hidden]'], children: ['Hidden'] });
  const customHeading = new PageElement('div', { matches: ['[role=heading]'],
    attrs: { 'aria-level': '9', 'aria-label': 'Custom heading' } });
  const headings = Array.from({ length: 12 }, (_, i) => new PageElement('h2', { children: [`Heading ${i}`] }));
  const privateLink = Object.assign(new PageElement('a', { matches: ['a[href]'], children: ['Account link'] }),
    { href: 'https://name:pass@fixture.test/account' });
  const badLink = Object.assign(new PageElement('a', { matches: ['a[href]'], children: ['Invalid link'] }),
    { href: 'https://[' });
  const prose = new PageElement('p', { children: Array.from({ length: 40 }, () => '文'.repeat(401)) });
  const operate = pageFixture(t, [hiddenHeading, customHeading, ...headings, privateLink, badLink, prose]);
  const read = (kind) => operate('extract', { fields: [{ name: 'content', kind }] });
  const result = read('headings');
  assert.equal(result.fields.content.length, 13, 'returns every structured item that fits');
  assert.deepEqual(result.fields.content[0], { text: 'Custom heading' }, 'drops an out-of-range level and skips the hidden heading');
  assert.deepEqual(result.omitted, []);
  assert.deepEqual(read('links'), { fields: { content: [] }, omitted: [] }, 'omits URLs with credentials or invalid syntax');
  const text = operate('extract', { fields: [{ name: 'content', kind: 'text', match: '文' }] });
  assert.equal(text.fields.content, Array(26).fill('文'.repeat(401)).join(' '),
    'counts encoded bytes and keeps only whole text parts within budget');
  assert.deepEqual(text.omitted, ['content'], 'reports over-budget text');
  assert.deepEqual(text.omissions, { content: [{ reason: 'limit', count: 14, next: 26 }] });
});

test('reference identity ignores expanded state changes but keeps the current public state', (t) => {
  const link = Object.assign(new PageElement('a', { matches: ['a[href]'], attrs: {
    'aria-label': 'Reports', 'aria-expanded': 'false', 'aria-selected': 'true', 'aria-required': 'false',
  } }), { href: `${origin}/reports?session=value#top`, readOnly: true });
  const operate = pageFixture(t, [link]);
  const ref = snapshotRefs(operate).Reports;
  assert.deepEqual(operate('read-ref', { ref }), {
    tag: 'a', role: 'link', label: 'Reports', disabled: false, manual: false, href: '/reports',
    selected: true, required: false, readOnly: true, checked: undefined, expanded: false, inputType: undefined,
  }, 'public reference state includes only the same-origin path and supported state');
  link.attrs['aria-expanded'] = 'true';
  assert.deepEqual(operate('verify-ref', { ref, condition: 'enabled' }), { matched: true },
    'a change in the expanded state does not change the identity');
  assert.match(operate('read-ref', { ref }).error, /element changed/, 'a normal read still requires the whole snapshot signature');
  assert.match(operate('verify-ref', { ref, condition: 'value' }).error, /Choose an editable text field/,
    'an unchanged control identity does not make it an editable field');
});

function box(...edges) {
  const [left, top, right, bottom] = edges;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function capturePage(t, markup = '', { computedStyle = (window, node) => window.getComputedStyle(node) } = {}) {
  const { window } = new JSDOM(`<!doctype html><body>${markup}`, {
    url: `${origin}/start`, pretendToBeVisual: true,
  });
  const { document } = window;
  const viewport = Object.assign(new window.EventTarget(), {
    width: 100, height: 100, offsetLeft: 0, offsetTop: 0, scale: 1, pageLeft: 0, pageTop: 0,
  });
  const timers = new Map();
  const observers = [];
  // jsdom supplies selectors, style and label associations. Stub the geometry it cannot measure.
  window.Element.prototype.getBoundingClientRect = () => box(1, 1, 9, 9);
  window.Element.prototype.getClientRects = () => [];
  window.Range.prototype.getClientRects = function rects() {
    return this.startContainer.rects ?? [];
  };
  Object.defineProperty(document, 'scrollingElement', { value: { scrollWidth: 100, scrollHeight: 300 } });
  document.getAnimations = () => [];
  document.fonts = Object.assign(new window.EventTarget(), { status: 'loaded' });
  document.body.getClientRects = () => [box(0, 0, 100, 300)];
  class MutationObserver {
    roots = [];
    pending = [];

    constructor(invalidate) {
      this.invalidate = invalidate;
      observers.push(this);
    }

    observe(root) { this.roots.push(root); }
    takeRecords() { return this.pending.splice(0); }
    disconnect() { this.roots.length = 0; }
  }
  globals(t, {
    document, window, location: window.location, visualViewport: viewport, innerWidth: 100, innerHeight: 100,
    scrollX: 0, scrollY: 0, devicePixelRatio: 2, MutationObserver, chrome: undefined,
    __ainsepDocumentNodes: undefined, __ainsepPicture: undefined, __ainsepFullPageCapture: undefined,
    setTimeout: (callback, delay) => { timers.set(callback, delay); return callback; },
    clearTimeout: (callback) => { timers.delete(callback); },
    // jsdom does not compute pseudo-element styles; supply them only for the generated-content test.
    getComputedStyle: (node, pseudo) => pseudo ? node[pseudo] ?? { content: 'none' } : computedStyle(window, node),
    ...Object.fromEntries([
      'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement', 'HTMLTextAreaElement',
      'HTMLLabelElement', 'HTMLOptionElement', 'Event', 'AbortController',
    ].map((name) => [name, window[name]])),
  });
  t.after(() => {
    delete document.body.childNodes;
    window.close();
  });
  const operate = (kind, values) => pageEntry(kind)({ kind, origin, ...values });
  const get = (id) => document.getElementById(id);
  return { operate, get, viewport, window, observers, timers };
}

function captureElement(tag, children = [], display) {
  const element = document.createElement(tag);
  element.append(...children);
  if (display) element.style.display = display;
  return element;
}

function captureButton(label) {
  const node = captureElement('button');
  node.setAttribute('aria-label', label);
  node.getClientRects = () => [node.getBoundingClientRect()];
  return node;
}

function captureInput(type, label) {
  const node = captureElement('input');
  node.type = type;
  if (label) node.setAttribute('aria-label', label);
  return node;
}

test('screenshot masking clips and deduplicates private boxes and protects the pointer path', (t) => {
  const { operate, window, observers, timers } = capturePage(t);
  const publicButton = captureButton('Details');
  publicButton.getBoundingClientRect = () => box(-3.5, 8.5, 20.2, 30.2);
  const input = captureInput('text', 'Notes');
  input.getClientRects = () => [box(42, 40, 48, 45)];
  const host = captureElement('private-widget');
  host.getClientRects = () => [box(40, 38, 55, 52), box(40, 38, 55, 52), box(105, 20, 109, 30)];
  const text = captureElement('p', ['Bearer abcdefghijklmno']);
  text.childNodes[0].rects = [box(90, 91, 109, 110)];
  document.body.append(publicButton, input, host, text);
  const refs = snapshotRefs(operate);
  const args = { pictureId: 'capture', elementRef: refs.Details };
  assert.deepEqual(operate('mask', args), {
    rects: [[40, 38, 15, 14], [90, 91, 10, 9]], width: 100, height: 100, x: 0, y: 0, pixelRatio: 2,
    picture: { ready: true }, selection: { x: 0, y: 8, width: 21, height: 23 },
    elementGeometry: [-3.5, 8.5, 20.2, 30.2], target: { role: 'button', label: 'Details' },
  }, 'returns clipped masks and preserves element selection coordinates');
  assert.match(operate('mask', { elementRef: refs.Notes }).error, /outside a masked region/, 'a selected element cannot be inside a mask');
  assert.match(operate('picture-point', {
    pictureId: 'capture', slot: 'drag', point: { x: 1, y: 44 }, otherPoint: { x: 80, y: 44 },
  }).error, /masked part/, 'rejects a drag which crosses a mask between its endpoints');
  assert.match(operate('picture-point', {
    pictureId: 'capture', slot: 'start', point: { x: -1, y: 44 },
  }).error, /outside the viewport/, 'rejects an out-of-bounds screenshot point before hit testing');
  assert.deepEqual(operate('mask', args).picture, { ready: true }, 'reuses the existing picture observer');
  assert.equal(observers.length, 1, 'the picture id installs a single observer');
  window.dispatchEvent(new Event('scroll'));
  assert.equal(timers.size, 0, 'a scroll cancels the picture expiry timer');
  assert.match(operate('picture-point', {
    pictureId: 'capture', slot: 'start', point: { x: 5, y: 5 },
  }).error, /screenshot or viewport changed/, 'scroll invalidates the screenshot coordinates');
});

test('viewport masking accepts exactly 200,000 visited nodes', (t) => {
  // The scan also visits the body itself.
  const { operate } = capturePage(t);
  // Reuse a DOM comment to check the traversal boundary without allocating 200,000 nodes.
  const comments = Array(199_999).fill(document.createComment('fixture'));
  Object.defineProperty(document.body, 'childNodes', { value: comments, configurable: true });
  assert.deepEqual(operate('mask').rects, [], '200,000 visited nodes fit the traversal budget');
  comments.push(document.createComment('one more node'));
  assert.equal(operate('mask').error, 'This page is too large to prepare a masked preview.',
    'the 200,001st visited node exceeds the traversal budget');
});

test('a large page with a private field on screen is masked, not refused', (t) => {
  const { operate, get } = capturePage(t, '<input id="field" type="password">loose text');
  const extra = Array(30_000).fill(document.createComment('fixture'));
  Object.defineProperty(document.body, 'childNodes', { value: [...document.body.childNodes, ...extra], configurable: true });
  get('field').getClientRects = () => [box(10, 10, 60, 30)];
  assert.deepEqual(operate('mask').rects, [[10, 10, 50, 20]]);
});

test('content under display:none is neither counted nor scanned', (t) => {
  const { operate, get } = capturePage(t, '<div hidden><p id="secret">4111 1111 1111 1111</p></div>');
  get('secret').getClientRects = () => assert.fail('A node under display:none was measured.');
  assert.deepEqual(operate('mask').rects, []);
});

// Each piece gets its own box, so the returned rectangles name the text nodes that were masked.
function textBoxes(elements) {
  const nodes = elements.flatMap(function textNodes(node) {
    return node.nodeType === 3 ? [node] : [...node.childNodes].flatMap(textNodes);
  });
  nodes.forEach((node, index) => (node.rects = [box(index * 5, 0, index * 5 + 4, 4)]));
}

function inline(tag, children, display = 'inline') {
  return captureElement(tag, children, display);
}

function maskedPieces(operate, elements) {
  textBoxes(elements);
  document.body.append(...elements);
  return operate('mask').rects.map(([left]) => left / 5);
}

test('a card number or token split across inline elements masks every node that holds part of it', (t) => {
  const { operate } = capturePage(t);
  const elements = [
    captureElement('p', ['Card ', inline('b', ['4111 1111']), ' \n ', inline('b', ['1111 1111'])]),
    captureElement('p', [inline('span', ['4111'], 'inline-block'), inline('span', ['111111111111'])]),
    captureElement('p', ['Key sk-abc', inline('i', ['defgh'], 'contents'), inline('em', ['ijklmnop'])]),
    captureElement('p', ['Authorization:', inline('span', ['Bearer']), inline('code', ['abcdefghijklmnop'])]),
  ];
  // Pieces 0 and 9 are labels, and piece 2 is the white space between the halves of the first number.
  assert.deepEqual(maskedPieces(operate, elements), [1, 2, 3, 4, 5, 6, 7, 8, 10, 11]);
});

test('the items of a flex row join into one line, but blocks and flex columns do not', (t) => {
  const { operate } = capturePage(t);
  const groups = () => [captureElement('div', ['4111 1111 ']), captureElement('div', ['1111 1111'])];
  const row = inline('div', groups(), 'flex');
  const column = inline('div', groups(), 'flex');
  column.style.flexDirection = 'column';
  const block = captureElement('div', groups());
  assert.deepEqual(maskedPieces(operate, [row, column, block]), [0, 1]);
});

test('masking joins the default flex row and handles text directly under the document element', (t) => {
  const { operate } = capturePage(t, '', {
    computedStyle(window, node) {
      const style = window.getComputedStyle(node);
      // Exercise the default row direction when the style omits the optional computed value.
      return node.id === 'default-flex' ? { display: style.display } : style;
    },
  });
  const row = flexRow(['4111 1111 ', '1111 1111']);
  row.id = 'default-flex';
  const rootText = document.createTextNode('Bearer abcdefghijklmno');
  rootText.rects = [box(15, 5, 19, 9)];
  textBoxes([row]);
  document.body.append(row);
  document.documentElement.append(rootText);
  assert.deepEqual(operate('mask', { fullPage: { phase: 'start', id: 'root-text' } }).rects, [
    [15, 5, 4, 4], [0, 0, 4, 4], [5, 0, 4, 4],
  ]);
});

test('joining lines keeps whole values masked and leaves ordinary split words readable', (t) => {
  const { operate } = capturePage(t);
  const elements = [
    // A trailing label removes the word boundary from the joined text, so the single node has to match by itself.
    captureElement('p', ['4111111111111111', inline('span', ['Expires'])]),
    // The source line break renders as a space.
    captureElement('p', ['4111 1111\n1111 1111']),
    captureElement('p', ['task-', inline('mark', ['runner-configuration'])]),
    captureElement('p', ['Order 123456 ', inline('span', ['']), inline('b', ['of 7'])]),
    // Two text nodes in one inline element share its line.
    captureElement('p', [inline('b', ['one ', inline('i', ['two']), ' three'])]),
  ];
  assert.deepEqual(maskedPieces(operate, elements), [0, 2]);
});

test('viewport masking accepts exactly 128 disjoint private boxes', (t) => {
  const { operate } = capturePage(t);
  const controls = Array.from({ length: 129 }, (_, index) => {
    const input = captureInput('text');
    const x = (index % 16) * 3;
    const y = Math.floor(index / 16) * 3;
    input.getClientRects = () => [box(x, y, x + 1, y + 1)];
    return input;
  });
  const extra = controls.pop();
  document.body.append(...controls);
  assert.equal(operate('mask').rects.length, 128, 'all 128 disjoint private boxes are retained');
  document.body.append(extra);
  assert.equal(operate('mask').error, 'Too many visible regions to mask reliably.',
    'the 129th disjoint private box exceeds the mask budget');
});

test('passing the box budget refuses at once, before a later box can swallow the earlier ones', (t) => {
  const { operate } = capturePage(t);
  const halves = [inline('b', ['4111 1111 ']), inline('b', ['1111 1111'])];
  halves[0].childNodes[0].rects = [box(0, 0, 100, 100)];
  const controls = Array.from({ length: 129 }, (_, index) => {
    const input = captureInput('password');
    const x = (index % 16) * 3;
    const y = Math.floor(index / 16) * 3;
    input.getClientRects = () => [box(x, y, x + 1, y + 1)];
    return input;
  });
  document.body.append(captureElement('p', [...halves, ...controls]));
  assert.equal(operate('mask').error, 'Too many visible regions to mask reliably.');
});

function flexRow(values) {
  return inline('div', values.map((value) => captureElement('div', [value])), 'flex');
}

test('figures in neighbouring boxes stay readable unless they make a card number', (t) => {
  const { operate } = capturePage(t);
  const elements = [
    flexRow(['15', '16', '17', '18', '19', '20', '21']),
    flexRow(['1024', '2048', '4096', '8192', '16384']),
    flexRow(['4111', '1111', '1111', '1112']),
  ];
  assert.deepEqual(maskedPieces(operate, elements), []);
});

test('a card number in neighbouring boxes is masked alone, beside other figures, or in another grouping', (t) => {
  const { operate } = capturePage(t);
  const elements = [
    flexRow(['3782', '822463', '10005']),
    // The expiry month and the row number join the digits, so only the groups of four still make a card number.
    flexRow(['4111', '1111', '1111', '1111', '12/27']),
    flexRow(['7', '4111 1111 ', '1111 1111']),
  ];
  assert.deepEqual(maskedPieces(operate, elements), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('a full-page capture keeps watching content under display:none, which a resize can reveal', (t) => {
  const { operate, window } = capturePage(t);
  const input = captureInput('password');
  input.getClientRects = () => [];
  const menu = inline('div', [inline('div', [input])], 'none');
  document.body.append(menu);
  assert.deepEqual(operate('mask', { fullPage: { phase: 'start', id: 'menu' } }).rects, []);
  input.getClientRects = () => [box(10, 10, 20, 20)];
  window.dispatchEvent(new Event('resize'));
  assert.match(operate('mask', { fullPage: { phase: 'finish', id: 'menu' } }).error, /page shifted/);
});

test('hidden text does not break up a value around it, and is still matched on its own', (t) => {
  const { operate } = capturePage(t);
  const halves = () => [inline('b', ['4111 1111 ']), inline('b', ['1111 1111'])];
  const [first, second] = halves();
  const visible = captureElement('p', [first, inline('span', ['copy'], 'none'), second]);
  const hidden = inline('div', halves(), 'none');
  textBoxes([visible, hidden]);
  document.body.append(visible, hidden);
  const { rects } = operate('mask', { fullPage: { phase: 'start', id: 'hidden-text' } });
  assert.deepEqual(rects.map(([left]) => left / 5), [0, 2, 3, 4]);
});

test('the mask scan reads the labels of a tree once instead of asking each element for its own', (t) => {
  const { operate, get } = capturePage(t, `
    <button>Show</button><button id="reveal">Reveal</button><button>Copy</button>
    <label for="reveal">Password</label><label for="reveal">Password</label>`);
  const query = document.querySelectorAll.bind(document);
  const search = t.mock.method(document, 'querySelectorAll', query);
  for (const button of query('button')) {
    Object.defineProperty(button, 'labels', { get: () => assert.fail('the scan asked one element for its labels') });
  }
  get('reveal').getClientRects = () => [box(10, 10, 20, 20)];
  assert.deepEqual(operate('mask').rects, [[10, 10, 10, 10]]);
  assert.deepEqual(search.mock.calls.map(({ arguments: args }) => args), [['label']]);
});

test('boxes added by joining the last line count against the budget', (t) => {
  const { operate } = capturePage(t);
  const controls = Array.from({ length: 128 }, (_, index) => {
    const input = captureInput('password');
    const x = (index % 16) * 3;
    const y = Math.floor(index / 16) * 3;
    input.getClientRects = () => [box(x, y, x + 1, y + 1)];
    return input;
  });
  const halves = [inline('b', ['4111 1111 ']), inline('b', ['1111 1111'])];
  halves[0].childNodes[0].rects = [box(50, 50, 60, 60)];
  document.body.append(...controls, captureElement('p', halves));
  assert.equal(operate('mask').error, 'Too many visible regions to mask reliably.');
});

test('full-page masking accepts exactly 50,000 layout boxes', (t) => {
  const { operate } = capturePage(t);
  const element = captureElement('span');
  const rect = box(10, 10, 11, 11);
  // The body in capturePage contributes one layout box.
  const rects = Array(49_999).fill(rect);
  element.getClientRects = () => rects;
  document.body.append(element);
  const start = () => operate('mask', { fullPage: { phase: 'start', id: 'layout-limit' } });
  assert.deepEqual(start().rects, [], '50,000 layout boxes fit the full-page geometry budget');
  rects.push(rect);
  assert.equal(start().error, 'This page is too large to prepare a masked preview.',
    'the 50,001st layout box exceeds the full-page geometry budget');
});

test('full-page masking keeps the capture watch through stable resizes and closes it on finish', (t) => {
  const { operate, window, observers, timers } = capturePage(t);
  const input = captureInput('text', 'Notes');
  input.getClientRects = () => [box(10, 150, 25, 170)];
  const host = captureElement('div');
  host.attachShadow({ mode: 'open' });
  document.body.append(input, host);
  const phase = (phase, id = 'full') => operate('mask', { fullPage: { phase, id } });
  assert.deepEqual(phase('position'), { x: 0, y: 0 }, 'position reads the document scroll coordinates');
  assert.deepEqual(phase('start'), {
    rects: [[10, 150, 15, 20]], width: 100, height: 100, x: 0, y: 0,
    documentSize: { width: 100, height: 300 }, pixelRatio: 2,
  }, 'full-page masks use document bounds outside the viewport');
  assert.deepEqual(observers[0].roots, [document, host.shadowRoot], 'watches both the document and open shadow roots');
  window.dispatchEvent(new Event('resize'));
  assert.equal(globalThis.__ainsepFullPageCapture.changed, false, 'a resize with stable mask geometry does not invalidate the capture');
  assert.deepEqual(phase('finish').rects, [[10, 150, 15, 20]], 'a stable capture can finish');
  assert.equal(globalThis.__ainsepFullPageCapture, undefined, 'finish removes the capture state');
  assert.equal(timers.size, 0, 'finish clears the capture timeout');
  phase('start');
  assert.deepEqual(phase('cancel', 'other'), { cancelled: true }, 'a mismatched cancel remains idempotent');
  assert.equal(timers.size, 1, 'a mismatched cancel keeps the active capture');
  input.getClientRects = () => [box(10, 151, 25, 171)];
  window.dispatchEvent(new Event('resize'));
  assert.match(phase('finish').error, /page shifted/, 'a resize with moved masks invalidates the capture');
  assert.deepEqual(phase('cancel'), { cancelled: true }, 'a matching cancel closes the capture');
  assert.equal(timers.size, 0, 'matching cancellation clears the capture timeout');
});

test('full-page masking rejects unstable layouts and changed finish geometry', (t) => {
  const { operate, viewport, observers } = capturePage(t);
  const node = captureElement('div');
  node.getClientRects = () => [box(10, 10, 15, 15)];
  document.body.append(node);
  const phase = (phase) => operate('mask', { fullPage: { phase, id: 'unstable' } });
  viewport.offsetTop = 1;
  const unsupported = /visible document without pinch zoom/;
  assert.match(phase('start').error, unsupported, 'rejects a shifted viewport');
  viewport.offsetTop = 0;
  viewport.width = 99;
  assert.match(phase('start').error, unsupported, 'rejects a scrollbar that takes layout space');
  viewport.width = 99.6;
  assert.equal(phase('start').error, undefined, 'accepts the fractional viewport of a zoomed page');
  phase('cancel');
  observers.length = 0;
  viewport.width = 100;
  document.fonts.status = 'loading';
  assert.match(phase('start').error, /running animations or loading fonts/, 'rejects loading fonts');
  document.fonts.status = 'loaded';
  document.getAnimations = () => [{ playState: 'running' }];
  assert.match(phase('start').error, /running animations or loading fonts/, 'rejects an animation in progress');
  document.getAnimations = () => [];
  node.style.position = 'sticky';
  assert.match(phase('start').error, /fixed, sticky or deferred content/, 'rejects sticky elements');
  node.style.removeProperty('position');
  node['::after'] = { content: '"Overlay"', position: 'fixed' };
  assert.match(phase('start').error, /fixed, sticky or deferred content/, 'rejects fixed generated content');
  delete node['::after'];
  phase('start');
  observers[0].pending.push({});
  assert.match(phase('finish').error, /page shifted/, 'pending mutation records invalidate finish');
  phase('start');
  node.getClientRects = () => [box(10, 11, 15, 16)];
  assert.match(phase('finish').error, /page shifted/, 'finish rejects changed layout geometry without a pending mutation');
  assert.equal(globalThis.__ainsepFullPageCapture, undefined, 'the observer is closed before comparing finish geometry');
});

test('pointer verification checks the original hit before translating through a native frame', (t) => {
  const field = new PageInput('password', { 'aria-label': 'Password' });
  const nested = actionButton('Other action', []);
  const boundary = new PageElement('iframe');
  const button = actionButton('Main action', [field, nested, boundary]);
  const operate = inputPage(t, [button], button);
  const ref = snapshotRefs(operate)['Main action'];
  const action = 'click';
  const { signature } = operate('pointer-inspect', { ref, action });
  const point = (options) => operate('pointer-point', { ref, action, signature, ...options });

  document.elementFromPoint = () => boundary;
  assert.match(point().error, /without a verified target/, 'the initial native hit cannot cross a frame boundary');
  document.elementFromPoint = () => field;
  assert.match(point().error, /sensitive control/, 'a sensitive descendant blocks the native pointer');
  document.elementFromPoint = () => nested;
  assert.match(point().error, /different control/, 'a different interactive descendant cannot receive the click');

  const frame = new PageElement('iframe');
  frame.getBoundingClientRect = () => box(30, 40, 80, 90);
  frame.clientLeft = 1;
  frame.clientTop = 2;
  frame.contains = (node) => node === frame;
  frame.style.transform = 'none';
  const parent = {
    visualViewport,
    document: { elementFromPoint: () => frame },
    getComputedStyle: (node) => node.style,
  };
  parent.top = parent;
  window.top = parent;
  window.parent = parent;
  document.elementFromPoint = () => button;
  assert.match(point().error, /covered, out of view/, 'a missing frame owner cannot be translated');
  window.frameElement = frame;
  assert.deepEqual(point({ frameLocal: true }), { x: 5, y: 5 }, 'local coordinates stay in the current frame');
  assert.deepEqual(point(), { x: 36, y: 47 }, 'adds frame position and border before checking the parent hit');
  frame.style.paddingLeft = '4px';
  frame.style.paddingTop = '5px';
  assert.deepEqual(point(), { x: 40, y: 52 });
  frame.style.translate = '2px';
  assert.match(point().error, /transformed frame/);
  frame.style.translate = 'none';
  frame.style.scale = '2';
  assert.match(point().error, /transformed frame/, 'a scaled frame cannot use native viewport coordinates');
  frame.style.scale = 'none';
  frame.style.rotate = '1deg';
  assert.match(point().error, /transformed frame/, 'a rotated frame cannot use native viewport coordinates');
  frame.style.rotate = 'none';
  frame.style.zoom = '2';
  assert.match(point().error, /transformed frame/, 'a CSS-zoomed frame cannot use native viewport coordinates');
  frame.style.zoom = '1';
  visualViewport.offsetLeft = 1;
  assert.match(point().error, /transformed frame/, 'a shifted visual viewport blocks the native pointer');
});

test('approved checkbox actions recheck the local point before dispatching', (t) => {
  const input = new PageInput('checkbox', { 'aria-label': 'Include notes' });
  const operate = inputPage(t, [input], input);
  let clicks = 0;
  input.click = () => { clicks++; input.checked = true; };
  const request = { ref: snapshotRefs(operate)['Include notes'], action: 'check', checked: true };
  const { signature } = operate('inspect', request);
  assert.match(operate('act', { ...request, signature, requireLocalPoint: { x: 1, y: 5 } }).error,
    /moved after its position was verified/, 'a stale local point prevents the click');
  assert.match(operate('act', { ...request, signature, requireLocalPoint: { x: 5, y: NaN } }).error,
    /moved after its position was verified/, 'non-finite coordinates do not qualify as an approved point');
  assert.equal(clicks, 0, 'the local point guards run before side effects');
  assert.deepEqual(operate('act', { ...request, signature, requireLocalPoint: { x: 5, y: 5 } }), {
    dispatched: true, checked: true, observed: 'The control reports the requested state.',
  }, 'an approved point clicks and reports the live state');
  const current = operate('snapshot', { snapshotId: 'checked-now', maxElements: 1 }).elements[0].ref;
  const approved = operate('inspect', { ...request, ref: current }).signature;
  assert.deepEqual(operate('act', { ...request, ref: current, signature: approved }), {
    dispatched: false, checked: true, observed: 'The control already has the requested state.',
  }, 'an already checked box needs no dispatch');
  assert.equal(clicks, 1, 'the box was clicked only to change its state');
});

test('uploads enforce file count and accept rules before dispatching input and change', (t) => {
  const input = new PageInput('file', { 'aria-label': 'Attachment' });
  input.accept = '.txt, image/*, application/pdf';
  const operate = inputPage(t, [input], input);
  class DataTransfer {
    files = [];
    items = { add: (file) => {
      this.files.push(file);
      return { kind: 'file', type: file.type, getAsFile: () => file };
    } };
  }
  globals(t, { DataTransfer });
  const events = [];
  input.dispatchEvent = (event) => { events.push(event.type); return true; };
  const request = { ref: snapshotRefs(operate).Attachment, action: 'upload' };
  const txt = { name: 'Readme.TXT', mimeType: 'text/plain', data: 'aGk=' };
  const png = { name: 'diagram.png', mimeType: 'image/png', data: 'aGk=' };
  const pdf = { name: 'report.pdf', mimeType: 'application/pdf', data: 'aGk=' };
  const inspect = (files) => operate('inspect', { ...request, files });
  assert.match(inspect([]).error, /number of files/, 'rejects an empty upload');
  assert.match(inspect([txt, pdf]).error, /number of files/, 'a single-file control rejects multiple attachments');
  assert.match(inspect([{ ...pdf, mimeType: 'application/json' }]).error, /selected file types/, 'rejects a MIME type outside the rules');
  input.multiple = true;
  assert.match(inspect([txt]).error, /target changed/, 'enabling multiple files also changes the snapshot signature');
  request.ref = snapshotRefs(operate).Attachment;
  const files = [txt, png, pdf];
  const { signature } = inspect(files);
  assert.deepEqual(operate('act', { ...request, files, signature }), {
    dispatched: true, observed: 'The file input reflects the selected attachments.',
  }, 'matches extension, wildcard MIME and exact MIME rules and dispatches the selected files');
  assert.deepEqual(input.files.map(({ name, type }) => [name, type]), files.map(({ name, mimeType }) => [name, mimeType]),
    'preserves file order, names and MIME types');
  assert.deepEqual(events, ['input', 'change'], 'dispatches input before change');
  input.dispatchEvent = (event) => {
    if (event.type === 'change') input.files = [];
    return true;
  };
  assert.deepEqual(operate('act', { ...request, files, signature }), {
    dispatched: true, observed: 'The page changed the file input after attachment.',
  }, 'detects a change listener clearing the attached files');
  input.dispatchEvent = () => true;
  // A large file reaches the document ahead of the action, as separately valid base64 pieces.
  assert.deepEqual(stageFilePiece({ index: 0, piece: 0, data: 'aGk=' }), { staged: true });
  stageFilePiece({ index: 0, piece: 1, data: 'aGk=' });
  operate('act', { ...request, files: [{ name: txt.name, mimeType: txt.mimeType }], signature });
  assert.equal(input.files[0].size, 4, 'staged pieces are joined into one file');
  assert.equal(globalThis[Symbol.for('ainsep-file-pieces')], undefined, 'no staged bytes stay on the page');
});

test('a file drop follows the drag order and reports whether the page accepted it', async (t) => {
  const zone = new PageElement('div', { attrs: { 'aria-label': 'Drop zone' } });
  const overlay = new PageElement('div', { attrs: { 'aria-label': 'Release to upload' } });
  const operate = inputPage(t, [zone], zone);
  class DataTransfer {
    files = [];
    items = { add: (file) => { this.files.push(file); } };
  }
  class DragEvent {
    constructor(type, init) { Object.assign(this, init, { type }); }
  }
  globals(t, { DataTransfer, DragEvent });
  const events = [];
  let accepted = [];
  const listen = (el, name) => {
    el.dispatchEvent = (event) => {
      events.push([name, event.type, event.relatedTarget?.attrs['aria-label'], event.dataTransfer.files.map((file) => file.name),
        event.dataTransfer.pageOwned]);
      assert.deepEqual([event.clientX, event.clientY], [5, 5]);
      assert.ok(event.bubbles && event.cancelable && event.composed);
      return !accepted.includes(event.type);
    };
  };
  listen(zone, 'zone');
  listen(overlay, 'overlay');
  const files = [{ name: 'note.txt', mimeType: 'text/plain', data: 'aGk=' }];
  const request = { ref: snapshotRefs(operate)['Drop zone'], action: 'upload', drop: true, files };
  const { signature } = operate('inspect', request);
  const drop = async () => {
    events.length = 0;
    const { observed, ...receipt } = await operate('act', { ...request, signature });
    return { receipt, observed, order: events.map(([name, type]) => `${name} ${type}`) };
  };
  const ignored = await drop();
  assert.deepEqual(ignored.receipt, { dispatched: true, accepted: false });
  assert.match(ignored.observed, /nothing accepted them/);
  assert.deepEqual(ignored.order, ['zone dragenter', 'zone dragover', 'zone dragover', 'zone dragleave'], 'no drop is sent');

  accepted = ['dragover'];
  const unhandled = await drop();
  assert.deepEqual(unhandled.receipt, { dispatched: true, accepted: false });
  assert.match(unhandled.observed, /did not handle the drop/);
  assert.equal(unhandled.order.at(-1), 'zone drop');

  accepted = ['dragover', 'drop'];
  const handled = await drop();
  assert.deepEqual(handled.receipt, { dispatched: true, accepted: true });
  assert.match(handled.observed, /accepted the drop/);
  assert.deepEqual(events.at(-1), ['zone', 'drop', undefined, ['note.txt'], undefined], 'the page receives the file');

  window.wrappedJSObject = { DataTransfer: class extends DataTransfer { pageOwned = true; } };
  await drop();
  assert.equal(events.at(-1)[4], true, 'Firefox drops carry a transfer that the page itself may read');

  let hits = 0;
  // The first hit test verifies the target and the second starts the drag. The overlay appears after them.
  document.elementFromPoint = () => ++hits > 2 ? overlay : zone;
  const covered = await drop();
  assert.equal(covered.receipt.accepted, true);
  assert.deepEqual(covered.order, [
    'zone dragenter', 'zone dragover', 'overlay dragenter', 'zone dragleave', 'overlay dragover', 'overlay drop',
  ]);
  assert.deepEqual([events[2][2], events[3][2]], ['Drop zone', 'Release to upload'], 'enter and leave name each other');
});

test('a chooser upload fills the tagged input with the direct upload rules', (t) => {
  const button = new PageInput('button', { 'aria-label': 'Choose' });
  const first = new PageInput('file', { 'aria-label': 'Other' });
  const second = new PageInput('file', { 'aria-label': 'Attachment' });
  first.accept = '';
  second.accept = '.txt';
  const operate = inputPage(t, ['plain text', button, first, second], button);
  class DataTransfer {
    files = [];
    items = { add: (file) => { this.files.push(file); } };
  }
  globals(t, { DataTransfer });
  const events = [];
  second.dispatchEvent = (event) => { events.push(event.type); return true; };
  second.remove = () => { events.push('remove'); };
  const files = [{ name: 'note.txt', mimeType: 'text/plain', data: 'aGk=' }];
  const request = { action: 'upload', files };
  const ref = snapshotRefs(operate).Choose;
  assert.equal(operate('inspect', { ...request, ref, chooser: true }).error, undefined, 'a chooser names a control');
  assert.match(operate('inspect', { ...request, ref }).error, /Choose a file input/, 'a direct upload needs an input');
  const fill = (extra) => operate('upload-chooser', { ...request, chooserToken: 'token', ...extra });
  assert.deepEqual(fill(), { unclaimed: true }, 'no input holds the token yet');
  second.attrs['data-ainsep-file-chooser'] = 'token';
  assert.deepEqual(fill(), { dispatched: true, observed: 'The file input reflects the selected attachments.' });
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(second.getAttribute('data-ainsep-file-chooser'), null, 'the tag is removed');
  assert.equal(first.files, undefined, 'another input keeps its state');
  events.length = 0;
  second.attrs['data-ainsep-file-chooser'] = 'token';
  assert.equal(fill({ detached: true }).dispatched, true);
  assert.deepEqual(events, ['remove', 'input', 'change'], 'an inserted input is taken out before it is filled');
  second.attrs['data-ainsep-file-chooser'] = 'token';
  assert.match(fill({ files: [{ ...files[0], name: 'note.png', mimeType: 'image/png' }] }).error, /selected file types/);
});

test('select actions dispatch the unique enabled option and report the live selection', (t) => {
  const longLabel = 'Descriptive option '.repeat(20).trim();
  const selectOption = (label, index, disabled = false) => ({
    label, index, disabled, value: String(index), closest: () => null,
  });
  class Select extends PageElement {
    options = [selectOption(longLabel, 0), selectOption(longLabel, 1, true), selectOption('Second', 2)];
    selectedIndex = 0;
    get selectedOptions() { return [this.options[this.selectedIndex]]; }
  }
  const select = new Select('select', { attrs: { 'aria-label': 'Format' } });
  const operate = inputPage(t, [select], select);
  globalThis.HTMLSelectElement = Select;
  const actions = [];
  select.dispatchEvent = (event) => { actions.push([event.type, select.selectedIndex]); return true; };
  const request = { ref: snapshotRefs(operate).Format, action: 'select', label: 'Second' };
  assert.match(operate('inspect', { ...request, label: 'Missing' }).error, /unique option/, 'rejects an absent option');
  const { signature } = operate('inspect', request);
  assert.deepEqual(operate('act', { ...request, signature }), {
    dispatched: true, verified: true, observed: 'The requested option is selected.',
  }, 'verifies the unique enabled choice after dispatch');
  assert.deepEqual(actions, [['input', 2], ['change', 2]], 'selects the enabled option before both DOM events');
  for (const label of [longLabel, longLabel.slice(0, 160)]) {
    const input = { ...request, label };
    const { signature } = operate('inspect', input);
    assert.equal(operate('act', { ...input, signature }).verified, true);
    assert.equal(select.selectedIndex, 0);
  }
});

test('page metrics report bounded resource groups and optional navigation timings', (t) => {
  const navigation = [{ responseStart: 12.8, domInteractive: 0, domContentLoadedEventEnd: 4_000_000, loadEventEnd: Infinity }];
  const resources = ['script', 'css', 'img', 'fetch', 'frame', '__proto__'].map((initiatorType) => ({ initiatorType }));
  resources.push(...Array.from({ length: 495 }, () => ({ initiatorType: 'other' })));
  const operate = pageFixture(t, [], {
    performance: { getEntriesByType: (type) => type === 'navigation' ? navigation : resources },
    visualViewport: { width: 99.6 }, innerWidth: 90, innerHeight: 80,
  });
  document.readyState = 'complete';
  assert.deepEqual(operate('page-metrics'), {
    readyState: 'complete', viewport: { width: 100, height: 80 },
    timingMs: { responseStart: 13, domInteractive: undefined, domContentLoaded: 3_600_000, load: undefined },
    resourceTypes: { script: 1, stylesheet: 1, image: 1, request: 1, frame: 1, other: 495 },
    sampledResources: 500, sampleLimited: true,
  }, 'bounds grouped resources and normalizes only positive finite timings');
  navigation.length = 0;
  resources.length = 0;
  globalThis.visualViewport = undefined;
  assert.deepEqual(operate('page-metrics'), {
    readyState: 'complete', viewport: { width: 90, height: 80 },
    resourceTypes: { script: 0, stylesheet: 0, image: 0, request: 0, frame: 0, other: 0 },
    sampledResources: 0, sampleLimited: false,
  }, 'uses the layout viewport and omits timing when navigation data is absent');
  assert.match(operate('page-metrics', { origin: 'https://other.test' }).error, /different site/,
    'rejects a document that changed site');
  assert.match(operate('page-metrics', { origin: 'https://other.test', origins: ['https://elsewhere.test'] }).error,
    /different site/, 'rejects a document outside the shared origin list');
  assert.equal(operate('page-metrics', { origin: 'https://other.test', origins: [origin] }).readyState, 'complete',
    'accepts the document through a shared origin list');
});

function scrollable(element, overflow) {
  return Object.assign(element, {
    clientWidth: 100, clientHeight: 100, scrollWidth: 200, scrollHeight: 200, scrollLeft: 50, scrollTop: 60,
    style: { ...element.style, overflowX: overflow, overflowY: overflow },
    scrollBy({ left, top, behavior }) {
      assert.equal(behavior, 'instant', 'scroll dispatch uses instant behavior');
      this.scrollLeft += left;
      this.scrollTop += top;
    },
  });
}

test('scroll probes revalidate the label and fall back to the document scroller', (t) => {
  const item = actionButton('Details', []);
  const panel = scrollable(new PageElement('section', { children: [item] }), 'scroll');
  const scroller = scrollable(new PageElement('html'), 'auto');
  const operate = pageFixture(t, [panel]);
  document.scrollingElement = scroller;
  const ref = snapshotRefs(operate).Details;
  const request = { ref, direction: 'left', pixels: 20 };
  assert.deepEqual(operate('scroll-inspect', request), { label: 'near “Details”' }, 'scoped inspection labels the original target');
  assert.match(operate('scroll', { ...request, label: 'old label' }).error, /approval was pending/, 'rejects the stale approved label');
  assert.deepEqual(operate('scroll', { ...request, label: 'near “Details”' }), {
    dispatched: true, deltaX: -20, deltaY: 0, remaining: 30,
  }, 'finds and moves the nearest horizontal scroller');
  assert.deepEqual(operate('scroll', { ...request, direction: 'up', label: 'near “Details”' }), {
    dispatched: true, deltaX: 0, deltaY: -20, remaining: 40,
  }, 'finds the same scroller through its vertical overflow and height');
  assert.deepEqual(operate('scroll', { direction: 'down', pixels: 12, label: 'the page' }), {
    dispatched: true, deltaX: 0, deltaY: 12, remaining: 28,
  }, 'scrolls the document when there is no reference');
  const boxes = [{ left: 5, top: 400 }, { left: 5, top: 50 }];
  item.getBoundingClientRect = () => boxes.shift();
  item.scrollIntoView = (options) => assert.deepEqual(options, { block: 'center', inline: 'nearest', behavior: 'instant' });
  assert.deepEqual(operate('scroll', { ref, label: 'near “Details”' }), { dispatched: true, deltaX: 0, deltaY: 350 },
    'brings the referenced element into view without a direction');
  delete item.getBoundingClientRect;
  item.isConnected = false;
  assert.match(operate('scroll-inspect', request).error, /scroll target changed/, 'rejects a stale reference before scrolling');
  document.scrollingElement = null;
  assert.match(operate('scroll', { direction: 'up', pixels: 12, label: 'the page' }).error, /no scrollable area/,
    'reports the missing document scroller');
});

test('recording observes existing and focused open roots and deduplicates trusted change events', (t) => {
  class ShadowRoot {
    childNodes = [];
    mode = 'open';
    events = target();
    addEventListener(name, handler, options) { this.events.addEventListener(name, handler, options); }
    emitChange(event) { this.events.emit('change', event); }
  }
  class Select extends PageElement {
    selectedOptions = [{ label: '  Public choice  ' }];
    options = [];
  }
  const field = new PageInput('text', { 'aria-label': 'Note' }, 'private value');
  const file = new PageInput('file', { 'aria-label': 'Attachment' });
  const select = new Select('select', { attrs: { 'aria-label': 'Format' } });
  const host = new PageElement('div');
  host.shadowRoot = new ShadowRoot();
  const focusedRoot = new ShadowRoot();
  const recorded = [];
  const operate = pageFixture(t, [field, file, select, host], {
    ShadowRoot, Element: PageElement, __ainsepRecorder: undefined,
    browser: { runtime: { sendMessage: async (message) => { recorded.push(message); } } },
  });
  globalThis.HTMLSelectElement = Select;
  const listeners = target();
  document.addEventListener = listeners.addEventListener;
  const change = (element, isTrusted = true) => ({ isTrusted, composedPath: () => [element] });
  assert.deepEqual(operate('record-start', { recordingId: 'workflow' }), { recording: true }, 'starts one recording');
  const selection = change(select);
  host.shadowRoot.emitChange(selection);
  listeners.emit('change', selection);
  host.shadowRoot.emitChange(change(field, false));
  listeners.emit('focusin', { isTrusted: true, composedPath: () => [focusedRoot] });
  focusedRoot.emitChange(change(file));
  listeners.emit('change', change(field));
  assert.deepEqual(recorded.map(({ action, label, option }) => [action, label, option]), [
    ['select', 'Format', 'Public choice'], ['upload', 'Attachment', undefined], ['type', 'Note', undefined],
  ], 'captures a trusted change once and never includes a typed value');
  operate('record-stop', { recordingId: 'wrong' });
  assert.equal(listeners.count(), 3, 'a stale stop keeps the active listeners');
  operate('record-stop', { recordingId: 'workflow' });
  assert.equal(listeners.count(), 0, 'matching stop removes the document listeners');
  focusedRoot.emitChange(change(file));
  assert.equal(recorded.length, 3, 'matching stop removes listeners from discovered shadow roots');
});

test('text search reports the match limit without scanning page text after references fill it', (t) => {
  const buttons = Array.from({ length: 10 }, (_, i) => actionButton(`Search result ${i}`, []));
  const operate = pageFixture(t, buttons);
  const snapshot = operate('snapshot', { snapshotId: 'limited-find', maxElements: 10 });
  Object.defineProperty(document.body, 'childNodes', {
    get() { return assert.fail('the reference matches fill the limit before traversing the body'); },
  });
  assert.deepEqual(operate('read-find', { query: 'Search result' }), {
    title: 'Fixture [masked]', matches: snapshot.elements.map(({ label, ref }) => ({ text: label, ref })), omitted: true,
  }, 'the tenth reference reports omitted results without scanning page text');
});

test('text probes distinguish text-node and traversal limits from a complete miss', (t) => {
  const nodes = Array(1801).fill('ordinary text');
  const operate = pageFixture(t, []);
  document.body.childNodes = nodes.map((nodeValue) => ({ nodeType: 3, nodeValue, parentElement: document.body }));
  assert.deepEqual(operate('wait-probe', { query: 'missing' }), { matched: false, omitted: true },
    'exhausting the text-node budget marks the search incomplete');
  const comment = { nodeType: 8 };
  document.body.childNodes = Array(12_000).fill(comment);
  assert.deepEqual(operate('wait-probe', { query: 'missing' }), { matched: false, omitted: true },
    'exhausting the traversal budget also marks the search incomplete');
  document.body.childNodes = [{ nodeType: 3, nodeValue: 'First match', parentElement: document.body }];
  assert.deepEqual(operate('wait-probe', { query: 'first' }), { matched: true, omitted: false },
    'an immediate page-text match satisfies a wait probe');
});

test('a snapshot handles a document whose body or root element has been removed', (t) => {
  const operate = pageFixture(t, [actionButton('Details', [])]);
  const snapshot = () => operate('snapshot', { snapshotId: 'root', maxElements: 1, includeText: true });
  document.documentElement = document.body;
  document.body = null;
  assert.equal(snapshot().elements[0].label, 'Details', 'uses the root element when there is no body');
  document.documentElement = null;
  assert.deepEqual(
    snapshot(),
    { title: 'Fixture [masked]', elements: [], omitted: false, text: '' },
    'returns an empty snapshot when the document has neither root nor body',
  );
});

test('snapshot text uses text range geometry when its parent has no layout box', (t) => {
  const inline = new PageElement('span', { children: ['Visible text', 'Zero width', 'Zero height', '   '] });
  inline.getClientRects = () => [];
  inline.childNodes[1].rects = [{ width: 0, height: 5 }];
  inline.childNodes[2].rects = [{ width: 5, height: 0 }];
  const operate = pageFixture(t, [inline]);
  const snapshot = operate('snapshot', { snapshotId: 'text-ranges', maxElements: 10, includeText: true });
  assert.equal(
    snapshot.text,
    'Visible text',
    'includes text with area and discards zero-area and whitespace-only runs',
  );
  assert.deepEqual(
    operate('read-find').error,
    'Provide a literal search term.',
    'rejects an absent search query',
  );
});

test('snapshot and extraction walk any number of nodes and cap returned references', (t) => {
  const operate = pageFixture(t, [actionButton('First', []), actionButton('Second', [])]);
  const snapshot = () => operate('snapshot', { snapshotId: 'bounded', maxElements: 1, includeText: true });
  const limited = snapshot();
  assert.equal(limited.elements.length, 1, 'reports at most the requested number of elements');
  assert.equal(limited.omitted, true, 'a second eligible element marks the snapshot incomplete');
  const rest = operate('snapshot', { snapshotId: 'next', maxElements: 1, offset: 1 });
  assert.deepEqual(
    [rest.elements.map(({ label }) => label), rest.omitted],
    [['Second'], false],
    'an offset continues after the earlier elements',
  );
  assert.equal(operate('read-ref', { ref: limited.elements[0].ref }).label, 'First', 'earlier references stay usable');
  const comment = { nodeType: 8 };
  document.body.childNodes = [...Array(20_000).fill(comment), ...document.body.childNodes];
  assert.deepEqual(
    snapshot().elements.map(({ label }) => label),
    ['First'],
    'reaches controls after any number of other nodes',
  );
  const fields = [
    { name: 'prose', kind: 'text' },
    { name: 'sections', kind: 'headings' },
  ];
  assert.deepEqual(operate('extract', { fields }).omitted, [], 'extraction walks past any number of nodes');
});

test('snapshot text stops before prose beyond the excerpt node and length budgets', (t) => {
  const operate = pageFixture(t, []);
  const text = () => operate('snapshot', { snapshotId: 'excerpt-limit', maxElements: 1, includeText: true }).text;
  const runs = (parts) => parts.map((nodeValue) => ({ nodeType: 3, nodeValue, parentElement: document.body }));
  document.body.childNodes = [...Array(8_000).fill({ nodeType: 8 }), ...runs(['Past the node budget'])];
  assert.equal(text(), '', 'does not read beyond the excerpt traversal budget');
  document.body.childNodes = runs([...Array(1000).fill(' '), 'Past the text-node budget']);
  assert.equal(text(), '', 'counts even empty text runs toward the excerpt text-node budget');
  document.body.childNodes = runs([...Array(9).fill('a'.repeat(280)), 'Past the character budget']);
  assert.equal(
    text(),
    Array(9).fill('a'.repeat(280)).join(' ').slice(0, 2400),
    'stops collecting runs once enough characters have been read',
  );
  const longer = operate('snapshot', { snapshotId: 'long-text', maxElements: 1, includeText: true, textChars: 6000 });
  assert.ok(longer.text.endsWith('Past the character budget'), 'a snapshot can ask for more text');
});

test('workflow checks match a masked title, rendered body, or a visible reference', (t) => {
  const operate = pageFixture(t, [actionButton('Inventory ready', [])]);
  snapshotRefs(operate);
  const check = (phrase) => operate('check', { phrase });
  assert.deepEqual(
    check('FIXTURE [masked]'),
    { title: 'Fixture [masked]', matched: true },
    'matches the normalized title with sensitive parts redacted',
  );
  document.body.childNodes.push({ nodeType: 3, nodeValue: 'Shipment ready', parentElement: document.body });
  assert.equal(check('SHIPMENT READY').matched, true, 'matches the rendered body regardless of case');
  document.body.childNodes.pop();
  assert.equal(
    check('INVENTORY READY').matched,
    true,
    'falls back to visible reference labels without rendered body text',
  );
  assert.equal(check('Missing').matched, false, 'reports a miss when all three sources have been checked');
});

test('recording ignores unsuitable trusted targets and avoids registering duplicate root listeners', (t) => {
  const hidden = actionButton('Hidden', []);
  hidden.style.visibility = 'hidden';
  const closed = new PageElement('div', { attrs: { 'aria-label': 'Closed', role: 'button' }, matches: ['[role=button]'] });
  const closedRoot = { ...target(), mode: 'closed', host: closed, childNodes: [] };
  const host = new PageElement('div');
  host.shadowRoot = { ...target(), mode: 'open', host, childNodes: [] };
  const text = new PageInput('text', { 'aria-label': 'Note' });
  const textarea = new PageElement('textarea');
  const other = new PageElement('span');
  const input = actionButton('Visible', []);
  const listeners = target();
  const messages = [];
  const changes = target();
  const registrations = [];
  class ShadowRoot {
    mode = 'open';
    addEventListener(name, handler, options) {
      registrations.push(name);
      changes.addEventListener(name, handler, options);
    }
  }
  const root = new ShadowRoot();
  const lookups = [];
  const operate = pageFixture(t, [hidden, closed, host, text, textarea, other, input], {
    ShadowRoot,
    Element: PageElement,
    __ainsepRecorder: undefined,
    chrome: { dom: { openOrClosedShadowRoot: (element) => element === closed ? closedRoot : null } },
    browser: {
      runtime: {
        async sendMessage(message) {
          messages.push(message);
        },
      },
    },
  });
  const comment = { nodeType: 8 };
  const originalNodes = document.body.childNodes;
  const lateHost = Object.assign(new PageElement('div'), { parentElement: document.body });
  Object.defineProperty(lateHost, 'shadowRoot', {
    get() {
      lookups.push('past limit');
      return root;
    },
  });
  document.body.childNodes = [...originalNodes, ...Array(20_000).fill(comment), lateHost];
  document.addEventListener = listeners.addEventListener;
  const event = (path, isTrusted = true) => ({ isTrusted, composedPath: () => path });
  operate('record-start', { recordingId: 'trusted' });
  assert.deepEqual(lookups, [], 'recording does not discover roots after the traversal limit');
  assert.equal(host.shadowRoot.count(), 1, 'recording observes an existing open root');
  assert.equal(closedRoot.count(), 0, 'recording does not observe a closed root through the public DOM');
  listeners.emit('click', event([input], false));
  for (const element of [other, text, textarea, hidden, closed, { nodeType: 3 }]) {
    listeners.emit('click', event([element]));
  }
  assert.deepEqual(messages, [], 'skips untrusted, hidden, closed, and non-clickable targets');
  listeners.emit('click', event([input]));
  assert.deepEqual(
    messages.map(({ label }) => label),
    ['Visible'],
    'a visible trusted control is recorded',
  );
  listeners.emit('focusin', event([root], false));
  assert.equal(changes.count(), 0, 'untrusted focus does not observe a shadow root');
  listeners.emit('focusin', event([input, root, document]));
  listeners.emit('focusin', event([root]));
  assert.deepEqual(registrations, ['change'], 'repeated focus installs only one change listener per open root');
  changes.emit('change', event([text]));
  assert.deepEqual(
    messages.map(({ label }) => label),
    ['Visible', 'Note'],
    'the original root listener still observes changes',
  );
  operate('record-stop', { recordingId: 'trusted' });
});

test('element screenshots require a visible, unchanged reference within the viewport', (t) => {
  const { operate } = capturePage(t);
  const button = captureButton('Details');
  button.getBoundingClientRect = () => box(101, 10, 130, 20);
  document.body.append(button);
  const ref = snapshotRefs(operate).Details;
  const select = (elementRef = ref) => operate('mask', { elementRef });
  assert.deepEqual(
    select('missing'),
    { error: 'The screenshot element is no longer visible. Take a fresh snapshot.' },
    'rejects an unknown reference before measuring it',
  );
  assert.deepEqual(
    select(),
    { error: 'Scroll the screenshot element into view before capturing it.' },
    'rejects an element with no overlap with the viewport',
  );
  button.setAttribute('aria-label', 'Updated');
  assert.deepEqual(
    select(),
    { error: 'The screenshot element changed. Take a fresh snapshot.' },
    'checks the reference signature before using its bounds',
  );
});

test('screenshot points keep the identity and signature observed for each slot', (t) => {
  const { operate, get } = capturePage(t, '<label id="label">Filter<input></label>');
  const label = get('label');
  label.getClientRects = () => [label.getBoundingClientRect()];
  const button = captureButton('Details');
  const replacement = captureButton('Details');
  const masked = captureInput('text', 'Notes');
  masked.getClientRects = () => [box(40, 40, 50, 50)];
  document.body.append(button, replacement, masked);

  let hit = null;
  document.elementFromPoint = () => hit;
  const point = (pictureId = 'picture') =>
    operate('picture-point', { pictureId, slot: 'start', point: { x: 5, y: 5 } });
  operate('mask', { pictureId: 'picture' });
  assert.match(
    point('other').error,
    /screenshot or viewport changed/,
    'rejects an unknown picture without invalidating the current one',
  );
  assert.deepEqual(
    point(),
    { error: 'The screenshot point has no visible target.' },
    'rejects a missing hit outside the mask',
  );
  hit = label;
  assert.deepEqual(
    point(),
    { error: 'The screenshot point requires manual interaction.' },
    'a label associated with a form control requires manual interaction',
  );
  const expected = { x: 5, y: 5, label: 'Details', role: 'button' };
  hit = button;
  assert.deepEqual(point(), expected, 'accepts an ordinary button outside the mask');
  assert.deepEqual(point(), expected, 'accepts a repeated point with the same target and signature');
  hit = replacement;
  assert.deepEqual(
    point(),
    { error: 'The visible target changed. Take a new screenshot.' },
    'rejects a different element with identical public details',
  );
  hit = button;
  button.setAttribute('aria-label', 'Updated');
  assert.deepEqual(
    point(),
    { error: 'The visible target changed. Take a new screenshot.' },
    'rejects a changed signature on the original element',
  );
});

test('viewport picture observers track shadow roots and reject pending mutations before readiness', (t) => {
  const { operate, observers, timers } = capturePage(t);
  const host = captureElement('div');
  host.attachShadow({ mode: 'open' });
  document.body.append(host);
  const measure = () => operate('mask', { pictureId: 'picture' }).picture;
  assert.deepEqual(measure(), { ready: true }, 'an unchanged first measurement is ready for pointer verification');
  assert.deepEqual(
    observers[0].roots,
    [document, host.shadowRoot],
    'observes mutations in the document and shadow root',
  );
  assert.deepEqual(measure(), { ready: true }, 'remeasuring without changes stays ready');
  assert.deepEqual(observers[0].roots, [document, host.shadowRoot], 'does not observe the same root twice');
  observers[0].pending.push({});
  assert.deepEqual(measure(), { ready: false }, 'pending mutations make the picture unready');
  assert.deepEqual(measure(), { ready: false }, 'remeasuring an invalidated picture cannot restore it');
  assert.deepEqual(observers[0].roots, [], 'invalidation disconnects the picture observer');
  assert.equal(timers.size, 0, 'invalidation clears the picture expiry timer');
});

test('an invalidated full-page capture stays invalid and expires if it is never closed', (t) => {
  const { operate, window, viewport, observers, timers } = capturePage(t);
  const phase = (phase) => operate('mask', { fullPage: { phase, id: 'full' } });
  phase('start');
  window.dispatchEvent(new Event('scroll'));
  viewport.dispatchEvent(new Event('resize'));
  assert.deepEqual(
    phase('finish'),
    { error: 'The page shifted during full-page capture. Try a viewport screenshot.' },
    'a resize after invalidation cannot make the capture finishable',
  );
  const [expire, delay] = timers.entries().next().value;
  assert.equal(delay, 25_000, 'schedules the full-page capture cleanup at the existing deadline');
  expire();
  assert.equal(globalThis.__ainsepFullPageCapture, undefined, 'expiry clears the full-page capture state');
  assert.deepEqual(observers[0].roots, [], 'expiry disconnects the full-page observer');
  assert.equal(timers.size, 0, 'expiry leaves no capture timer');
});
