import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { operateOnDocument } from '../../../../src/core/page/page.js';
import { globals } from '../../../fixtures/panel-dom.mjs';

const origin = 'https://fixture.test';
const readId = '00000000-0000-4000-8000-000000000001';

function treePage(t, markup) {
  const { window } = new JSDOM(markup, { url: `${origin}/start`, pretendToBeVisual: true });
  const { document } = window;
  // jsdom has no layout, so give rendered elements a nonzero box for visibility checks.
  const box = { left: 1, top: 1, right: 9, bottom: 9, width: 8, height: 8 };
  window.Element.prototype.getClientRects = () => [box];
  window.Range.prototype.getClientRects = () => [box];
  const bindings = {
    window,
    Event: window.Event,
    document,
    location: window.location,
    getComputedStyle(element) {
      // jsdom can leave computed visibility empty, so supply the browser's default for visibility checks.
      const { visibility, opacity, display } = window.getComputedStyle(element);
      return { visibility: visibility || 'visible', opacity, display };
    },
    // jsdom has no extension API, so expose no closed roots through the Chrome API shape.
    chrome: { dom: { openOrClosedShadowRoot: () => null } },
    __ainsepDocumentNodes: undefined,
    __ainsepStableRefs: undefined,
    __ainsepTreeReads: undefined,
  };
  for (const name of [
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLOptionElement',
  ]) {
    bindings[name] = window[name];
  }
  globals(t, bindings);
  t.after(() => window.close());
  const read = (options = {}) =>
    operateOnDocument({ kind: 'read-tree', origin, snapshotId: readId, filter: 'all', budget: 160 * 1024, ...options });
  return { document, read, get: (id) => document.getElementById(id) };
}

test('the accessibility tree excludes the agent indicator host and its descendants', (t) => {
  const { get, read } = treePage(
    t,
    '<button>Page control</button><div id="indicator"><button>AINSEP is working here</button></div>',
  );
  globals(t, { __ainsepAgentGlow: { host: get('indicator') } });
  const { tree } = read();
  assert.deepEqual(
    tree.map(({ name }) => name),
    ['Page control'],
  );
});

// jsdom omits isContentEditable, so mark editable hosts the way a browser reports them.
function editable(element) {
  Object.defineProperty(element, 'isContentEditable', { value: true });
}

test('a fresh tree probe starts at the requested earlier page offset', (t) => {
  const { get, read } = treePage(t, '<button id="first">First</button><button>Second</button>');
  const { refs } = read();
  const refresh = { snapshotId: `${readId}-refresh`, incremental: true, offset: 1 };
  assert.deepEqual(
    read(refresh).tree.map(({ name }) => name),
    ['Second'],
  );
  get('first').remove();
  assert.deepEqual(read(refresh).tree, []);
  assert.deepEqual(read({ ...refresh, ref: refs[0] }), { expired: true });
});

