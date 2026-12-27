import assert from 'node:assert/strict';
import test from 'node:test';
import { page, point } from '../../../fixtures/synthetic-page.mjs';

test('a synthetic target in an unchecked document reveals no field value or label', (t) => {
  const { get, run, state } = page(t, '<textarea id="card" aria-label="4111111111111111">4111111111111111</textarea>');
  globalThis.__ainsepDescribeSyntheticTarget = undefined;
  state.hit = () => get('card');
  const receipt = run({ kind: 'pointer', action: 'hover', point });
  assert.deepEqual(receipt.target, { tag: 'textarea', label: '' });
});

test('a click moves the pointer, presses the button, focuses the control and reports the target', (t) => {
  const { get, run, take, state, document } = page(t, '<button id="go" aria-label="  Go   now ">Go</button>');
  state.hit = () => get('go');
  assert.deepEqual(run({ kind: 'pointer', action: 'click', point }), {
    target: { tag: 'button', label: 'Go now' },
    canceled: false,
    emulated: [],
  });
  assert.deepEqual(take(), [
    'pointerover:go',
    'pointerenter:go',
    'mouseover:go',
    'mouseenter:go',
    'pointermove:go',
    'mousemove:go',
    'pointerdown:go',
    'mousedown:go',
    'pointerup:go',
    'mouseup:go',
    'click:go',
  ]);
  assert.equal(document.activeElement, get('go'));

  run({ kind: 'pointer', action: 'double', point });
  assert.deepEqual(
    take(),
    [
      'pointermove:go',
      'mousemove:go',
      'pointerdown:go',
      'mousedown:go',
      'pointerup:go',
      'mouseup:go',
      'click:go',
      'pointerdown:go',
      'mousedown:go',
      'pointerup:go',
      'mouseup:go',
      'click:go',
      'dblclick:go',
    ],
    'the hovered target is not entered again',
  );
});

test('a press keeps the button down until its release clicks the control', (t) => {
  const { get, run, take, state, document } = page(t, '<button id="go"><b id="label">Go</b></button>');
  state.hit = () => get('go');
  const pressed = run({ kind: 'pointer', action: 'press', point });
  assert.deepEqual(pressed, { target: { tag: 'button', label: 'Go' }, emulated: [] });
  assert.deepEqual(take().slice(-3), ['mousemove:go', 'pointerdown:go', 'mousedown:go']);
  assert.equal(document.activeElement, get('go'));
  assert.deepEqual(run({ kind: 'pointer', action: 'release' }), { canceled: false, emulated: [] });
  assert.deepEqual(take(), ['pointerup:go', 'mouseup:go', 'click:go']);
  assert.deepEqual(run({ kind: 'pointer', action: 'release' }), { error: 'No button is held down in this page.' });
});

test('a release follows what is under the pointer after the page changed during the hold', (t) => {
  const { get, run, take, state } = page(
    t,
    '<button id="go"><b id="label">Go</b><i id="done"></i></button><button id="off" disabled>Off</button>',
  );
  const hold = (pressed, over, change = () => {}) => {
    state.hit = () => pressed;
    run({ kind: 'pointer', action: 'press', point });
    change();
    take();
    state.hit = () => over;
    return run({ kind: 'pointer', action: 'release' }).canceled;
  };
  assert.equal(hold(get('label'), get('done')), false);
  assert.deepEqual(take(), ['pointerup:done', 'mouseup:done', 'click:go'], 'click the control that holds both');
  assert.equal(hold(get('off'), get('off')), true);
  assert.deepEqual(take(), ['pointerup:off', 'mouseup:off'], 'a disabled control is not clicked');
  const go = get('go');
  const off = get('off');
  assert.equal(
    hold(go, off, () => go.remove()),
    true,
  );
  assert.deepEqual(take(), ['pointerup:off', 'mouseup:off'], 'a control that is gone is not clicked');
  assert.equal(hold(off, null), true);
  assert.deepEqual(take(), ['pointerup:off', 'mouseup:off'], 'fall back to the pressed control');
});

