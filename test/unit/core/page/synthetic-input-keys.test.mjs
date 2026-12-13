import assert from 'node:assert/strict';
import test from 'node:test';
import { control, page, press } from '../../../fixtures/synthetic-page.mjs';

test('text input inserts with the editing command or by replacing the selection', (t) => {
  const { get, run, take, state, commands, editable } = page(
    t,
    '<input id="name" value="Ada"><input id="mail" type="email"><input id="locked" readonly>' +
      '<textarea id="notes"></textarea><div id="rich" tabindex="0"></div>',
  );
  const name = get('name');
  name.focus();
  name.setSelectionRange(1, 2);
  assert.deepEqual(run({ kind: 'text', text: 'X' }), {
    target: { tag: 'input', label: '' },
    inserted: true,
    emulated: ['insertText'],
  });
  assert.equal(name.value, 'AXa');
  assert.deepEqual(
    take().filter((event) => event.startsWith('input:')),
    ['input:name'],
  );
  state.exec = () => true;
  get('notes').focus();
  assert.deepEqual(run({ kind: 'text', text: 'typed' }), {
    target: { tag: 'textarea', label: '' },
    inserted: true,
    emulated: ['insertText'],
  });
  assert.equal(get('notes').value, '', 'the editing command performs the insertion itself');
  state.exec = () => {
    throw new Error('Unsupported command');
  };
  get('mail').focus();
  assert.equal(run({ kind: 'text', text: 'a' }).inserted, false);
  assert.equal(get('mail').value, '', 'a field without a selection takes no range edit');
  get('locked').focus();
  assert.equal(run({ kind: 'text', text: 'a' }).inserted, false);
  editable(get('rich')).focus();
  assert.equal(run({ kind: 'text', text: 'b' }).inserted, false);
  assert.deepEqual(commands, [
    ['insertText', 'X'],
    ['insertText', 'typed'],
    ['insertText', 'a'],
    ['insertText', 'b'],
  ]);
});

test('text and key input follow focus into frames and shadow roots and default to the document', (t) => {
  const { get, run, frameIds, document } = page(t, '<iframe id="inner"></iframe><div id="host"></div>');
  frameIds.set(get('inner'), 4);
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => get('inner') });
  assert.deepEqual(run({ kind: 'text', text: 'a' }), { frame: { frameId: 4 } });
  assert.deepEqual(run({ kind: 'keys', presses: [press('a', { text: 'a' })] }), { frame: { frameId: 4 } });
  const root = get('host').attachShadow({ mode: 'open' });
  root.innerHTML = '<input id="nested">';
  Object.defineProperty(root, 'activeElement', { value: root.getElementById('nested') });
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => get('host') });
  assert.equal(run({ kind: 'text', text: 'z' }).target.tag, 'input');
  assert.equal(root.getElementById('nested').value, 'z');
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => null });
  assert.deepEqual(run({ kind: 'text', text: 'a' }), {
    target: { tag: 'html', label: '' },
    inserted: false,
    emulated: [],
  });
});

test('key presses dispatch modifiers, keydown, keypress and keyup and honour cancellation', (t) => {
  const { get, run, take } = page(t, '<input id="field">');
  const field = get('field');
  field.focus();
  const result = run({ kind: 'keys', presses: [press('a', { code: 'KeyA', keyCode: 65, text: 'a' })] });
  assert.deepEqual(result, { target: { tag: 'input', label: '' }, presses: 1, canceled: 0, emulated: ['insertText'] });
  assert.equal(field.value, 'a');
  assert.deepEqual(take(), ['keydown:field', 'keypress:field', 'input:field', 'keyup:field']);

  const block = (type) => {
    const listener = (event) => event.preventDefault();
    field.addEventListener(type, listener);
    return () => field.removeEventListener(type, listener);
  };
  let release = block('keydown');
  assert.equal(run({ kind: 'keys', presses: [press('b', { text: 'b' })] }).canceled, 1);
  release();
  release = block('keypress');
  assert.equal(run({ kind: 'keys', presses: [press('c', { text: 'c' })] }).canceled, 1);
  release();
  assert.equal(field.value, 'a');
  take();
  run({ kind: 'keys', presses: [press('b', { code: 'KeyB', ctrl: true, modifiers: [control] })] });
  assert.deepEqual(take(), ['keydown:field', 'keydown:field', 'keyup:field', 'keyup:field']);
});