test('a page tree read reports roles, names, values, states, levels and links with action references', (t) => {
  const { read, get } = treePage(
    t,
    `<title>  Fixture
      page </title>
    <nav aria-label="Main"><ul><li><a id="home" href="/home">Home <b>page</b></a></li></ul></nav>
    <h2 id="title">Heading <span>text</span></h2>
    <div role="heading">Plain heading</div>
    <p>Intro <b>bold</b> words</p>
    <!-- a comment -->
    <script>ignored()</script>
    <label for="name">Name</label><input id="name" value="Ada" required>
    <input id="agree" type="checkbox" checked>
    <input type="range" aria-label="Volume" value="4">
    <select id="size" aria-label="Size"><option>Small</option><option selected>Large</option></select>
    <textarea id="notes" aria-labelledby="title">Notes text</textarea>
    <div id="editor" contenteditable="true">Draft <b>words</b></div>
    <button aria-expanded="true">Open</button>
    <button aria-expanded="false" disabled>Closed</button>
    <details open><summary>More</summary>Details body</details>
    <details><summary>Less</summary></details>
    <div role="option" aria-selected="true" aria-disabled="true" aria-level="2">Picked</div>
    <div role="slider" aria-valuetext="Loud" aria-valuenow="9" tabindex="0">Level</div>
    <div role="spinbutton" aria-valuenow="3" tabindex="0" aria-required="true"></div>
    <progress value="5" max="10"></progress><progress></progress><meter value="2"></meter>
    <div role="progressbar" aria-label="Busy"></div>
    <img alt=""><img alt="Logo"><img src="pixel.png" title="Pixel">
    <input placeholder="Search here">
    <a name="anchor" aria-label="Anchor"><span aria-label="Badge">New</span> arrival</a>
    <span style="display:none">Gone</span><span hidden>Hidden</span><span aria-hidden="true">Muted</span>
    <span style="visibility:hidden">Invisible</span>
    <section><p>Section text</p></section>
    <div role="presentation">Shown</div>
    <custom-host id="host"><span slot="label">Slotted</span></custom-host>
    <iframe title="Embedded"></iframe>`,
  );
  const host = get('host');
  host.attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow <slot name="label"></slot></button>';
  editable(get('editor'));
  for (const child of get('editor').querySelectorAll('*')) editable(child);
  get('name').focus();
  const { tree, refs, nodeCount, title, nextOffset, truncated } = read();
  assert.equal(title, 'Fixture page');
  assert.equal(nextOffset, undefined);
  assert.equal(truncated, undefined);
  // References are checked separately, so compare the rest of each node.
  const strip = (nodes) =>
    nodes.map(({ children, ...node }) => {
      delete node.ref;
      return { ...node, ...(children && { children: strip(children) }) };
    });
  assert.deepEqual(strip(tree), [
    {
      role: 'navigation',
      name: 'Main',
      children: [
        {
          role: 'list',
          children: [{ role: 'listitem', children: [{ role: 'link', name: 'Home page', href: `${origin}/home` }] }],
        },
      ],
    },
    { role: 'heading', name: 'Heading text', level: 2 },
    { role: 'heading', name: 'Plain heading' },
    { role: 'text', name: 'Intro bold words' },
    { role: 'text', name: 'Name' },
    { role: 'textbox', name: 'Name', value: 'Ada', state: { focused: true, required: true } },
    { role: 'checkbox', state: { checked: true } },
    { role: 'slider', name: 'Volume', value: '4' },
    {
      role: 'combobox',
      name: 'Size',
      value: 'Large',
      children: [
        { role: 'option', name: 'Small' },
        { role: 'option', name: 'Large', state: { selected: true } },
      ],
    },
    { role: 'textbox', name: 'Heading text', value: 'Notes text' },
    { role: 'textbox', value: 'Draft words' },
    { role: 'button', name: 'Open', state: { expanded: true } },
    { role: 'button', name: 'Closed', state: { expanded: false, disabled: true } },
    {
      role: 'group',
      children: [
        { role: 'button', name: 'More', state: { expanded: true } },
        { role: 'text', name: 'Details body' },
      ],
    },
    { role: 'group', children: [{ role: 'button', name: 'Less', state: { expanded: false } }] },
    { role: 'option', name: 'Picked', level: 2, state: { disabled: true, selected: true } },
    { role: 'slider', value: 'Loud', children: [{ role: 'text', name: 'Level' }] },
    { role: 'spinbutton', value: '3', state: { required: true } },
    { role: 'progressbar', value: '5' },
    { role: 'progressbar' },
    { role: 'meter', value: '2' },
    { role: 'progressbar', name: 'Busy' },
    { role: 'img', name: 'Logo' },
    { role: 'img', name: 'Pixel' },
    { role: 'textbox', name: 'Search here' },
    {
      role: 'generic',
      name: 'Anchor',
      children: [
        { role: 'generic', name: 'Badge', children: [{ role: 'text', name: 'New' }] },
        { role: 'text', name: 'arrival' },
      ],
    },
    { role: 'text', name: 'Section text' },
    { role: 'text', name: 'Shown' },
    { role: 'button', name: 'Shadow Slotted' },
    { role: 'iframe', name: 'Embedded' },
  ]);
  assert.equal(nodeCount, 42);
  const actionable = ['home', 'name', 'agree'].map((id) => get(id));
  for (const [index, element] of actionable.entries()) {
    const ref = `${readId}:${index + 1}`;
    assert.equal(refs[index], ref, 'number references in reading order');
    assert.equal(globalThis.__ainsepDocumentNodes.get(ref).el, element, 'register the element for the action tools');
  }
  assert.equal(
    tree[0].children[0].children[0].children[0].ref,
    refs[0],
    'nested actionable nodes carry their reference',
  );
  assert.equal(refs.length, 16, 'every rendered actionable element has a reference');
});

test('a page tree read filters actionable elements, limits depth and starts at a referenced element', (t) => {
  const { read, get } = treePage(
    t,
    `<main>Lead<h1>Title</h1><form aria-label="Login"><input id="user"><button style="opacity:0">Hidden</button>
      <div aria-label="Group">Plain <a href="/next" id="next">Next</a></div></form></main>`,
  );
  const interactive = read({ filter: 'interactive' });
  assert.deepEqual(
    interactive.tree.map(({ role, name, ref }) => [role, name, Boolean(ref)]),
    [
      ['textbox', undefined, true],
      ['button', 'Hidden', false],
      ['link', 'Next', true],
    ],
    'keep only actionable elements and give references only to visible ones',
  );
  const shallow = read({ depth: 1 });
  assert.deepEqual(shallow.tree, [{ role: 'main' }], 'stop at the requested depth');
  const two = read({ depth: 2 });
  assert.deepEqual(
    two.tree[0].children.map(({ role, name }) => [role, name]),
    [
      ['text', 'Lead'],
      ['heading', 'Title'],
      ['form', 'Login'],
    ],
    'include text and elements down to the requested depth',
  );
  assert.equal(globalThis.__ainsepDocumentNodes.has(interactive.refs[1]), true, 'a fresh read retains live tree refs');
  const nextRef = read({ filter: 'interactive' }).refs[1];
  assert.equal(globalThis.__ainsepDocumentNodes.get(nextRef).el, get('next'));
  const subtree = read({ ref: nextRef, snapshotId: '00000000-0000-4000-8000-000000000009' });
  assert.deepEqual(subtree.tree, [{ ref: nextRef, role: 'link', name: 'Next', href: `${origin}/next` }]);
  assert.equal(globalThis.__ainsepDocumentNodes.has(nextRef), true, 'a subtree read retains live refs');
  const subtreeRef = subtree.refs[0];
  assert.equal(subtreeRef, nextRef);
  assert.deepEqual(read({ ref: `${readId}:999` }), {
    error: 'This reference is no longer available. Take a fresh snapshot.',
  });
  get('next').remove();
  assert.deepEqual(read({ ref: subtreeRef }), {
    error: 'This reference is no longer available. Take a fresh snapshot.',
  });
});

