import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { frameGeometry } from '../../../src/core/page/frame-geometry.js';
import { createInteractionDriver } from '../../../src/chrome/interactions.js';
import { operateOnDocument } from '../../../src/core/page/page.js';

const a = { x: 40, y: 30 };
const b = { x: 220, y: 130 };

function fixture(onCommand = () => {}) {
  const events = [];
  const listeners = new Set();
  const api = {
    debugger: {
      async attach({ tabId }) { events.push({ attach: tabId }); },
      async detach({ tabId }) { events.push({ detach: tabId }); },
      async sendCommand({ tabId }, method, params) {
        events.push({ tabId, method, params });
        return onCommand(params, method);
      },
      onEvent: {
        addListener(listener) { listeners.add(listener); },
        removeListener(listener) { listeners.delete(listener); },
      },
    },
  };
  const emit = (tabId, event, ...detail) => {
    const [params, source = {}] = detail;
    for (const listener of listeners) listener({ tabId, ...source }, event, params);
  };
  return { events, driver: createInteractionDriver(api), emit };
}

test('hover dispatches a single native move after checking the target', async () => {
  const { events, driver } = fixture();
  let checks = 0;
  const reveals = [];
  const receipt = await driver.pointer({
    tabId: 7, check: async () => { checks++; },
    start: async (reveal) => { reveals.push(reveal); return a; },
  });
  assert.equal(receipt.dispatched, true);
  assert.deepEqual(reveals, [true, false]);
  assert.ok(checks >= 3);
  assert.deepEqual(events, [
    { attach: 7 },
    { tabId: 7, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', ...a, button: 'none', buttons: 0, clickCount: 0 } },
    { detach: 7 },
  ]);
});

for (const [gesture, button, buttons, clicks] of [
  ['click', 'left', 1, [1]], ['double', 'left', 1, [1, 2]], ['right', 'right', 2, [1]],
]) {
  test(`${gesture} dispatches the matching Chrome button events`, async () => {
    const { events, driver } = fixture();
    let resolves = 0;
    const receipt = await driver.pointer({
      tabId: 7, gesture, check: async () => {}, start: async () => { resolves++; return a; },
    });
    const mouse = events.filter(({ method }) => method === 'Input.dispatchMouseEvent').map(({ params }) => params);
    assert.equal(receipt.dispatched, true);
    assert.equal(resolves, 2 + clicks.length * 2);
    assert.equal(mouse[0].type, 'mouseMoved');
    assert.deepEqual(mouse.slice(1), clicks.flatMap((clickCount) => [
      { type: 'mousePressed', ...a, button, buttons, clickCount },
      { type: 'mouseReleased', ...a, button, buttons: 0, clickCount },
    ]));
  });
}

test('double-click stops after one click when the approved target disappears', async () => {
  let clicked = false;
  const { events, driver } = fixture((params) => {
    if (params?.type === 'mouseReleased') clicked = true;
  });
  await assert.rejects(driver.pointer({
    tabId: 7, gesture: 'double', check: async () => {}, start: async () => {
      if (clicked) throw new Error('The target changed.');
      return a;
    },
  }), /Chrome received the first click\. The target changed\./);
  const buttonEvents = events.filter(({ params }) => params?.button === 'left');
  assert.deepEqual(buttonEvents.map(({ params }) => params.type), ['mousePressed', 'mouseReleased']);
});

test('double-click withholds the second press when the target moves between clicks', async () => {
  let clicked = false;
  const { events, driver } = fixture(({ type }) => {
    if (type === 'mouseReleased') clicked = true;
  });
  await assert.rejects(
    driver.pointer({ tabId: 7, gesture: 'double', check: async () => {}, start: async () => (clicked ? b : a) }),
    (error) => {
      const movement = 'The target moved during the click sequence.';
      assert.equal(error.cause?.message, movement, 'preserve the reason for rejecting the second click');
      assert.equal(
        error.message,
        `Chrome received the first click. ${movement} Inspect the page before retrying.`,
        'report the completed first click and the movement',
      );
      return true;
    },
    'reject a second click at the moved target',
  );
  assert.deepEqual(
    events.filter(({ method }) => method).map(({ params }) => params.type),
    ['mouseMoved', 'mousePressed', 'mouseReleased'],
    'dispatch no input after detecting movement between clicks',
  );
});

test('a pointer target outside the supported viewport is rejected before input', async () => {
  const { events, driver } = fixture();
  await assert.rejects(
    driver.pointer({ tabId: 7, check: async () => {}, start: async () => ({ ...a, x: -1 }) }),
    { message: 'The pointer target is outside the supported viewport.' },
    'reject an out-of-bounds coordinate with the viewport error',
  );
  assert.deepEqual(events, [{ attach: 7 }, { detach: 7 }], 'detach without sending any input command');
});

test('a click gesture with a drag destination is rejected before attaching', async () => {
  const { events, driver } = fixture();
  await assert.rejects(
    driver.pointer({ tabId: 7, gesture: 'click', check: async () => {}, start: async () => a, end: async () => b }),
    { message: 'Choose a supported click gesture without a drag destination.' },
    'reject a valid click gesture when it is combined with a drag destination',
  );
  assert.deepEqual(events, [], 'send no debugger or input commands for the conflicting gesture');
});

test('scope revoked while resolving a pointer position prevents native dispatch', async () => {
  const { events, driver } = fixture();
  let shared = true;
  await assert.rejects(driver.pointer({
    tabId: 7, gesture: 'click', check: async () => {
      if (!shared) throw new Error('The tab is no longer shared.');
    },
    start: async (reveal) => {
      await Promise.resolve();
      if (!reveal) shared = false;
      return a;
    },
  }), /The tab is no longer shared/);
  assert.deepEqual(events, [{ attach: 7 }, { detach: 7 }]);
});

test('the click release is withheld when the approved target moves after the press', async () => {
  let pressed = false;
  const { events, driver } = fixture((params) => {
    if (params?.type === 'mousePressed') pressed = true;
  });
  await assert.rejects(driver.pointer({
    tabId: 7, gesture: 'click', check: async () => {}, start: async () => pressed ? b : a,
  }), /Chrome may have received a button press\. The target moved/);
  assert.ok(!events.some(({ params }) => params?.type === 'mouseReleased'));
  assert.deepEqual(events.at(-1), { detach: 7 });
});

test('a navigation abort after the press still reports the possible button press', async () => {
  const page = new AbortController();
  const cancel = new AbortController();
  const { driver } = fixture((params) => {
    if (params?.type === 'mousePressed') page.abort(new Error('The page or session changed.'));
  });
  const signal = AbortSignal.any([page.signal, cancel.signal]);
  await assert.rejects(driver.pointer({
    tabId: 7, gesture: 'click', signal, cancelSignal: cancel.signal, check: async () => {}, start: async () => a,
  }), /^Error: Chrome may have received a button press\. The page or session changed\. Inspect the page/);
});

test('the caller cancelling after the press rethrows its own reason', async () => {
  const cancel = new AbortController();
  const { driver } = fixture((params) => {
    if (params?.type === 'mousePressed') cancel.abort(new Error('Stopped'));
  });
  await assert.rejects(driver.pointer({
    tabId: 7, gesture: 'click', signal: cancel.signal, cancelSignal: cancel.signal, check: async () => {}, start: async () => a,
  }), /^Error: Stopped$/);
});

test('native click checks the effective control and known navigation before dispatch', () => {
  const origin = 'https://fixture.test';
  const rect = { left: 10, top: 10, right: 70, bottom: 40, width: 60, height: 30 };
  class Element {
    constructor(tagName, textContent) {
      Object.assign(this, { tagName, textContent, isConnected: true, nodeType: 1 });
    }
    matches(selector) {
      return selector === 'a, area' && this.tagName === 'A'
        || selector.includes('video[controls]') && this.tagName === 'BUTTON'
        || selector.startsWith('a[href], button');
    }
    getAttribute(name) { return name === 'aria-label' ? this.textContent : null; }
    getClientRects() { return [rect]; }
    getBoundingClientRect() { return rect; }
    contains(other) { return other === this || other === this.child; }
    closest() { return null; }
  }
  class OtherElement extends Element {}
  const wrapper = new Element('DIV', 'Available actions');
  wrapper.child = new Element('BUTTON', 'Choose option');
  const link = new Element('A', 'External link');
  link.href = 'https://other.test/start';
  const document = { body: { childNodes: [wrapper, link] }, elementFromPoint: () => wrapper.child };
  const window = { document };
  window.top = window;
  const environment = {
    window, document, location: { origin, href: `${origin}/` }, URL, innerWidth: 200, innerHeight: 150,
    HTMLElement: Element, HTMLButtonElement: OtherElement, HTMLInputElement: OtherElement,
    HTMLSelectElement: OtherElement, HTMLLabelElement: OtherElement, HTMLTextAreaElement: OtherElement,
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
  };
  function run(operation) {
    environment.operation = { origin, action: 'click', ...operation };
    return runOnDocument(environment);
  }
  const snapshot = run({ kind: 'snapshot', snapshotId: 'check', maxElements: 10 });
  const [wrapperRef, linkRef] = snapshot.elements.map(({ ref }) => ref);
  assert.equal(run({ kind: 'pointer-inspect', ref: linkRef }).label, 'External link');
  const inspected = run({ kind: 'pointer-inspect', ref: wrapperRef });
  const point = run({ kind: 'pointer-point', ref: wrapperRef, signature: inspected.signature });
  assert.match(point.error, /activate a different control/);
  const embeddedPoint = run({ kind: 'pointer-point', ref: wrapperRef, signature: inspected.signature, frameLocal: true, forAct: true });
  assert.equal(embeddedPoint.x, 40);
  assert.equal(embeddedPoint.y, 25);
  const moved = run({ kind: 'act', ref: wrapperRef, signature: inspected.signature, requireLocalPoint: { x: 10, y: 10 } });
  assert.match(moved.error, /moved after its position was verified/);
});

test('drag moves through the browser and releases at the re-checked destination', async () => {
  const { events, driver } = fixture();
  await driver.pointer({ tabId: 3, check: async () => {}, start: async () => a, end: async () => b });
  const mouse = events.filter(({ method }) => method === 'Input.dispatchMouseEvent').map(({ params }) => params);
  assert.equal(mouse[1].type, 'mousePressed');
  assert.equal(mouse[1].x, a.x);
  assert.ok(mouse.slice(2, -1).every(({ type, buttons }) => type === 'mouseMoved' && buttons === 1));
  assert.deepEqual(mouse.at(-1), { type: 'mouseReleased', ...b, button: 'left', buttons: 0, clickCount: 1 });
  assert.deepEqual(events.at(-1), { detach: 3 });
});

test('a drag with nearby endpoints sends only the preparatory move', async () => {
  const { events, driver } = fixture();
  await assert.rejects(
    driver.pointer({ tabId: 3, check: async () => {}, start: async () => a, end: async () => ({ ...a, x: a.x + 9 }) }),
    { message: 'Choose a drag source and destination at different positions.' },
    'reject a drag shorter than the minimum distance',
  );
  assert.deepEqual(
    events.filter(({ method }) => method).map(({ params }) => params.type),
    ['mouseMoved'],
    'send no press, release, or other input after rejecting the drag',
  );
});

test('drag approval receives both resolved endpoints before sending input', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { events, driver } = fixture();
  const approve = t.mock.fn(async ({ start, end }) => {
    assert.deepEqual({ start, end }, { start: a, end: b }, 'give the approval callback both drag endpoints');
    assert.deepEqual(events, [{ attach: 3 }], 'wait for approval before sending pointer input');
  });
  const pending = driver.pointer({ tabId: 3, check: async () => {}, start: async () => a, end: async () => b, approve });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(200);
  assert.equal((await pending).dispatched, true, 'dispatch the drag after approval');
  assert.equal(approve.mock.callCount(), 1, 'approve the two endpoints once');
});