test('command shortcuts select all, run editing commands and redo with shift', (t) => {
  const { get, run, commands, editable } = page(t, '<input id="field" value="abc"><div id="rich" tabindex="0"></div>');
  const ctrl = (code, shift = false) =>
    press(code.slice(-1).toLowerCase(), { code, ctrl: true, shift, modifiers: [control] });
  get('field').focus();
  assert.deepEqual(run({ kind: 'keys', presses: [ctrl('KeyA')] }).emulated, ['selectAll']);
  assert.deepEqual([get('field').selectionStart, get('field').selectionEnd], [0, 3]);
  editable(get('rich')).focus();
  const emulated = run({
    kind: 'keys',
    presses: [ctrl('KeyA'), ctrl('KeyC'), ctrl('KeyZ'), ctrl('KeyZ', true)],
  }).emulated;
  assert.deepEqual(emulated, ['selectAll', 'copy', 'undo', 'redo']);
  assert.deepEqual(commands, ['selectAll', 'copy', 'undo', 'redo']);
});

test('Tab moves focus in tabindex order, wraps, skips unavailable controls and selects text fields', (t) => {
  const { get, run, document } = page(
    t,
    '<button id="first" tabindex="2">First</button><input id="text" tabindex="1" value="abc">' +
      '<button id="third" tabindex="0">Third</button><button id="fourth" tabindex="0">Fourth</button><button id="off" disabled>Off</button>' +
      '<button id="skip" tabindex="-1">Skip</button><input id="secret" type="hidden"><button id="gone" hidden>Gone</button>',
  );
  const tab = (shift = false) => run({ kind: 'keys', presses: [press('Tab', { shift })] });
  assert.deepEqual(tab().emulated, ['focus']);
  assert.equal(document.activeElement, get('text'), 'positive tabindex comes first from outside the order');
  assert.deepEqual([get('text').selectionStart, get('text').selectionEnd], [0, 3]);
  tab();
  assert.equal(document.activeElement, get('first'));
  tab();
  tab();
  assert.equal(document.activeElement, get('fourth'));
  tab();
  assert.equal(document.activeElement, get('text'), 'focus wraps to the start');
  tab(true);
  assert.equal(document.activeElement, get('fourth'), 'shift+Tab wraps to the end');
  document.activeElement.blur();
  tab(true);
  assert.equal(document.activeElement, get('fourth'), 'shift+Tab from outside the order focuses the last control');
});

test('Tab leaves focus alone when nothing can take it', (t) => {
  const { run, document } = page(t, '<p id="none">Nothing to focus</p>');
  assert.deepEqual(run({ kind: 'keys', presses: [press('Tab')] }).emulated, []);
  assert.equal(document.activeElement, document.body);
});

test('Enter inserts a line, a paragraph, submits a form or activates a button', (t) => {
  const { get, run, take, state, commands, editable } = page(
    t,
    '<textarea id="notes"></textarea><div id="rich" tabindex="0"></div><form id="form"><input id="query"></form>' +
      '<input id="loose"><button id="go">Go</button>',
  );
  const enter = () => run({ kind: 'keys', presses: [press('Enter', { keyCode: 13, text: '\r' })] }).emulated;
  get('form').addEventListener('submit', (event) => event.preventDefault());
  get('notes').focus();
  assert.deepEqual(enter(), ['insertText']);
  assert.equal(get('notes').value, '\n');
  state.exec = () => true;
  editable(get('rich')).focus();
  assert.deepEqual(enter(), ['insertParagraph']);
  assert.equal(commands.at(-1), 'insertParagraph');
  get('query').focus();
  take();
  assert.deepEqual(enter(), ['submit']);
  assert.deepEqual(
    take().filter((event) => event.startsWith('submit:')),
    ['submit:form'],
  );
  get('loose').focus();
  assert.deepEqual(enter(), []);
  get('go').focus();
  assert.deepEqual(enter(), ['click']);
  assert.deepEqual(
    take().filter((event) => event.startsWith('click:')),
    ['click:go'],
  );
});