test('a long page tree read continues from a cursor with its ancestors and caps single strings', (t) => {
  const items = Array.from({ length: 30 }, (_, index) => `<li>${String(index).padEnd(6000, '"')}</li>`).join('');
  const { read } = treePage(t, `<nav aria-label="Pages"><ul>${items}</ul></nav><p>${'x'.repeat(120_000)}</p>`);
  const first = read();
  assert.equal(first.nodeCount, 63);
  assert.ok(first.nextOffset > 2 && first.nextOffset < 63, 'stop before the byte budget');
  const reply = JSON.stringify(first);
  assert.ok(reply.length + JSON.stringify(reply).length < 256 * 1024, 'both reply copies fit in one message');
  const pages = [first];
  for (let page = pages.at(-1); page.nextOffset; page = pages.at(-1)) {
    pages.push(read({ snapshotId: readId.replace('1', '2'), cursor: { id: readId, offset: page.nextOffset } }));
  }
  assert.ok(pages.length >= 3, 'a long read spans several pages');
  const second = pages[1];
  assert.equal(second.tree[0].role, 'navigation');
  assert.equal(second.tree[0].continued, true, 'repeat ancestors from the earlier page as continued nodes');
  assert.deepEqual(Object.keys(second.tree[0].children[0]), ['role', 'continued', 'children']);
  const last = pages.at(-1);
  assert.equal(last.truncated, true, 'flag strings cut to the single node limit');
  assert.equal(last.tree.at(-1).name.length, 50_000);
  assert.equal(last.nextOffset, undefined);
  assert.deepEqual(read({ cursor: { id: readId, offset: 63 } }), {
    error: 'This page read expired. Read the page again without a cursor.',
  });
  assert.match(read({ cursor: { id: 'other', offset: 1 } }).error, /expired/);
  globalThis.__ainsepDocumentNodes = new Map();
  assert.match(read({ cursor: { id: readId, offset: 1 } }).error, /expired/, 'a snapshot replaced the registry');
});

test('several page tree reads stay open for their cursors, up to sixteen', (t) => {
  const { read } = treePage(t, '<button>One</button><button>Two</button>');
  const ids = Array.from({ length: 17 }, (_, index) => `read-${index}`);
  for (const snapshotId of ids) read({ snapshotId });
  const resume = (id) => read({ cursor: { id, offset: 1 } });
  assert.match(resume(ids[0]).error, /expired/, 'the oldest read goes first');
  for (const id of ids.slice(1)) assert.equal(resume(id).error, undefined, id);
});

test('a page tree read starts a new page once it has numbered the most references an id allows', (t) => {
  const { read } = treePage(t, '<button></button>'.repeat(1000));
  globalThis.__ainsepDocumentNodes = new Map([['earlier', {}]]);
  const first = read({ snapshotId: 'r' });
  assert.equal(first.refs.length, 999);
  assert.equal(first.nextOffset, 999);
  assert.equal(globalThis.__ainsepDocumentNodes.has('earlier'), true, 'add to the existing registry');
  const second = read({ snapshotId: 's', cursor: { id: 'r', offset: 999 } });
  assert.deepEqual(second.refs, ['s:1']);
  assert.deepEqual(second.tree, [{ ref: 's:1', role: 'button' }]);
});

test('an empty page tree read returns no nodes', (t) => {
  const { read } = treePage(t, '<div style="display:none"><button>Hidden</button></div>');
  assert.deepEqual(read(), { title: '', tree: [], refs: [], nodeCount: 0 });
});

test('accessibility names prefer visible content and keep long names whole', (t) => {
  const { read } = treePage(
    t,
    `
    <button title="Fallback" placeholder="Other">Visible<span aria-hidden="true"> muted</span><span hidden> hidden</span></button>
    <span id="label" hidden>Referenced text<span aria-hidden="true"> muted</span></span>
    <input aria-labelledby="label" value="Ordinary">
    <button>${'x'.repeat(241)}<b>${'y'.repeat(323)}</b></button>
    <button>${'z'.repeat(321)}</button>
    <input type="password" value="secret">
    <input type="button" value="Continue" title="Fallback">
  `,
  );
  const page = read();
  assert.deepEqual(
    page.tree.map(({ name }) => name),
    ['Visible', 'Referenced text', `${'x'.repeat(241)} ${'y'.repeat(323)}`, 'z'.repeat(321), undefined, 'Continue'],
  );
  assert.equal(page.truncated, undefined);
  assert.equal(page.tree.at(-2).value, undefined);
});