test('an aborted drag cancels before detaching and never dispatches a drop', async () => {
  const abort = new AbortController();
  const { events, driver } = fixture((params) => {
    if (params?.type === 'mousePressed') abort.abort(new Error('Stopped'));
  });
  await assert.rejects(driver.pointer({
    tabId: 3, signal: abort.signal, check: async () => {}, start: async () => a, end: async () => b,
  }), /Stopped/);
  assert.ok(!events.some(({ params }) => params?.type === 'mouseReleased'));
  assert.equal(events.at(-2).method, 'Input.cancelDragging');
  assert.deepEqual(events.at(-1), { detach: 3 });
});

test('a destination that moves before release ends the drag without dropping', async () => {
  const { events, driver } = fixture();
  let calls = 0;
  await assert.rejects(driver.pointer({
    tabId: 3, check: async () => {}, start: async () => a,
    end: async () => ++calls <= 4 ? b : { ...b, x: b.x + 20 },
  }), /destination moved/);
  assert.ok(!events.some(({ params }) => params?.type === 'mouseReleased'));
  assert.equal(events.at(-2).method, 'Input.cancelDragging');
});

test('bounded text searches return a nearby literal match and flag unscanned text', () => {
  const origin = 'http://127.0.0.1';
  const parentElement = {
    isConnected: true,
    closest: () => null,
    getClientRects: () => [{ width: 10, height: 10 }],
    matches: () => false,
    getAttribute: () => null,
  };
  const node = { parentElement, nodeType: 3, nodeValue: `${'a'.repeat(500)} Exact [text] ${'a'.repeat(1500)} Beyond limit` };
  const document = {
    title: 'Fixture',
    body: { childNodes: [node] },
  };
  function run(kind, query) {
    return runOnDocument({
      operation: { kind, query, origin }, document, location: { origin }, NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
    });
  }
  const found = run('read-find', 'exact [text]');
  assert.match(found.matches[0].text, /Exact \[text\]/);
  const waited = run('wait-probe', 'Beyond limit');
  assert.equal(waited.matched, false);
  assert.equal(waited.omitted, true);
});