test('hover leaves the previous target, right-click opens the context menu and blurs focus elsewhere', (t) => {
  const { get, run, take, state, document } = page(t, '<button id="go">Go</button><p id="text">Some   text</p>');
  state.hit = () => get('go');
  run({ kind: 'pointer', action: 'click', point });
  take();
  state.hit = () => get('text');
  assert.deepEqual(run({ kind: 'pointer', action: 'hover', point }), {
    target: { tag: 'p', label: 'Some text' },
    emulated: [],
  });
  assert.deepEqual(take().slice(0, 4), ['pointerout:go', 'pointerleave:go', 'mouseout:go', 'mouseleave:go']);
  assert.deepEqual(run({ kind: 'pointer', action: 'right', point }), {
    target: { tag: 'p', label: 'Some text' },
    canceled: false,
    emulated: [],
  });
  assert.equal(take().at(-1), 'contextmenu:text');
  assert.equal(document.activeElement, document.body, 'pressing outside a control blurs the focused control');
  run({ kind: 'pointer', action: 'click', point });
  assert.equal(document.activeElement, document.body);
  take();

  get('text').remove();
  state.hit = () => get('go');
  run({ kind: 'pointer', action: 'hover', point });
  assert.deepEqual(take().slice(0, 2), ['pointerover:go', 'pointerenter:go'], 'a removed target is not left');
});

test('cancelled pointer and mouse events keep focus and report a cancelled click', (t) => {
  const { get, run, take, state, document } = page(t, '<button id="a">A</button><button id="b">B</button>');
  get('a').addEventListener('pointerdown', (event) => event.preventDefault());
  get('b').addEventListener('mousedown', (event) => event.preventDefault());
  get('b').addEventListener('contextmenu', (event) => event.preventDefault());
  state.hit = () => get('a');
  assert.equal(run({ kind: 'pointer', action: 'click', point }).canceled, false);
  assert.ok(!take().includes('mousedown:a'), 'a cancelled pointerdown suppresses mousedown');
  assert.equal(document.activeElement, document.body);
  state.hit = () => get('b');
  assert.equal(run({ kind: 'pointer', action: 'right', point }).canceled, true);
  assert.equal(document.activeElement, document.body);
});

test('pointer input reports a missing element, unsupported operations and nested frame coordinates', (t) => {
  const { get, run, state, styles, frameIds, document } = page(t, '<iframe id="inner"></iframe>');
  assert.deepEqual(run({ kind: 'pointer', action: 'click', point }), {
    error: 'There is no element at that point in the page.',
  });
  assert.deepEqual(run({ kind: 'unknown' }), { error: 'Unsupported synthetic input.' });
  const frame = get('inner');
  frame.getBoundingClientRect = () => ({ left: 1, top: 2 });
  styles.set(frame, { paddingLeft: '1px', paddingTop: '2px' });
  frameIds.set(frame, 6);
  state.hit = () => frame;
  assert.deepEqual(run({ kind: 'pointer', action: 'click', point: { x: 10, y: 10 } }), {
    frame: { frameId: 6, point: { x: 8, y: 6 } },
  });
  assert.deepEqual(run({ kind: 'pointer', action: 'drag', point: { x: 10, y: 10 }, end: { x: 20, y: 30 } }), {
    frame: { frameId: 6, point: { x: 8, y: 6 }, end: { x: 18, y: 26 } },
  });
  const legacy = document.createElement('frame');
  legacy.getBoundingClientRect = () => ({ left: 0, top: 0 });
  frameIds.set(legacy, 8);
  state.hit = () => legacy;
  assert.deepEqual(run({ kind: 'pointer', action: 'hover', point }).frame.frameId, 8);
});

test('the chrome namespace stands in when the browser namespace is absent', (t) => {
  const { get, run, state, frameIds } = page(t, '<iframe id="inner"></iframe>', { api: 'chrome' });
  const frame = get('inner');
  frame.getBoundingClientRect = () => ({ left: 0, top: 0 });
  frameIds.set(frame, 3);
  state.hit = () => frame;
  assert.equal(run({ kind: 'pointer', action: 'hover', point }).frame.frameId, 3);
});