test('one oversized first node and continuation ancestors fit the tree budget', (t) => {
  const { document, read } = treePage(t, '<input id="large">');
  const large = document.getElementById('large');
  const text = '\u0001'.repeat(12_000);
  large.setAttribute('role', text);
  large.setAttribute('aria-label', text);
  large.value = text;
  const first = read();
  assert.equal(first.truncated, true);
  assert.ok(first.tree[0].role.length >= 200 && first.tree[0].role.length < text.length);
  assert.equal(first.nextOffset, undefined);

  large.remove();
  let node = document.body;
  for (let index = 0; index < 150; index++) {
    const child = document.createElement('div');
    child.setAttribute('role', text.slice(0, 300));
    child.setAttribute('aria-label', text.slice(0, 300));
    node.append(child);
    node = child;
  }
  const beginning = read();
  assert.ok(beginning.nextOffset);
  const next = read({ cursor: { id: readId, offset: beginning.nextOffset } });
  assert.equal(next.truncated, true, 'continued ancestors share the byte budget');
  assert.ok(next.nextOffset > beginning.nextOffset, 'the continuation can still advance');
  const serialized = JSON.stringify(next);
  assert.ok(Buffer.byteLength(serialized) + Buffer.byteLength(JSON.stringify(serialized)) < 256 * 1024);
});

test('repeated tree reads, searches and selector resolution share one live element reference', (t) => {
  const { read, document, get } = treePage(t, '<button id="go">Continue</button>');
  const [ref] = read().refs;
  assert.ok(ref);
  assert.deepEqual(read({ snapshotId: 'other' }).refs, [ref]);
  assert.equal(read({ kind: 'rank-find', query: 'Continue', snapshotId: 'rank' }).matches[0].ref, ref);
  assert.equal(read({ kind: 'select-elements', selector: '#go', matchRef: 'selector:1' }).matches[0].ref, ref);
  assert.equal(globalThis.__ainsepDocumentNodes.size, 1);

  const button = get('go');
  button.remove();
  assert.deepEqual(read({ snapshotId: 'empty' }).refs, []);
  assert.equal(globalThis.__ainsepDocumentNodes.has(ref), false);
  document.body.append(button);
  assert.deepEqual(read({ snapshotId: 'restored' }).refs, ['restored:1']);
  assert.equal(globalThis.__ainsepDocumentNodes.has(ref), false);
});

test('ranked find uses roles, synonyms, placeholders, nearby text and live references', (t) => {
  const { document, get, read } = treePage(
    t,
    `<section><h2>Billing</h2><button>Log in</button></section>
    <section id="shipping"><h2>Shipping</h2><button>Log in</button></section>
    <input placeholder="Track order"><button id="search">Search</button>
    <input aria-label="Password" type="password"><button hidden>Log in</button>`,
  );
  const find = (query, options = {}) => read({ kind: 'rank-find', query, snapshotId: undefined, ...options });
  const ranked = find('Find the shipping sign in button');
  assert.equal(ranked.matches[0].context, 'Shipping');
  assert.equal(ranked.matches[0].name, 'Log in');
  assert.equal(ranked.matches[0].label, 'Log in');
  assert.equal(ranked.matches[0].role, 'button');
  const tied = find('sign in button', { snapshotId: 'tied' });
  assert.equal(tied.matches.length, 2);
  assert.equal(tied.matches[0].score, tied.matches[1].score);
  assert.equal(find('track order field').matches[0].name, 'Track order');
  assert.ok(!find('Password').matches.some(({ ref }) => ref));
  assert.deepEqual(find('please the').matches, []);
  const liveRef = ranked.matches[0].ref;
  const button = get('shipping').querySelector('button');
  button.textContent = 'Continue';
  assert.equal(read({ kind: 'read-ref', ref: liveRef }).label, 'Continue');
  assert.equal(read({ kind: 'inspect', action: 'click', ref: liveRef }).label, 'Continue');
  assert.equal(read({ kind: 'wait-probe', ref: liveRef }).matched, true);
  assert.deepEqual(find('track order', { ref: liveRef }).matches, []);
  assert.match(find('Anything', { ref: 'unknown' }).error, /no longer available/);
  document.body.append(button);
  assert.equal(read({ kind: 'read-ref', ref: liveRef }).label, 'Continue');
  button.remove();
  read();
  assert.match(read({ kind: 'read-ref', ref: liveRef }).error, /no longer visible/);
});

test('form fill handles typed controls, updates live state and preserves manual entry', (t) => {
  const { get, read } = treePage(
    t,
    `<input id="name" aria-label="Name"><textarea id="notes" aria-label="Notes"></textarea>
    <select id="select" aria-label="Select"><option value="a">First</option><option value="b">Second</option></select>
    <fieldset><legend>Tier</legend><label><input id="radio" type="radio" name="tier" value="one"> One</label></fieldset>
    <input id="check" type="checkbox" aria-label="Updates" checked>
    <input id="date" type="date" aria-label="Date"><input id="range" type="range" aria-label="Volume">
    <input id="pw" type="password" aria-label="Password"><input aria-label="Disabled" disabled>
    <input aria-label="Repeated"><input aria-label="Repeated"><button id="other">Other</button>`,
  );
  const fill = (field) => read({ kind: 'form-field', ...field });
  const ref = read().refs[0];
  const events = [];
  for (const type of ['input', 'change']) get('name').addEventListener(type, () => events.push(type));
  assert.deepEqual(fill({ ref, value: 'Ada' }), { dispatched: true, verified: true });
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(get('name').value, 'Ada');
  for (const [label, id, value, key, expected] of [
    ['Notes', 'notes', 'Some notes', 'value', 'Some notes'],
    ['Select', 'select', 'Second', 'value', 'b'],
    ['Select', 'select', 'a', 'value', 'a'],
    ['Tier', 'radio', 'one', 'checked', true],
    ['Updates', 'check', false, 'checked', false],
    ['Date', 'date', '2030-03-05', 'value', '2030-03-05'],
    ['Volume', 'range', 40, 'value', '40'],
  ]) {
    assert.equal(fill({ label, value }).verified, true, label);
    assert.equal(get(id)[key], expected);
  }
  assert.match(fill({ label: 'Password', value: 'blocked' }).error, /manually/);
  assert.equal(get('pw').value, '');
  assert.match(fill({ label: 'Disabled', value: 'blocked' }).error, /disabled/);
  assert.match(fill({ label: 'Select', value: 'Unknown' }).error, /unique choice/);
  assert.match(fill({ label: 'One', value: 'Unknown' }).error, /unique choice/);
  assert.match(fill({ label: 'Updates', value: 'yes' }).error, /unique choice/);
  assert.match(fill({ label: 'Repeated', value: 'ambiguous' }).error, /ambiguous/);
  assert.equal(fill({ label: 'Date', value: 'invalid' }).verified, false);
  get('name').addEventListener('input', () => get('name').remove());
  assert.equal(fill({ ref, value: 'Removed' }).verified, false);
  assert.match(fill({ ref, value: 'Detached' }).error, /missing/);
});