test('masking includes open shadow inputs and closed content outside its host box', () => {
  const origin = 'https://fixture.test';
  class Element {
    nodeType = 1;
    childNodes = [];
    constructor(left, input = false) {
      this.input = input;
      this.rect = { left, right: left + 20, top: 10, bottom: 30 };
    }
    matches(selector) { return this.input && selector.startsWith('input, textarea'); }
    getAttribute() { return null; }
    getClientRects() { return [this.rect]; }
  }
  const openHost = new Element(5);
  openHost.shadowRoot = { mode: 'open', childNodes: [new Element(10, true)] };
  const closedHost = new Element(40);
  const closedRoot = { mode: 'closed', childNodes: [new Element(100)] };
  const masked = runOnDocument({
    operation: { kind: 'mask', origin }, location: { origin }, HTMLElement: Element,
    document: { body: { childNodes: [openHost, closedHost] }, createRange: () => ({}) },
    visualViewport: { offsetLeft: 0, offsetTop: 0, width: 200, height: 140, pageLeft: 0, pageTop: 0 },
    chrome: { dom: { openOrClosedShadowRoot: (element) => element === closedHost ? closedRoot : null } },
  });
  assert.deepEqual(structuredClone(masked.rects), [[10, 10, 20, 20], [40, 10, 20, 20], [100, 10, 20, 20]]);
});