test('hit testing descends open shadow roots until a root reports no deeper element', (t) => {
  const { get, run, state, document } = page(t, '<div id="host"></div><div id="other"></div>');
  const host = get('host');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<button id="inside">Inside</button>';
  const inside = root.getElementById('inside');
  state.hit = () => host;
  for (const [hit, tag] of [
    [inside, 'button'],
    [host, 'div'],
    [null, 'div'],
  ]) {
    root.elementFromPoint = () => hit;
    assert.equal(run({ kind: 'pointer', action: 'hover', point }).target.tag, tag);
  }
  assert.equal(document.activeElement, document.body);
});

test('dragging a draggable element runs HTML drag and drop onto the accepting target', (t) => {
  const { get, run, take, state } = page(t, '<div id="card">Card</div><div id="zone">Zone</div>');
  const card = get('card');
  const zone = get('zone');
  card.draggable = true;
  zone.addEventListener('dragover', (event) => event.preventDefault());
  zone.addEventListener('drop', (event) => event.preventDefault());
  state.hit = (x) => (x === 30 ? null : x > 50 ? zone : card);
  const result = run({ kind: 'pointer', action: 'drag', point: { x: 10, y: 10 }, end: { x: 90, y: 10 } });
  assert.deepEqual(result, {
    source: { tag: 'div', label: 'Card' },
    dragged: true,
    dropped: true,
    target: { tag: 'div', label: 'Zone' },
    emulated: [],
  });
  const events = take();
  assert.ok(events.includes('dragstart:card'));
  assert.ok(events.includes('dragleave:card'));
  assert.ok(events.includes('dragenter:zone'));
  assert.deepEqual(events.slice(-2), ['drop:zone', 'dragend:card']);
});

for (const [name, accepts] of [
  ['a target that never accepts the drag', false],
  ['a target that accepts the drag but ignores the drop', true],
]) {
  test(`HTML drag and drop reports no drop on ${name}`, (t) => {
    const { get, run, state, take } = page(t, '<div id="card">Card</div><div id="zone">Zone</div>');
    get('card').draggable = true;
    if (accepts) get('zone').addEventListener('dragover', (event) => event.preventDefault());
    state.hit = (x) => (x > 50 ? get('zone') : get('card'));
    assert.deepEqual(run({ kind: 'pointer', action: 'drag', point, end: { x: 90, y: 10 } }), {
      source: { tag: 'div', label: 'Card' },
      target: { tag: 'div', label: 'Zone' },
      dragged: true,
      dropped: false,
      emulated: [],
    });
    assert.deepEqual(
      take().filter((event) => event.startsWith('drop:') || event.startsWith('dragend:')),
      accepts ? ['drop:zone', 'dragend:card'] : ['dragend:card'],
    );
  });
}

test('a cancelled drag start stops HTML drag and drop', (t) => {
  const { get, run, state, take } = page(t, '<div id="card">Card</div>');
  get('card').draggable = true;
  get('card').addEventListener('dragstart', (event) => event.preventDefault());
  state.hit = () => get('card');
  assert.deepEqual(run({ kind: 'pointer', action: 'drag', point, end: { x: 9, y: 9 } }), {
    source: { tag: 'div', label: 'Card' },
    dragged: false,
    canceled: true,
    emulated: [],
  });
  assert.deepEqual(
    take().filter((event) => event.startsWith('drag') || event.startsWith('drop:')),
    ['dragstart:card'],
  );
});

test('dragging a plain element moves the pressed pointer and releases it over the final target', (t) => {
  const { get, run, take, state } = page(t, '<div id="handle">Handle</div><div id="slot">Slot</div>');
  state.hit = (x) => (x === 30 ? null : x > 50 ? get('slot') : get('handle'));
  assert.deepEqual(run({ kind: 'pointer', action: 'drag', point: { x: 10, y: 10 }, end: { x: 90, y: 10 } }), {
    source: { tag: 'div', label: 'Handle' },
    dragged: true,
    target: { tag: 'div', label: 'Slot' },
    emulated: [],
  });
  assert.deepEqual(take().slice(-2), ['pointerup:slot', 'mouseup:slot']);
  get('handle').addEventListener('pointerdown', (event) => event.preventDefault());
  get('handle').draggable = true;
  assert.equal(
    run({ kind: 'pointer', action: 'drag', point: { x: 10, y: 10 }, end: { x: 20, y: 10 } }).dropped,
    undefined,
  );
});