test('find preserves stable refs across snapshots and includes literal text matches', (t) => {
  const { get, read } = treePage(t, '<button id="apply">Apply</button><p>Apply later</p><p>Ordinary prose.</p>');
  const find = (query) =>
    read({ kind: 'rank-find', query, snapshotId: undefined, origin: undefined, origins: [origin] });
  const applied = find('Apply');
  assert.ok(applied.matches.some(({ name, score }) => name === 'Apply' && score > 6));
  assert.ok(applied.matches.some(({ text, score }) => text === 'Apply later' && score === 0));
  assert.deepEqual(find('Ordinary prose').matches, [{ text: 'Ordinary prose.', score: 0 }]);
  const { ref } = applied.matches[0];
  read({ kind: 'snapshot', maxElements: 4, snapshotId: 'fresh' });
  assert.equal(read({ kind: 'read-ref', ref }).label, 'Apply');
  get('apply').remove();
  read({ kind: 'snapshot', maxElements: 4, snapshotId: 'next' });
  assert.match(read({ kind: 'read-ref', ref }).error, /no longer visible/);
});

test('form fill resolves a named radio without a legend and refuses a non-field ref', (t) => {
  const { get, read } = treePage(
    t,
    '<label><input id="radio" type="radio" name="level" value="A"> Level A</label><button>Submit</button>',
  );
  const [radio, button] = read().refs;
  assert.deepEqual(read({ kind: 'form-field', label: 'level', value: 'A' }), { dispatched: true, verified: true });
  assert.equal(get('radio').checked, true);
  assert.equal(read({ kind: 'form-field', ref: radio, value: false }).verified, true);
  assert.match(read({ kind: 'form-field', ref: button, value: 'invalid' }).error, /writable field value/);
});

test('the handoff probe reports authentication signals without reading field values', (t) => {
  const { document, read, get } = treePage(
    t,
    `
    <button style="display:none">Sign out</button>
    <a id="account" href="/account">Account</a>
    <input type="password" value="private" id="password">
    <iframe title="CAPTCHA" id="challenge" style="display:none"></iframe>
  `,
  );
  const auth = () => read({ kind: 'auth-state' });
  assert.deepEqual(auth(), { challenge: true, signedIn: false });
  get('password').remove();
  assert.deepEqual(auth(), { challenge: false, signedIn: false });
  get('challenge').style.display = 'block';
  assert.deepEqual(auth(), { challenge: true, signedIn: false });
  get('challenge').remove();
  document.defaultView.history.replaceState({}, '', '/login');
  get('account').setAttribute('aria-label', 'Log out');
  assert.deepEqual(auth(), { challenge: true, signedIn: true });
});

test('form activation delivers one native checkbox change pair', (t) => {
  const { read, get } = treePage(t, '<input type="checkbox" aria-label="News" id="box">');
  const events = [];
  for (const type of ['click', 'input', 'change']) get('box').addEventListener(type, () => events.push(type));
  assert.equal(read({ kind: 'form-field', label: 'News', value: true }).verified, true);
  assert.deepEqual(events, ['click', 'input', 'change']);
});

test('tree reads can include viewport boxes for visible elements without exposing field values', (t) => {
  const { get, read } = treePage(
    t,
    `<button id="go">Go</button><input id="pw" type="password" value="secret">
    <span id="flat" aria-label="Flat">Flat</span><span id="zero" aria-label="Zero">Zero</span><p>Plain words</p>`,
  );
  get('go').getBoundingClientRect = () => ({ left: 10.125, top: 20.5, width: 30, height: 40 });
  get('pw').getBoundingClientRect = () => ({ left: 5, top: 6, width: 100, height: 20 });
  get('flat').getClientRects = () => [];
  const flatten = (nodes) => nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
  const named = (result, name) => flatten(result.tree).find((node) => node.name === name);
  const plain = read();
  assert.equal(named(plain, 'Go').box, undefined, 'boxes are optional');
  const boxed = read({ boxes: true });
  assert.deepEqual(named(boxed, 'Go').box, { x: 10.13, y: 20.5, width: 30, height: 40 });
  assert.equal(named(boxed, 'Flat').box, undefined, 'a hidden element has no box');
  assert.equal(named(boxed, 'Zero').box, undefined, 'a zero-area element has no box');
  assert.equal(flatten(boxed.tree).find((node) => node.role === 'text').box, undefined, 'text nodes have no box');
  const password = flatten(boxed.tree).find((node) => node.box?.x === 5);
  assert.deepEqual(password.box, { x: 5, y: 6, width: 100, height: 20 });
  assert.equal(password.value, undefined, 'a sensitive field keeps its value hidden');
});