test('native Shift+Tab sends a bounded trusted sequence and allows the approved focus change', async () => {
  let focused = true;
  const { events, driver } = fixture((params) => {
    if (params?.code === 'Tab' && params.type === 'rawKeyDown') focused = false;
  });
  const result = await driver.keyboard({
    tabId: 7, key: 'Tab', shift: true, check: async () => {},
    prepare: async () => { assert.equal(events.at(-1).attach, 7); },
    verify: async () => { assert.equal(focused, true); },
  });
  assert.equal(result.dispatched, true);
  assert.deepEqual(events.filter(({ method }) => method === 'Input.dispatchKeyEvent').map(({ params }) => [
    params.type, params.code, params.key, params.modifiers,
  ]), [
    ['rawKeyDown', 'ShiftLeft', 'Shift', 8], ['rawKeyDown', 'Tab', 'Tab', 8],
    ['keyUp', 'Tab', 'Tab', 8], ['keyUp', 'ShiftLeft', 'Shift', 0],
  ]);
  assert.deepEqual(events.at(-1), { detach: 7 });
});

test('native Space sends printable text only on keydown', async () => {
  const { events, driver } = fixture();
  const receipt = await driver.keyboard({
    tabId: 7, key: 'Space', check: async () => {}, prepare: async () => {}, verify: async () => {},
  });
  assert.equal(receipt.dispatched, true, 'finish the Space key press');
  assert.deepEqual(
    events.filter(({ method }) => method === 'Input.dispatchKeyEvent').map(({ params }) => params),
    [
      { type: 'keyDown', code: 'Space', key: ' ', text: ' ', modifiers: 0, windowsVirtualKeyCode: 32 },
      { type: 'keyUp', code: 'Space', key: ' ', modifiers: 0, windowsVirtualKeyCode: 32 },
    ],
    'send Chrome the Space code and literal space with text on keydown only',
  );
});

test('native keys refuse unsupported input and changed focus before dispatch', async () => {
  const { events, driver } = fixture();
  const options = {
    tabId: 7, check: async () => {}, prepare: async () => {},
    verify: async () => { throw new Error('Focus moved.'); },
  };
  await assert.rejects(driver.keyboard({ ...options, key: 'F12' }), /supported native key/);
  assert.equal(events.length, 0);
  await assert.rejects(driver.keyboard({ ...options, key: 'Enter' }), /Focus moved/);
  assert.deepEqual(events, [{ attach: 7 }, { detach: 7 }]);
});

for (const shift of [false, true]) {
  test(`${shift ? 'Shift+ArrowLeft' : 'ArrowLeft'} verifies focus through normal release`, async () => {
    const { events, driver } = fixture();
    const verifiedAfter = [];
    const receipt = await driver.keyboard({
      tabId: 7, key: 'ArrowLeft', shift, check: async () => {}, prepare: async () => {},
      verify: async () => { verifiedAfter.push(events.at(-1).params?.code); },
    });
    assert.equal(receipt.dispatched, true);
    assert.deepEqual(verifiedAfter, shift ? [undefined, 'ShiftLeft', 'ArrowLeft', 'ArrowLeft'] : [undefined, 'ArrowLeft']);
    const releases = events.filter(({ params }) => params?.type === 'keyUp').map(({ params }) => params.code);
    assert.deepEqual(releases, shift ? ['ArrowLeft', 'ShiftLeft'] : ['ArrowLeft']);
    assert.deepEqual(events.at(-1), { detach: 7 });
  });
}

test('a trusted key reports partial delivery when its original document changes', async () => {
  let currentDocument = true;
  const { events, driver } = fixture((params) => {
    if (params?.code === 'Enter') currentDocument = false;
  });
  const receipt = await driver.keyboard({
    tabId: 7, key: 'Enter', prepare: async () => {}, verify: async () => {},
    check: async () => { if (!currentDocument) throw new Error('Document changed.'); },
  });
  assert.equal(receipt.dispatched, 'unknown');
  const commands = events.filter(({ method }) => method === 'Input.dispatchKeyEvent');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].params.text, '\r');
  assert.deepEqual(events.at(-1), { detach: 7 });
});

