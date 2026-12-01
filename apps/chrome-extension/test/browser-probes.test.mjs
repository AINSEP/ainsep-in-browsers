import assert from 'node:assert/strict';
import test from 'node:test';
import { frameChain, frameGeometry } from '../lib/embedded.js';
import { observeVisualPointer } from '../lib/visual-pointer.js';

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