test('pattern find returns matching nodes and text with local context and skips sensitive content', (t) => {
  const { get, read } = treePage(
    t,
    `<section aria-label="Orders"><h2>Order 42</h2><p>Item 42 ships</p>
      <button>Repeat</button><button>Repeat</button></section>
    <!-- a comment is not observation text -->
    <p>Same words</p><p>Same words</p>
    <div contenteditable="true" aria-label="Draft">Item 42 draft</div>
    <label>Password <input type="password" value="Item 42 secret"></label>
    <span style="display:none">Item 42 hidden</span>
    <nav aria-label="One"><nav aria-label="Two"><nav aria-label="Three"><p>Deep item</p></nav></nav></nav>
    <button id="ghost" aria-label="Ghost item">Ghost item</button>
    <p>Other words</p><ul><li>Solo entry</li></ul>`,
  );
  get('ghost').getClientRects = () => [];
  const found = read({ kind: 'pattern-find', pattern: 'Item\\s+4\\d', snapshotId: 'pattern' });
  const values = found.matches.map(({ text, name }) => text ?? name);
  assert.ok(values.includes('Item 42 ships'));
  assert.ok(!values.some((value) => /secret|hidden|draft/.test(value)), 'never read private content');
  assert.ok(found.matches.some(({ context }) => context.includes('Orders')));
  assert.equal(
    read({ kind: 'pattern-find', pattern: 'Deep item' }).matches[0].context,
    'navigation One > navigation Two > navigation Three',
    'keep the nearest three named ancestors',
  );
  assert.equal(
    read({ kind: 'pattern-find', pattern: 'Solo entry' }).matches[0].context,
    '',
    'skip ancestors without a name',
  );
  const generated = read({ kind: 'pattern-find', pattern: 'Repeat', snapshotId: undefined }).matches;
  assert.match(generated[0].ref, /^[0-9a-f-]{36}:1$/, 'a search across frames creates its own reference prefix');
  const same = read({ kind: 'pattern-find', pattern: 'Same' }).matches;
  assert.deepEqual(
    same.map(({ text }) => text),
    ['Same words', 'Same words'],
    'equal text in two places is two matches',
  );
  assert.notEqual(same[0].context, same[1].context, 'the context tells equal matches apart');
  assert.equal(
    read({ kind: 'pattern-find', pattern: 'Order' }).matches[0].ref,
    undefined,
    'a non-actionable match has no ref',
  );
  const ghost = read({ kind: 'pattern-find', pattern: 'Ghost' }).matches[0];
  assert.equal(ghost.name, 'Ghost item');
  assert.equal(ghost.ref, undefined, 'an invisible control has no action ref');
  assert.equal(read({ kind: 'pattern-find', pattern: 'Repeat' }).matches.length, 2, 'each matching control is a node');
  assert.deepEqual(read({ kind: 'pattern-find', pattern: '(' }), { error: 'Invalid search pattern.' });
  assert.match(read({ kind: 'pattern-find', pattern: 'Item', ref: 'missing' }).error, /no longer available/);
});

test('pattern find reads a line across inline elements and reports named elements once', (t) => {
  const { read } = treePage(
    t,
    `<p>Total: <b>$42</b> due<br>Later: <b>$7</b></p><p>Card 4111 1111 <b>1111 1111</b></p>
      <h2>Invoice <i>42</i></h2><p>See <a href="/terms">the terms</a> first</p>
      <div style="display:none"><button aria-label="Terms menu">Menu</button></div>
      <input type="password" aria-label="Terms password">
      <div contenteditable="true"><button>Terms draft</button></div>`,
  );
  const find = (pattern) => read({ kind: 'pattern-find', pattern }).matches;
  assert.deepEqual(
    find('^total: \\$\\d+ due$').map(({ text }) => text),
    ['Total: $42 due'],
    'a line break ends the line',
  );
  assert.equal(find('Card')[0].text, 'Card [masked]', 'mask a private number split by an inline element');
  assert.deepEqual(
    find('invoice').map(({ role, name, text }) => ({ role, name, text })),
    [{ role: 'heading', name: 'Invoice 42', text: undefined }],
  );
  const terms = find('terms');
  assert.deepEqual(
    terms.map(({ name, text }) => name ?? text),
    ['the terms', 'See the terms first'],
    'hidden controls and private content are not matches',
  );
  assert.ok(terms[0].ref);
});

test('pattern find returns matches up to the number asked for', (t) => {
  const items = Array.from({ length: 60 }, (_, index) => `<p>Item ${index}</p>`).join('');
  const { read } = treePage(t, items);
  assert.equal(read({ kind: 'pattern-find', pattern: 'Item' }).matches.length, 51, 'one more than a reply holds');
  assert.equal(read({ kind: 'pattern-find', pattern: 'Item', limit: 101 }).matches.length, 60);
  assert.equal(read({ kind: 'pattern-find', pattern: '^Item (?!0)', limit: 59 }).matches.length, 59);
  assert.deepEqual(read({ kind: 'pattern-find', pattern: 'Missing' }), { title: '', matches: [], omitted: false });
});