test('schema-shaped DOM reads exclude private controls, off-scope text and cross-origin links', () => {
  const origin = 'https://fixture.test';
  const rect = { left: 10, top: 10, right: 70, bottom: 40, width: 60, height: 30 };
  class Element {
    nodeType = 1;
    isConnected = true;
    constructor(tag, attributes = {}, children = []) {
      this.localName = tag;
      this.tagName = tag.toUpperCase();
      this.attributes = attributes;
      this.href = attributes.href;
      this.childNodes = children.map((node) => typeof node === 'string' ? { nodeType: 3, nodeValue: node } : node);
      for (const node of this.childNodes) node.parentElement = this;
    }
    matches(selectors) {
      return selectors.split(',').some((selector) => {
        const qualifier = /^([a-z0-9-]*)(?:\[([^=\]]+)\])?$/.exec(selector.trim());
        if (!qualifier) return false;
        const [, tag, attribute] = qualifier;
        return (!tag || tag === this.localName) && (!attribute || this.getAttribute(attribute) !== null);
      });
    }
    getAttribute(name) { return this.attributes[name] ?? null; }
    getClientRects() { return [rect]; }
    getBoundingClientRect() { return rect; }
    closest() { return null; }
  }
  class OtherElement extends Element {}
  const link = new Element('a', { href: `${origin}/policy?session=x#heading` }, ['Policy']);
  const cross = new Element('a', { href: 'https://unshared.test/private' }, ['External']);
  const table = new Element('table', { 'aria-label': 'Price list' });
  const cell = new Element('td', {}, ['Apples']);
  const row = new Element('tr', {}, [cell]);
  row.cells = [cell];
  table.rows = [row];
  table.childNodes = [row];
  const scope = new Element('section', { 'aria-label': 'Status' }, [
    new Element('h2', {}, ['Project report']), link, cross, table,
    new Element('span', {}, ['Card 4111 1111 1111 1111']), new Element('input', { name: 'pin' }, ['Sensitive string']),
  ]);
  const document = { title: 'Fixture', body: new Element('body', {}, [scope, new Element('span', {}, ['Outside scope'])]) };
  const env = {
    document, location: { origin, href: `${origin}/` }, URL, TextEncoder, HTMLElement: Element,
    HTMLButtonElement: OtherElement, HTMLInputElement: OtherElement, HTMLLabelElement: OtherElement, HTMLSelectElement: OtherElement,
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
  };
  function run(operation) {
    env.operation = { origin, ...operation };
    return structuredClone(runOnDocument(env));
  }
  const overview = run({ kind: 'snapshot', snapshotId: 'ref', maxElements: 10 });
  const ref = overview.elements.find(({ label }) => label === 'Status').ref;
  const report = run({ kind: 'extract', ref, fields: [
    { kind: 'title', name: 'page' }, { kind: 'text', name: 'reportText' },
    { kind: 'links', name: 'safeLinks' }, { kind: 'headings', name: 'headlines', match: 'report' },
    { kind: 'table', name: 'priceTable', match: 'price' },
  ] });
  assert.equal(report.fields.page, 'Fixture');
  assert.match(report.fields.reportText, /Card \[masked\]/);
  assert.doesNotMatch(report.fields.reportText, /Outside scope|Sensitive string|4111/);
  assert.deepEqual(report.fields.safeLinks, [{ text: 'Policy', path: '/policy' }]);
  assert.deepEqual(report.fields.headlines, [{ text: 'Project report', level: 2 }]);
  assert.deepEqual(report.fields.priceTable, [['Apples']]);
  assert.deepEqual(report.omitted, []);
});
function runOnDocument(environment) {
  // Pages provide TextEncoder, which the page tree read sizes its replies with, but a bare VM context does not.
  environment.TextEncoder ??= TextEncoder;
  return runPageProbe(operateOnDocument, '../../../src/core/page/page.js', environment);
}

test('the serialized frame probe locates its own document in the parent', () => {
  const origin = 'https://fixture.test';
  const window = { parent: {} };
  window.parent.frames = [{}, window];
  window.parent.length = window.parent.frames.length;
  assert.equal(runPageProbe(frameGeometry, '../../../src/core/page/frame-geometry.js', {
    location: { origin }, window, operation: { kind: 'parent-index', origin },
  }).index, 1);
});

function runPageProbe(probeFunction, file, environment) {
  const source = String(probeFunction);
  if (globalThis.__coverage__) {
    // Chrome injects the serialized function, so the VM fixture needs the same test-only counters.
    const probe = /\{\s*(cov_[a-z0-9]+)\(\)/.exec(source)?.[1];
    const counters = globalThis.__coverage__[fileURLToPath(new URL(file, import.meta.url))];
    if (probe && counters) environment[probe] = () => counters;
  }
  return runInNewContext(`(${source})(operation)`, environment);
}

for (const input of ['keyboard', 'pointer']) {
  test(`native ${input} reports a queued dialog while Chrome still owes a command reply`, async () => {
    const opening = Promise.withResolvers();
    const command = Promise.withResolvers();
    const receiptEvent = { result: opening.promise, close() {} };
    const { events, driver } = fixture((params) => {
      if (params?.code === 'Tab' || params?.type === 'mousePressed') {
        opening.resolve();
        return command.promise;
      }
    });
    const scope = { tabId: 7, check: async () => {} };
    const result = input === 'keyboard'
      ? driver.keyboard({ ...scope, key: 'Tab', shift: true, opening: receiptEvent, prepare: async () => {}, verify: async () => {} })
      : driver.pointer({ ...scope, gesture: 'double', start: async () => a, dialogOpening: () => receiptEvent });
    assert.deepEqual(await result, {
      dispatched: 'queued', requiresDialog: true,
      observed: `A JavaScript dialog opened during ${input} input. Handle it before continuing.`,
    });
    if (input === 'keyboard') {
      const { code, type } = events.at(-2).params;
      assert.deepEqual({ code, type }, { code: 'ShiftLeft', type: 'keyUp' });
    }
    assert.deepEqual(events.at(-1), { detach: 7 });
    const beforeReply = events.length;
    command.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(events.length, beforeReply, 'late settlement cannot dispatch more input');
  });
}

for (const probe of ['prepare', 'verify', 'pointer target']) {
  test(`a dialog during the ${probe} probe rejects before sending native input`, { timeout: 3_000 }, async () => {
    const opening = Promise.withResolvers();
    const pendingProbe = Promise.withResolvers();
    const receiptEvent = { result: opening.promise, close() {} };
    const { events, driver } = fixture();
    const scope = { tabId: 7, check: async () => {} };
    function probeOpensDialog() {
      opening.resolve();
      return pendingProbe.promise;
    }
    const result = probe === 'pointer target'
      ? driver.pointer({ ...scope, gesture: 'click', start: probeOpensDialog, dialogOpening: () => receiptEvent })
      : driver.keyboard({
        ...scope, key: 'Enter', opening: receiptEvent, prepare: async () => {}, verify: async () => {},
        [probe]: probeOpensDialog,
      });
    const unsent = probe === 'pointer target' ? 'any pointer input was sent' : 'the key was sent';
    await assert.rejects(result, { message: `A JavaScript dialog opened before ${unsent}. Handle it before continuing.` });
    const onlyLease = [{ attach: 7 }, { detach: 7 }];
    assert.deepEqual(events, onlyLease);
    pendingProbe.resolve(a);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, onlyLease, 'late probe settlement cannot send input');
  });
}