test('wheel input scrolls the nearest scrollable ancestor unless the page cancels it', (t) => {
  const { get, run, state, scrollable } = page(
    t,
    '<div id="outer"><div id="box"><div id="side"><span id="leaf">Leaf</span></div></div></div>',
  );
  scrollable(get('box'), { style: { overflowY: 'auto' } });
  scrollable(get('side'), { size: 50, style: { overflowY: 'scroll', overflowX: 'scroll' } });
  scrollable(get('outer'), { style: { overflowX: 'overlay' } });
  state.hit = () => get('leaf');
  assert.deepEqual(run({ kind: 'pointer', action: 'wheel', point, delta: { x: 0, y: 40 } }), {
    target: { tag: 'span', label: 'Leaf' },
    canceled: false,
    scrolled: true,
    emulated: ['scroll'],
  });
  assert.equal(get('box').scrollTop, 40);
  assert.equal(run({ kind: 'pointer', action: 'wheel', point, delta: { x: 30, y: 0 } }).scrolled, true);
  assert.equal(get('outer').scrollLeft, 30);
  get('leaf').addEventListener('wheel', (event) => event.preventDefault());
  assert.deepEqual(run({ kind: 'pointer', action: 'wheel', point, delta: { x: 0, y: 40 } }), {
    target: { tag: 'span', label: 'Leaf' },
    canceled: true,
    scrolled: false,
    emulated: [],
  });
});

test('wheel input climbs out of shadow roots and falls back to the document scroller', (t) => {
  const { get, run, take, state, document, scrollable } = page(t, '<div id="host"></div><main id="main"></main>');
  const root = get('host').attachShadow({ mode: 'open' });
  root.innerHTML = '<span id="inner">Inner</span>';
  state.hit = () => get('host');
  root.elementFromPoint = () => root.getElementById('inner');
  assert.equal(run({ kind: 'pointer', action: 'wheel', point, delta: { x: 0, y: 10 } }).scrolled, false);
  assert.deepEqual(
    take().filter((event) => event.startsWith('scroll:')),
    ['scroll:html:0,10'],
  );
  const scroller = get('main');
  scrollable(scroller);
  document.scrollingElement = scroller;
  root.elementFromPoint = () => null;
  assert.equal(run({ kind: 'pointer', action: 'wheel', point, delta: { x: 0, y: 10 } }).scrolled, true);
  assert.equal(scroller.scrollTop, 10, 'the configured document scroller moves by the wheel delta');
});

test('moving into a menu child keeps the menu open and avoids disabled clicks', (t) => {
  const { get, run, state, take } = page(t, '<div id="menu"><button disabled id="child">Item</button></div>');
  state.hit = () => get('menu');
  run({ kind: 'pointer', action: 'hover', point });
  take();
  state.hit = () => get('child');
  assert.equal(run({ kind: 'pointer', action: 'click', point }).canceled, true);
  const events = take();
  assert.ok(!events.includes('mouseleave:menu'));
  assert.ok(!events.includes('click:child'));
});

test('middle-click carries modifiers on auxiliary events without a left click', (t) => {
  const { get, run, state } = page(t, '<button id="go">Go</button>');
  const target = get('go');
  state.hit = () => target;
  const events = [];
  for (const name of ['pointerdown', 'pointerup', 'click', 'auxclick']) {
    target.addEventListener(name, (event) =>
      events.push([
        event.type,
        event.button,
        event.buttons,
        event.altKey,
        event.ctrlKey,
        event.metaKey,
        event.shiftKey,
      ]),
    );
  }
  run({ kind: 'pointer', action: 'middle', point, modifiers: ['alt', 'ctrl', 'meta', 'shift'] });
  assert.deepEqual(events, [
    ['pointerdown', 1, 4, true, true, true, true],
    ['pointerup', 1, 0, true, true, true, true],
    ['auxclick', 1, 0, true, true, true, true],
  ]);
});