test('pattern and ranked find read past any number of nodes', (t) => {
  const { read } = treePage(t, `<p>${'<span>word </span>'.repeat(1801)}</p>${'<i></i>'.repeat(12_001)}<p>Needle</p>`);
  const found = read({ kind: 'pattern-find', pattern: 'Needle' });
  assert.deepEqual([found.matches.map(({ text }) => text), found.omitted], [['Needle'], false]);
  const ranked = read({ kind: 'rank-find', query: 'Needle', snapshotId: 'whole' });
  assert.deepEqual([ranked.matches.map(({ text }) => text), ranked.omitted], [['Needle'], false]);
});

test('find takes a new reference prefix after 999 matches', (t) => {
  const { read } = treePage(t, '<button>Go</button>'.repeat(1001));
  const { matches } = read({ kind: 'rank-find', query: 'Go', snapshotId: 'bulk', limit: 1001 });
  assert.equal(matches.length, 1001);
  assert.equal(matches[998].ref, 'bulk:999');
  assert.match(matches[999].ref, /^[0-9a-f-]{36}:1$/);
  assert.match(matches[1000].ref, /^[0-9a-f-]{36}:2$/);
});

const wait = (read, query, options) => read({ kind: 'wait-probe', query, ...options });

test('text split by inline elements reads as one line in literal and pattern searches', (t) => {
  const { get, read } = treePage(
    t,
    `<p>Hello <b>Ann</b></p><p>Order <b>#</b><i>1</i> <u>confirmed</u></p>
    <p>First</p><p>second</p><div>before<hr>after</div>
    <div>one<span id="unseen" style="display:none">secret<div id="nested">words</div></span>two</div>
    <p>left<span style="display:flex">right</span></p>
    <p><br>Line<br>break</p><p>Save <button>Draft</button> now</p>
    <p>Code <span contenteditable="true">private</span> end</p>`,
  );
  // Browsers give an unrendered element no boxes.
  for (const id of ['unseen', 'nested']) get(id).getClientRects = () => [];
  for (const query of ['Hello Ann', 'Order #1 confirmed', 'onetwo', 'Line break'])
    assert.deepEqual(wait(read, query), { matched: true, omitted: false }, query);
  for (const query of ['First second', 'Firstsecond', 'beforeafter', 'leftright', 'secret', 'Save Draft', 'private'])
    assert.deepEqual(wait(read, query), { matched: false, omitted: false }, query);
  const found = read({ kind: 'pattern-find', pattern: 'Order #\\d' });
  assert.deepEqual(
    found.matches.map(({ text }) => text),
    ['Order #1 confirmed'],
  );
  assert.deepEqual(
    read({ kind: 'read-find', query: 'Order #1' }).matches.map(({ text }) => text),
    ['Order #1 confirmed'],
  );
});

test('a split private number stays masked and a long line is searched to its end', (t) => {
  const { read } = treePage(t, `<p>Card 4111 1111 <b>1111 1111</b> saved</p><p>${'x'.repeat(1900)}<b>tail</b></p>`);
  assert.equal(wait(read, '1111 1111 1111').matched, false);
  // The mask pattern also takes the space after the last digit.
  assert.equal(wait(read, 'Card [masked]saved').matched, true);
  assert.deepEqual(wait(read, 'xtail'), { matched: true, omitted: false }, 'a long line is searched whole');
});

test('a line split into very many elements is searched whole', (t) => {
  const { read } = treePage(t, `<p>${'<i>ab</i>'.repeat(1801)}</p>`);
  assert.deepEqual(wait(read, 'abab'), { matched: true, omitted: false });
  assert.deepEqual(wait(read, 'missing'), { matched: false, omitted: false });
});

test('a page-wide search skips the text of frames that are not displayed', (t) => {
  const { get, read } = treePage(t, '<p>Frame text</p><iframe id="shown"></iframe><iframe id="gone" hidden></iframe>');
  const embedded = (view) => {
    globalThis.window = view;
    return wait(read, 'Frame text', { embedded: true }).matched;
  };
  const size = { innerWidth: 300, innerHeight: 150 };
  const top = { ...size, frameElement: null };
  const inside = (id, parent = top) => ({ ...size, frameElement: get(id), parent });
  assert.equal(embedded(top), true, 'a frame from another origin cannot read its owner');
  assert.equal(embedded(inside('shown')), true);
  assert.equal(embedded(inside('gone')), false);
  assert.equal(embedded(inside('shown', inside('gone'))), false);
  assert.equal(embedded({ ...top, innerWidth: 0 }), false);
  assert.equal(embedded({ ...top, innerHeight: 0 }), false);
});