const shiftOnlyEvents = [
  { attach: 7 },
  {
    tabId: 7, method: 'Input.dispatchKeyEvent',
    params: { type: 'rawKeyDown', code: 'ShiftLeft', key: 'Shift', modifiers: 8, windowsVirtualKeyCode: 16 },
  },
  {
    tabId: 7, method: 'Input.dispatchKeyEvent',
    params: { type: 'keyUp', code: 'ShiftLeft', key: 'Shift', modifiers: 0, windowsVirtualKeyCode: 16 },
  },
  { detach: 7 },
];

for (const releaseHangs of [false, true]) {
  const release = releaseHangs ? 'with a pending Shift release reply' : 'after issuing the Shift release';
  test(`a dialog triggered by Shift keydown rejects ${release}`, { timeout: 3_000 }, async () => {
    const opening = Promise.withResolvers();
    const command = Promise.withResolvers();
    const receiptEvent = { result: opening.promise, close() {} };
    const { events, driver } = fixture(({ type }) => {
      if (type === 'keyUp') return releaseHangs ? new Promise(() => {}) : undefined;
      opening.resolve();
      return command.promise;
    });
    await assert.rejects(driver.keyboard({
      tabId: 7, shift: true, key: 'Tab', opening: receiptEvent,
      check: async () => {}, prepare: async () => {}, verify: async () => {},
    }), { message: 'A JavaScript dialog opened before the key was sent. Handle it before continuing.' });
    assert.deepEqual(events, shiftOnlyEvents);
    command.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, shiftOnlyEvents, 'a late reply cannot send Tab or release Shift again');
  });
}

test('a failed key verification after Shift keydown releases Shift before detaching', async () => {
  let shiftDown = false;
  const { events, driver } = fixture(({ type }) => {
    if (type === 'keyUp') throw new Error('Chrome refused the release.');
    shiftDown = true;
  });
  await assert.rejects(driver.keyboard({
    tabId: 7, shift: true, key: 'ArrowLeft', check: async () => {}, prepare: async () => {},
    verify: async () => { if (shiftDown) throw new Error('Focus moved.'); },
  }), { message: 'Focus moved.' });
  assert.deepEqual(events, shiftOnlyEvents);
});

test('cancelling while Chrome owes the Shift keydown reply releases Shift before detaching', { timeout: 3_000 }, async () => {
  const abort = new AbortController();
  const pressed = Promise.withResolvers();
  const command = Promise.withResolvers();
  const released = Promise.withResolvers();
  const { events, driver } = fixture(({ type }) => {
    if (type === 'keyUp') {
      released.resolve();
      return;
    }
    pressed.resolve();
    return command.promise;
  });
  const rejected = assert.rejects(driver.keyboard({
    tabId: 7, shift: true, key: 'Tab', signal: abort.signal,
    check: async () => {}, prepare: async () => {}, verify: async () => {},
  }), { message: 'Stopped.' });
  await pressed.promise;
  abort.abort(new Error('Stopped.'));
  await released.promise;
  command.resolve();
  await rejected;
  assert.deepEqual(events, shiftOnlyEvents);
});

for (const gesture of ['click', 'double', 'right', 'drag']) {
  test(`a dialog triggered by the preparatory move of a ${gesture} rejects`, { timeout: 3_000 }, async () => {
    const opening = Promise.withResolvers();
    const command = Promise.withResolvers();
    const receiptEvent = { result: opening.promise, close() {} };
    const { events, driver } = fixture(() => {
      opening.resolve();
      return command.promise;
    });
    await assert.rejects(driver.pointer({
      tabId: 7, check: async () => {}, start: async () => a, dialogOpening: () => receiptEvent,
      ...(gesture === 'drag' ? { end: async () => b } : { gesture }),
    }), { message: 'A JavaScript dialog opened before any pointer input was sent. Handle it before continuing.' });
    const movedOnly = [
      { attach: 7 },
      {
        tabId: 7, method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', ...a, button: 'none', buttons: 0, clickCount: 0 },
      },
      { detach: 7 },
    ];
    assert.deepEqual(events, movedOnly);
    command.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, movedOnly, 'a late reply cannot send a button press');
  });
}

