import assert from 'node:assert/strict';
import test from 'node:test';
import { frameChain } from '../../../../src/core/frame-chain.js';
import { frameGeometry } from '../../../../src/core/page/frame-geometry.js';
import { operateOnDocument } from '../../../../src/core/page/page.js';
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

function pageFixture(t, children) {
  const body = new PageElement('body', { children });
  const document = { body, title: 'Fixture  Bearer abcdefghijklmno' };
  globals(t, {
    document, location: { origin, href: `${origin}/start` }, getComputedStyle: (node) => node.style,
    HTMLElement: PageElement, HTMLInputElement: PageInput, HTMLSelectElement: class {},
    HTMLButtonElement: class {}, HTMLTextAreaElement: class {}, HTMLOptionElement: class {},
    __ainsepDocumentNodes: undefined,
  });
  return (kind, values) => operateOnDocument({ kind, origin, ...values });
}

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
