// A jsdom page for the synthetic input page function. jsdom has no layout, editing commands, drag events or frame IDs,
// so the fixture supplies each as a small stub and records the events the page function dispatches.
import { JSDOM } from 'jsdom';
import { operateOnDocument } from '../../src/core/page/page.js';
import { syntheticInput } from '../../src/core/page/synthetic-input.js';
import { globals } from './panel-dom.mjs';

const recorded = [
  'pointerover',
  'pointerenter',
  'pointerout',
  'pointerleave',
  'pointermove',
  'pointerdown',
  'pointerup',
  'mouseover',
  'mouseenter',
  'mouseout',
  'mouseleave',
  'mousemove',
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'contextmenu',
  'dragstart',
  'drag',
  'dragenter',
  'dragleave',
  'dragover',
  'drop',
  'dragend',
  'wheel',
  'keydown',
  'keypress',
  'keyup',
  'input',
  'submit',
];

export function page(t, markup, { api = 'browser' } = {}) {
  const { window } = new JSDOM(`<!doctype html><body>${markup}</body>`, { url: 'https://fixture.test/' });
  const { document } = window;
  const log = [];
  const commands = [];
  const styles = new Map();
  const frameIds = new Map();
  const state = { exec: () => false, hit: () => null };
  class DragEvent extends window.MouseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.dataTransfer = init.dataTransfer;
    }
  }
  window.Element.prototype.getClientRects = function () {
    return this.hidden ? [] : [{}];
  };
  window.Element.prototype.scrollBy = function ({ left, top }) {
    log.push(`scroll:${this.id || this.localName}:${left},${top}`);
  };
  document.elementFromPoint = (x, y) => state.hit(x, y);
  document.execCommand = (name, _ui, value) => {
    commands.push(value === undefined ? name : [name, value]);
    return state.exec(name);
  };
  for (const type of recorded) {
    document.addEventListener(type, (event) => log.push(`${type}:${event.target.id || event.target.localName}`), true);
  }
  const runtime = { getFrameId: (element) => frameIds.get(element) };
  globals(t, {
    window,
    document,
    location: window.location,
    ...Object.fromEntries(
      [
        'HTMLElement',
        'HTMLInputElement',
        'HTMLTextAreaElement',
        'HTMLSelectElement',
        'HTMLLabelElement',
        'HTMLOptionElement',
      ].map((name) => [name, window[name]]),
    ),
    __ainsepDescribeSyntheticTarget: undefined,
    __ainsepDocumentNodes: undefined,
    __ainsepTypedValue: undefined,
    getComputedStyle: (element) => ({
      paddingLeft: '0px',
      paddingTop: '0px',
      overflowX: 'visible',
      overflowY: 'visible',
      visibility: 'visible',
      ...styles.get(element),
    }),
    getSelection: () => ({ modify: (...args) => log.push(`modify:${args.join(',')}`) }),
    innerHeight: 800,
    MouseEvent: window.MouseEvent,
    PointerEvent: window.PointerEvent ?? class extends window.MouseEvent {},
    KeyboardEvent: window.KeyboardEvent,
    WheelEvent: window.WheelEvent,
    InputEvent: window.InputEvent,
    DataTransfer: class {},
    DragEvent,
    browser: api === 'browser' ? { runtime } : undefined,
    chrome: { runtime },
  });
  t.after(() => {
    delete globalThis.__ainsepSyntheticHover;
    delete globalThis.__ainsepSyntheticPress;
    window.close();
  });
  const get = (id) => document.getElementById(id);
  operateOnDocument({ kind: 'pointer-inspect', origin: window.location.origin });
  const run = (operation) => syntheticInput(operation);
  const take = () => log.splice(0);
  const editable = (element) => Object.defineProperty(element, 'isContentEditable', { value: true });
  const scrollable = (element, { size = 500, style = {} } = {}) => {
    styles.set(element, style);
    // jsdom's own scroll offsets ignore writes, so the stub keeps plain values.
    for (const name of ['scrollLeft', 'scrollTop']) Object.defineProperty(element, name, { value: 0, writable: true });
    for (const [name, value] of Object.entries({
      scrollHeight: size,
      clientHeight: 100,
      scrollWidth: size,
      clientWidth: 100,
    })) {
      Object.defineProperty(element, name, { value });
    }
    element.scrollBy = ({ left, top }) => {
      element.scrollLeft += left;
      element.scrollTop += top;
    };
  };
  return { window, document, get, run, take, state, commands, styles, frameIds, editable, scrollable };
}

export function press(
  key,
  { code = key, keyCode = 0, text, shift = false, ctrl = false, meta = false, modifiers = [] } = {},
) {
  return { key, code, keyCode, text, ctrl, alt: false, shift, meta, command: ctrl || meta, modifiers };
}

export const control = { key: 'Control', code: 'ControlLeft', keyCode: 17 };
export const point = { x: 5, y: 6 };