for (const [gesture, eventType] of [['hover', 'mouseMoved'], ['drag', 'mousePressed']]) {
  test(`a dialog triggered by the approved ${gesture} input is queued`, { timeout: 3_000 }, async () => {
    const opening = Promise.withResolvers();
    const command = Promise.withResolvers();
    const receiptEvent = { result: opening.promise, close() {} };
    const { events, driver } = fixture((params) => {
      if (params?.type === eventType) {
        opening.resolve();
        return command.promise;
      }
    });
    const result = await driver.pointer({
      tabId: 7, check: async () => {}, start: async () => a, dialogOpening: () => receiptEvent,
      end: gesture === 'drag' ? async () => b : undefined,
    });
    assert.deepEqual(result, {
      dispatched: 'queued', requiresDialog: true,
      observed: 'A JavaScript dialog opened during pointer input. Handle it before continuing.',
    });
    const input = events.filter(({ params }) => params).map(({ params }) => params.type);
    assert.deepEqual(input, gesture === 'drag' ? ['mouseMoved', eventType] : [eventType]);
    assert.deepEqual(events.at(-1), { detach: 7 });
    const beforeReply = events.length;
    command.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(events.length, beforeReply, 'late settlement cannot dispatch more input');
  });
}

test('a chooser-backed upload clicks the control and files the input its chooser opened', async () => {
  const { events, driver, emit } = fixture((params, method) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.pushNodesByBackendIdsToFrontend') {
      return { nodeIds: [params.backendNodeIds[0] === 42 ? 11 : 12] };
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: {
        frame: { id: 'F1', url: 'https://fixture.test/start' },
        childFrames: [{ frame: { id: 'F2', url: 'https://ads.test/frame' } }],
      } };
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      emit(8, 'Page.fileChooserOpened', { backendNodeId: 1, mode: 'selectSingle', frameId: 'F1' });
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 1, mode: 'selectSingle', frameId: 'F1' }, { sessionId: 'child' });
      emit(7, 'Page.javascriptDialogOpening', {});
      emit(7, 'Page.fileChooserOpened', { mode: 'selectSingle', frameId: 'F1' });
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 41, mode: 'selectSingle', frameId: 'F2' });
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 42, mode: 'selectMultiple', frameId: 'F1' });
    }
  });
  const setFiles = test.mock.fn(async ({ token, mode }) => ({ dispatched: true, token, mode }));
  const receipt = await driver.upload({
    tabId: 7, origin: 'https://fixture.test', check: async () => {}, start: async () => a, setFiles,
  });
  assert.equal(receipt.mode, 'selectMultiple', 'another tab, session or frame cannot complete this chooser wait');
  const [request] = setFiles.mock.calls[0].arguments;
  assert.match(request.token, /^[a-f0-9-]{36}$/, 'the page claims a random chooser token');
  const attribute = events.find(({ method }) => method === 'DOM.setAttributeValue');
  assert.deepEqual(attribute.params, { nodeId: 11, name: 'data-ainsep-file-chooser', value: request.token });
  const pushed = events.filter(({ method }) => method === 'DOM.pushNodesByBackendIdsToFrontend')
    .map(({ params }) => params.backendNodeIds);
  assert.deepEqual(pushed, [[42]], 'resolve only a chooser input that opened in the approved frame');
  const commands = events.filter(({ method }) => method)
    .map(({ method, params }) => [method, params?.type ?? params?.name ?? params?.enabled]);
  assert.deepEqual(commands, [
    ['Page.enable', undefined],
    ['Page.setInterceptFileChooserDialog', true],
    ['Input.dispatchMouseEvent', 'mouseMoved'],
    ['Input.dispatchMouseEvent', 'mousePressed'],
    ['Input.dispatchMouseEvent', 'mouseReleased'],
    ['DOM.enable', undefined],
    ['DOM.getDocument', undefined],
    ['Page.getFrameTree', undefined],
    ['Page.getFrameTree', undefined],
    ['DOM.pushNodesByBackendIdsToFrontend', undefined],
    ['DOM.setAttributeValue', 'data-ainsep-file-chooser'],
    ['DOM.disable', undefined],
    ['Page.setInterceptFileChooserDialog', false],
  ]);
});

test('a chooser wait is bounded when the control opens none', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { events, driver } = fixture();
  const uploading = driver.upload({
    tabId: 7, check: async () => {}, start: async () => a,
    setFiles: () => assert.fail('no files reach a chooser that never opened'),
  });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  await assert.rejects(uploading, { message: 'The control did not open a file chooser. Choose a control that starts an upload.' });
  assert.deepEqual(events.filter(({ method }) => method === 'Page.setInterceptFileChooserDialog')
    .map(({ params }) => params), [{ enabled: true }, { enabled: false }], 'the bound restores interception');
});