test('engine DOM anchors bind refs and independently verify names and values', (t) => {
  const { document, get, read } = treePage(
    t,
    `<title>Fixture</title><button id="action">Act</button>
      <a id="link" href="/next">Go</a>
      <label>Contact <input id="contact" value="Public"></label>
      <label>Password <input id="password" type="password" value="fake-test-value"></label>
      <input id="card" aria-label="Card number" value="4111111111111111">
      <div id="editor" contenteditable aria-label="Notes">Private editor child</div>
      <div id="secret" contenteditable aria-label="API key"><span>fake-test-key</span></div>
      <button id="other" aria-labelledby="secret">Other</button>
      <input id="masked" aria-label="Public details" value="4111111111111111">
      <p id="split">4111<span style="display:inline">1111</span>1111<span style="display:inline">1111</span></p>
      <svg><a id="svg-link" xlink:href="/svg">Vector link</a></svg>
      <p id="detached">Detached</p>`,
  );
  Object.defineProperty(get('svg-link'), 'href', { value: { baseVal: '/svg' } });
  const key = '__ainsepAx_test';
  const run = (kind, options) => operateOnDocument({ origin, kind, key, ...options });
  const ref = read().tree.find(({ name }) => name === 'Act').ref;
  assert.deepEqual(run('engine-tree-open'), {});
  assert.match(run('engine-tree-open', { ref: `${readId}:999` }).error, /no longer available/);
  assert.deepEqual(run('engine-tree-open', { ref: `${readId}:999`, incremental: true }), { expired: true });
  const { index } = run('engine-tree-open', { ref });
  assert.equal(document[key][index], get('action'));
  const at = (node) => document[key].indexOf(node);
  const node = (id) => at(get(id));
  const detachedIndex = node('detached');
  get('detached').remove();
  const { facts } = run('engine-tree-facts', {
    entries: [
      { index: 0, name: 'Fixture' },
      { index, name: 'Act' },
      { index: at(get('action').firstChild), name: 'Act' },
      { index: node('link'), name: 'Go' },
      { index: node('contact'), name: 'Contact', value: 'Public' },
      { index: node('password'), name: 'Password', value: 'fake-test-value' },
      { index: node('card'), name: 'Card number', value: '4111111111111111' },
      { index: node('editor'), name: 'Notes', value: 'Private editor child' },
      { index: at(get('editor').firstChild), name: 'Private editor child' },
      { index: at(get('secret').querySelector('span').firstChild), name: 'fake-test-key' },
      { index: node('other'), name: 'fake-test-key' },
      { index: node('masked'), name: 'Public details', value: '4111111111111111' },
      { index: detachedIndex, name: 'Detached' },
      { index: at(get('split').firstChild), name: '4111' },
      {},
      { index: node('svg-link'), name: 'Vector link' },
    ],
  });
  assert.deepEqual(
    facts.map(({ name }) => name),
    [
      'Fixture',
      'Act',
      'Act',
      'Go',
      'Contact',
      'Password',
      'Card number',
      'Notes',
      undefined,
      undefined,
      undefined,
      'Public details',
      undefined,
      '[masked]',
      undefined,
      'Vector link',
    ],
  );
  assert.deepEqual(facts.map(({ value }) => value).filter(Boolean), ['Public', '[masked]']);
  assert.deepEqual(facts.map(({ manual }) => manual).filter(Boolean), [true, true, true]);
  assert.deepEqual(
    [facts[5], facts[6]].map(({ actionable, value }) => [actionable, value]),
    [
      [true, undefined],
      [true, undefined],
    ],
    'sensitive fields can take a reference, without their values',
  );
  assert.equal(facts[3].href, `${origin}/next`);
  assert.deepEqual(facts[12], {});
  assert.deepEqual(facts[14], {});
  assert.equal(facts[15].actionable, true);
  assert.equal(facts[15].href, '/svg');
  const engineEntries = [
    { depth: 0, index, node: { role: 'button', name: 'Act' }, actionable: facts[1].actionable },
    { depth: 0, index: at(get('action').firstChild), node: { role: 'StaticText', name: 'Act' } },
    { depth: 0, node: { role: 'image' } },
  ];
  const output = read({ engineEntries, key, boxes: true });
  assert.deepEqual(output.refs, [ref]);
  assert.equal(output.tree[0].ref, ref);
  assert.deepEqual(output.tree.slice(1), [{ role: 'StaticText', name: 'Act' }, { role: 'image' }]);
  assert.deepEqual(run('engine-tree-close'), {});
  assert.equal(document[key], undefined);
});

test('the engine tree reads nothing from an element inside a sensitive field', (t) => {
  const { document } = treePage(t, '<div contenteditable aria-label="API key"><span>fake-test-key</span></div>');
  const key = '__ainsepAx_test';
  const run = (kind, options) => operateOnDocument({ origin, kind, key, ...options });
  run('engine-tree-open');
  const index = document[key].indexOf(document.querySelector('span'));
  const { facts } = run('engine-tree-facts', { entries: [{ index, name: 'fake-test-key' }] });
  assert.deepEqual(facts, [{ manual: true }]);
});

test('the space inside a split value does not mask the engine tree’s empty names', (t) => {
  const groups = ['4111', '1111', '1111', '1111'].map((group) => `<span style="display:inline">${group}</span>`);
  const { document } = treePage(t, `<div></div><p>${groups.join(' ')}</p>`);
  const key = '__ainsepAx_test';
  const run = (kind, options) => operateOnDocument({ origin, kind, key, ...options });
  run('engine-tree-open');
  const at = (selector) => document[key].indexOf(document.querySelector(selector));
  const entries = [
    { index: at('div'), name: '' },
    { index: at('span'), name: '4111' },
  ];
  const { facts } = run('engine-tree-facts', { entries });
  assert.deepEqual(
    facts.map(({ name }) => name),
    [undefined, '[masked]'],
  );
});