test('Backspace and Delete erase the selection or the neighbouring character', (t) => {
  const { get, run, state, commands } = page(
    t,
    '<input id="field" value="abcdef"><input id="mail" type="email" value="a@b"><button id="go">Go</button>',
  );
  const key = (name) => run({ kind: 'keys', presses: [press(name)] }).emulated;
  const field = get('field');
  field.focus();
  field.setSelectionRange(1, 3);
  assert.deepEqual(key('Backspace'), ['delete']);
  assert.equal(field.value, 'adef');
  field.setSelectionRange(2, 2);
  key('Backspace');
  assert.equal(field.value, 'aef');
  field.setSelectionRange(0, 0);
  key('Backspace');
  assert.equal(field.value, 'aef', 'Backspace at the start removes nothing');
  assert.deepEqual(key('Delete'), ['forwardDelete']);
  assert.equal(field.value, 'ef');
  state.exec = () => true;
  key('Delete');
  assert.equal(field.value, 'ef', 'the editing command performs the deletion itself');
  state.exec = () => false;
  get('mail').focus();
  key('Delete');
  assert.equal(get('mail').value, 'a@b');
  get('go').focus();
  assert.deepEqual(key('Backspace'), []);
  assert.deepEqual(commands, ['delete', 'delete', 'delete', 'forwardDelete', 'forwardDelete', 'forwardDelete']);
});

test('arrow, Home and End keys move or extend the caret in text fields and rich text', (t) => {
  const { get, run, take, editable } = page(t, '<input id="field" value="abcdef"><div id="rich" tabindex="0"></div>');
  const field = get('field');
  const key = (name, shift = false) => run({ kind: 'keys', presses: [press(name, { shift })] }).emulated;
  const selection = () => [field.selectionStart, field.selectionEnd, field.selectionDirection];
  field.focus();
  field.setSelectionRange(2, 2);
  assert.deepEqual(key('ArrowLeft'), ['caret']);
  assert.deepEqual(selection().slice(0, 2), [1, 1]);
  key('ArrowRight', true);
  assert.deepEqual(selection(), [1, 2, 'forward']);
  field.setSelectionRange(2, 4, 'backward');
  key('Home', true);
  assert.deepEqual(selection(), [0, 4, 'backward']);
  key('End');
  assert.deepEqual(selection().slice(0, 2), [6, 6]);
  key('ArrowLeft', true);
  key('ArrowLeft', true);
  assert.deepEqual(selection(), [4, 6, 'backward']);
  assert.deepEqual(key('ArrowUp'), [], 'vertical arrows leave a single-line field alone');
  editable(get('rich')).focus();
  take();
  assert.deepEqual(key('ArrowUp', true), ['caret']);
  key('End');
  assert.deepEqual(key('PageUp'), []);
  assert.deepEqual(
    take().filter((entry) => entry.startsWith('modify')),
    ['modify:extend,backward,line', 'modify:move,forward,lineboundary'],
  );
});

test('Space activates checkable controls and navigation keys scroll the page elsewhere', (t) => {
  const { get, run, take, document, scrollable } = page(
    t,
    '<input id="box" type="checkbox"><input id="count" type="number" value="1"><div id="panel" tabindex="0"></div>',
  );
  const key = (name, text) => run({ kind: 'keys', presses: [press(name, { text })] }).emulated;
  get('box').focus();
  assert.deepEqual(key(' ', ' '), ['click']);
  assert.equal(get('box').checked, true);
  get('count').focus();
  assert.deepEqual(key('ArrowUp'), [], 'a number field keeps its own arrow handling');
  scrollable(document.documentElement);
  document.scrollingElement = document.documentElement;
  get('panel').focus();
  take();
  for (const [name, x, y] of [
    ['ArrowUp', 0, -40],
    ['ArrowDown', 0, 40],
    ['ArrowLeft', -40, 0],
    ['ArrowRight', 40, 0],
    ['PageUp', 0, -700],
    ['PageDown', 0, 700],
    ['Home', 0, -500],
    ['End', 0, 500],
  ]) {
    const before = [document.documentElement.scrollLeft, document.documentElement.scrollTop];
    assert.deepEqual(key(name), ['scroll'], name);
    assert.deepEqual(
      [document.documentElement.scrollLeft - before[0], document.documentElement.scrollTop - before[1]],
      [x, y],
      name,
    );
  }
  assert.deepEqual(key(' ', undefined), ['scroll']);
  assert.deepEqual(key('F5'), []);
});

test('Enter leaves a readonly textarea unchanged', (t) => {
  const { get, run } = page(t, '<textarea id="notes" readonly>Locked</textarea>');
  get('notes').focus();
  run({ kind: 'keys', presses: [press('Enter')] });
  assert.equal(get('notes').value, 'Locked');
});