test('a chooser must open in the approved frame and resolve a live input', async () => {
  const { events, driver, emit } = fixture((params, method) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.pushNodesByBackendIdsToFrontend') {
      if (params.backendNodeIds[0] === 3) throw new Error('The input is gone.');
      return { nodeIds: [params.backendNodeIds[0] === 2 ? 0 : 22] };
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: {
        frame: { id: 'F1', url: 'https://fixture.test/' },
        childFrames: [{ frame: { id: 'F3', url: '' } }],
      } };
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 2, mode: 'selectSingle', frameId: 'F1' });
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 3, mode: 'selectSingle', frameId: 'F1' });
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 4, mode: 'selectSingle', frameId: 'F9' });
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 5, mode: 'selectSingle', frameId: 'F3' });
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 6, mode: 'selectSingle', frameId: 'F1' });
    }
  });
  const setFiles = test.mock.fn(async ({ token, mode }) => ({ dispatched: true, token, mode }));
  const receipt = await driver.upload({
    tabId: 7, origin: 'https://fixture.test', check: async () => {}, start: async () => a, setFiles,
  });
  assert.equal(receipt.mode, 'selectSingle');
  assert.equal(setFiles.mock.callCount(), 1, 'only the chooser whose input resolves in the approved frame is filed');
  const attribute = events.find(({ method }) => method === 'DOM.setAttributeValue');
  assert.equal(attribute.params.nodeId, 22, 'the pushed frontend id tags the input');
});

test('a chooser without an approved origin takes the first resolvable input', async () => {
  const { driver, emit } = fixture((params, method) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [9] };
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 8, mode: 'selectSingle', frameId: 'F1' });
    }
  });
  const setFiles = test.mock.fn(async ({ token, mode }) => ({ dispatched: true, token, mode }));
  const receipt = await driver.upload({ tabId: 7, check: async () => {}, start: async () => a, setFiles });
  assert.equal(receipt.mode, 'selectSingle');
  assert.equal(setFiles.mock.callCount(), 1);
});

test('an abort while the chooser frame check is pending ends the wait', async () => {
  const abort = new AbortController();
  const tree = Promise.withResolvers();
  const { driver, emit } = fixture((params, method) => {
    if (method === 'Page.getFrameTree') {
      abort.abort(new Error('Stopped'));
      return tree.promise;
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      emit(7, 'Page.fileChooserOpened', { backendNodeId: 5, mode: 'selectSingle', frameId: 'F2' });
    }
  });
  const setFiles = test.mock.fn();
  const uploading = driver.upload({
    tabId: 7, origin: 'https://fixture.test', signal: abort.signal,
    check: async () => {}, start: async () => a, setFiles,
  });
  tree.resolve({ frameTree: { frame: { id: 'F2', url: 'https://ads.test/frame' } } });
  await assert.rejects(uploading, { message: 'Stopped' });
  assert.equal(setFiles.mock.callCount(), 0, 'no files reach a chooser after the wait ends');
});

test('a dialog during the chooser click returns the queued receipt', async () => {
  const opening = Promise.withResolvers();
  const { driver } = fixture((params, method) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      opening.resolve();
      return new Promise(() => {});
    }
  });
  const result = await driver.upload({
    tabId: 7, check: async () => {}, start: async () => a,
    setFiles: async () => assert.fail('A dialog must stop the chooser upload.'),
    dialogOpening: () => ({ result: opening.promise, close() {} }),
  });
  assert.deepEqual(result, {
    dispatched: 'queued', requiresDialog: true,
    observed: 'A JavaScript dialog opened during pointer input. Handle it before continuing.',
  });
});

test('an aborted chooser wait restores interception without setting files', async () => {
  const abort = new AbortController();
  const { events, driver } = fixture((params, method) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') abort.abort(new Error('Stopped'));
  });
  const setFiles = test.mock.fn();
  await assert.rejects(driver.upload({
    tabId: 7, signal: abort.signal, check: async () => {}, start: async () => a, setFiles,
  }), { message: 'Stopped' });
  assert.equal(setFiles.mock.callCount(), 0, 'no files reach a chooser that never opened');
  assert.equal(events.some(({ method }) => method === 'DOM.setAttributeValue'), false);
  assert.deepEqual(events.filter(({ method }) => method === 'Page.setInterceptFileChooserDialog')
    .map(({ params }) => params), [{ enabled: true }], 'the ended lease cannot send the disable command');
});

test('the driver exposes ref-free keys, typed text and wheel input', async () => {
  const sent = [];
  const api = {
    runtime: { getPlatformInfo: async () => ({ os: 'linux' }) },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_target, method, params) { sent.push([method, params.type ?? params.text]); },
    },
  };
  const driver = createInteractionDriver(api);
  const scope = { tabId: 7, check: async () => {} };
  await driver.keys({ ...scope, keys: 'Tab', repeat: 1 });
  await driver.insertText({ ...scope, text: 'x' });
  await driver.wheel({ ...scope, point: a, direction: 'down', pixels: 10 });
  assert.deepEqual(sent, [
    ['Input.dispatchKeyEvent', 'rawKeyDown'], ['Input.dispatchKeyEvent', 'keyUp'], ['Input.insertText', 'x'],
    ['Input.dispatchMouseEvent', 'mouseMoved'], ['Input.dispatchMouseEvent', 'mouseWheel'],
  ]);
});