test('held Firefox events track the last position and consume the original press once', (t) => {
  const { get, run, take, state } = page(t, '<button id="go">Go</button>');
  const target = get('go');
  state.hit = () => target;
  const pressId = 'held';
  const kind = 'pointer';
  const end = { x: 45, y: 60 };
  const events = [];
  target.addEventListener('pointermove', (event) => events.push([event.buttons, event.clientX, event.metaKey]));
  target.addEventListener('pointerup', (event) => events.push([event.buttons, event.clientX, event.metaKey]));
  const missing = { error: 'No button is held down in this page.' };
  assert.deepEqual(run({ kind, action: 'move', pressId, point }), missing);
  run({ kind, action: 'press', pressId, point, button: 'right', modifiers: ['shift'] });
  run({ kind, action: 'move', pressId, point: end, modifiers: ['meta'] });
  assert.equal(run({ kind, action: 'release', pressId, cleanup: true }).canceled, true);
  assert.deepEqual(run({ kind, action: 'release', pressId }), missing);
  assert.deepEqual(events.slice(-2), [
    [2, end.x, true],
    [0, end.x, true],
  ]);
  assert.deepEqual(take().slice(-2), ['pointerup:go', 'mouseup:go']);
});

test('synthetic receipts use the checked label reader without returning field contents', (t) => {
  const { get, run, state } = page(
    t,
    '<textarea id="editor">4111111111111111</textarea><button id="card" aria-label="Report 4111111111111111">Run</button><label for="cvv">Security code</label><textarea id="cvv">private value</textarea>',
  );
  for (const [id, expected] of [
    ['editor', ''],
    ['cvv', 'Sensitive field'],
  ]) {
    get(id).focus();
    const result = run({ kind: 'keys', presses: [] });
    assert.equal(result.target.label, expected);
  }
  state.hit = () => get('card');
  const button = run({ kind: 'pointer', action: 'hover', point });
  assert.equal(button.target.label, 'Report [masked]');
});

test('an exact Firefox ref rechecks its field and retained Enter proof', (t) => {
  const { get, run } = page(t, '<input id="original"><input id="other">');
  const target = get('original');
  globalThis.__ainsepDocumentNodes = new Map([['typed', { el: target }]]);
  globalThis.__ainsepTypedValue = { token: 'proof', matches: (el) => el.value === 'first' };
  const operation = { kind: 'keys', presses: [], ref: 'typed', enterToken: 'proof' };
  get('other').focus();
  assert.match(run(operation).error, /lost focus/u);
  target.focus();
  assert.match(run(operation).error, /value changed/u);
  target.value = 'first';
  assert.equal(run(operation).presses, 0);
});

test('an explicit synthetic release can route through a frame and clear inherited modifiers', (t) => {
  const { get, run, state, frameIds } = page(t, '<iframe id="frame"></iframe><button id="go">Go</button>');
  const frame = get('frame');
  frameIds.set(frame, 9);
  state.hit = () => frame;
  assert.equal(run({ kind: 'pointer', action: 'release', pressId: 'different', point }).frame.frameId, 9);
  state.hit = () => get('go');
  assert.match(run({ kind: 'pointer', action: 'release', pressId: 'different', point }).error, /No button/u);
  const result = [];
  get('go').onpointerup = (event) => result.push(event.ctrlKey);
  run({ kind: 'pointer', action: 'press', pressId: 'control-click', point, modifiers: ['ctrl'] });
  run({ kind: 'pointer', action: 'release', pressId: 'control-click', point, modifiers: [] });
  assert.deepEqual(result, [false]);
});

test('a checked Firefox pointer ref uses its own closed shadow root rather than its host', (t) => {
  const { get, run, state } = page(t, '<div id="host"></div>');
  const host = get('host');
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<button>Closed button</button>';
  const button = root.querySelector('button');
  root.elementFromPoint = () => button;
  state.hit = () => host;
  globalThis.__ainsepDocumentNodes = new Map([['closed:1', { el: button }]]);
  let hits = 0;
  button.onclick = () => hits++;
  const result = run({ kind: 'pointer', action: 'click', point, targetRef: 'closed:1', modifiers: ['shift'] });
  assert.equal(result.target.label, 'Closed button');
  assert.equal(hits, 1);
});
