// Firefox gives extensions no trusted input, so it executes this fixed function in the isolated world of a frame to
// dispatch DOM events and perform the default actions a page would otherwise get from the browser. The events are
// untrusted (isTrusted is false), so pages that check it can ignore them. A point over a nested frame, or focus
// inside one, returns that frame's ID and local coordinates so the caller can repeat the operation there.
export function syntheticInput(operation) {
  const api = globalThis.browser ?? globalThis.chrome;
  // Pointer drags move through intermediate points like a real hand, so drop zones see enter and over events.
  const motionSteps = 8;
  const arrowScroll = 40; // CSS pixels per arrow key, close to the browsers' own line scroll.
  const pageScroll = 0.875; // Share of the viewport a page key scrolls, keeping some context on screen.
  const textInputTypes = ['text', 'search', 'url', 'tel', 'email', 'password', 'number'];
  const shortcuts = { KeyA: 'selectAll', KeyC: 'copy', KeyX: 'cut', KeyV: 'paste', KeyZ: 'undo', KeyY: 'redo' };
  const emulated = new Set();

  function inputRoot(host) {
    const el = globalThis.__ainsepDocumentNodes?.get(operation.ref ?? operation.targetRef)?.el;
    for (let root = el?.getRootNode(); root?.host; root = root.host.getRootNode()) {
      if (root.host === host) return root;
    }
    return host?.shadowRoot;
  }

  function deepElementAt({ x, y }) {
    let element = document.elementFromPoint(x, y);
    for (let root = inputRoot(element); root; root = inputRoot(element)) {
      const inner = root.elementFromPoint(x, y);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  }

  function deepActiveElement() {
    let element = document.activeElement ?? document.documentElement;
    for (let inner = inputRoot(element)?.activeElement; inner; inner = inputRoot(element)?.activeElement)
      element = inner;
    return element;
  }

  function isFrame(element) {
    return element.localName === 'iframe' || element.localName === 'frame';
  }

  function frameHop(element, points) {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const left = box.left + element.clientLeft + parseFloat(style.paddingLeft);
    const top = box.top + element.clientTop + parseFloat(style.paddingTop);
    const local = {};
    for (const [name, point] of Object.entries(points)) {
      if (point) local[name] = { x: point.x - left, y: point.y - top };
    }
    return { frame: { frameId: api.runtime.getFrameId(element), ...local } };
  }

  function describe(element) {
    // Guarded input probes install the composed label reader. An unchecked frame can only name the tag.
    return globalThis.__ainsepDescribeSyntheticTarget?.(element) ?? { tag: element.localName, label: '' };
  }

  function mouseInit(point, extra = {}) {
    const init = { bubbles: true, cancelable: true, composed: true, view: window, detail: 0 };
    const event = { ...init, clientX: point.x, clientY: point.y, button: 0, buttons: 0, ...extra };
    applyHeldModifiers(event, operation.modifiers);
    return event;
  }

  function fire(target, type, init) {
    return target.dispatchEvent(new MouseEvent(type, init));
  }

  function fireKey(target, type, init) {
    return target.dispatchEvent(new KeyboardEvent(type, init));
  }

  function firePointer(target, type, init) {
    return target.dispatchEvent(
      new PointerEvent(type, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }),
    );
  }

  function boundaryPath(element, other) {
    const path = [];
    for (let node = element; node && node !== document.body && !node.contains(other); node = node.parentElement) {
      path.push(node);
    }
    return path;
  }

  function leave(previous, target, init) {
    if (!previous?.isConnected) return;
    const path = boundaryPath(previous, target);
    firePointer(previous, 'pointerout', init);
    for (const node of path) firePointer(node, 'pointerleave', { ...init, bubbles: false });
    fire(previous, 'mouseout', init);
    for (const node of path) fire(node, 'mouseleave', { ...init, bubbles: false });
  }

  function moveTo(target, point, buttons = 0) {
    const init = mouseInit(point, { buttons });
    const previous = globalThis.__ainsepSyntheticHover;
    if (previous !== target) {
      leave(previous, target, init);
      const path = boundaryPath(target, previous).reverse();
      firePointer(target, 'pointerover', init);
      for (const node of path) firePointer(node, 'pointerenter', { ...init, bubbles: false });
      fire(target, 'mouseover', init);
      for (const node of path) fire(node, 'mouseenter', { ...init, bubbles: false });
      globalThis.__ainsepSyntheticHover = target;
    }
    firePointer(target, 'pointermove', init);
    fire(target, 'mousemove', init);
  }

  function focusFrom(target) {
    const selector = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]';
    const focusable = target.closest(selector);
    if (focusable) focusable.focus();
    else if (document.activeElement !== document.body) /** @type {HTMLElement} */ (document.activeElement)?.blur();
  }

  // DOM button indices and buttons masks differ for middle and right.
  const buttonIndex = { left: 0, middle: 1, right: 2 };
  const buttonMask = [1, 4, 2];
  const buttonActivation = ['click', 'auxclick', 'contextmenu'];

  function pressDown(target, point, { button, detail }) {
    const init = mouseInit(point, { button, detail, buttons: buttonMask[button] });
    if (firePointer(target, 'pointerdown', init) && fire(target, 'mousedown', init)) focusFrom(target);
  }

  function activateButton(target, init) {
    if (init.button === buttonIndex.left && target.closest(':disabled')) return false;
    return fire(target, buttonActivation[init.button], init);
  }

  function applyHeldModifiers(init, modifiers = []) {
    init.shiftKey = modifiers.includes('shift');
    init.ctrlKey = modifiers.includes('ctrl');
    init.altKey = modifiers.includes('alt');
    init.metaKey = modifiers.includes('meta');
  }

  function sendButtonUp(target, init) {
    firePointer(target, 'pointerup', init);
    fire(target, 'mouseup', init);
  }

  function pressButton(target, point, { button, detail }) {
    pressDown(target, point, { button, detail });
    const init = mouseInit(point, { button, detail });
    sendButtonUp(target, init);
    return activateButton(target, init);
  }

  function click(target, point, gesture) {
    moveTo(target, point);
    if (gesture === 'press') return hold(target, point);
    const button = buttonIndex[gesture] ?? buttonIndex.left;
    let allowed = pressButton(target, point, { button, detail: 1 });
    if (gesture === 'double') {
      allowed = pressButton(target, point, { button, detail: 2 }) && allowed;
      allowed = fire(target, 'dblclick', mouseInit(point, { detail: 2 })) && allowed;
    }
    return { canceled: !allowed };
  }

  function hold(target, point) {
    const button = buttonIndex[operation.button ?? 'left'];
    const { pressId, modifiers } = operation;
    const held = { target, point, button, modifiers };
    if (pressId) globalThis.__ainsepHeldPointer = { ...held, pressId };
    else globalThis.__ainsepSyntheticPress = held;
    pressDown(target, point, { button, detail: 1 });
    return {};
  }

  function moveHeld(target, point) {
    const held = globalThis.__ainsepHeldPointer;
    if (held?.pressId !== operation.pressId) return missingButton;
    moveTo(target, point, buttonMask[held.button]);
    held.point = point;
    held.modifiers = operation.modifiers;
    return { target: describe(target) };
  }

  function sharedTarget(pressed, over) {
    let shared = pressed;
    while (shared && !shared.contains(over)) shared = shared.parentElement;
    return shared;
  }

  const missingButton = { error: 'No button is held down in this page.' };

  function routedRelease(point) {
    const target = point && deepElementAt(point);
    return target && isFrame(target) ? frameHop(target, { point }) : missingButton;
  }

  // A hold can outlast its pressed target. Activate only a control shared by press and release.
  function release() {
    const { pressId } = operation;
    const held = pressId ? globalThis.__ainsepHeldPointer : globalThis.__ainsepSyntheticPress;
    if (!held || held.pressId !== pressId) return routedRelease(operation.point);
    const point = operation.point ?? held.point;
    const over = deepElementAt(point) ?? held.target;
    const init = mouseInit(point, { detail: 1, button: held.button });
    if (operation.modifiers === undefined) applyHeldModifiers(init, held.modifiers);
    if (pressId) delete globalThis.__ainsepHeldPointer;
    else delete globalThis.__ainsepSyntheticPress;
    sendButtonUp(over, init);
    const shared = sharedTarget(held.target, over);
    return { canceled: operation.cleanup === true || !shared || !activateButton(shared, init) };
  }

  function path(from, to) {
    return Array.from({ length: motionSteps }, (_, index) => ({
      x: from.x + ((to.x - from.x) * (index + 1)) / motionSteps,
      y: from.y + ((to.y - from.y) * (index + 1)) / motionSteps,
    }));
  }

  function draggableAncestor(element) {
    for (let node = element; node; node = node.parentElement) {
      if (node.draggable) return node;
    }
  }

  function dragInit(point, dataTransfer) {
    return { ...mouseInit(point, { buttons: 1 }), dataTransfer };
  }

  function fireDrag(target, type, init) {
    return target.dispatchEvent(new DragEvent(type, init));
  }

  function dragOver(source, points, dataTransfer) {
    let target;
    let accepted = false;
    for (const point of points) {
      const init = dragInit(point, dataTransfer);
      fireDrag(source, 'drag', init);
      const over = deepElementAt(point) ?? source;
      if (over !== target) {
        if (target) fireDrag(target, 'dragleave', init);
        fireDrag(over, 'dragenter', init);
        target = over;
      }
      accepted = !fireDrag(over, 'dragover', init);
    }
    return { target, accepted };
  }

  function nativeDrag(source, from, to) {
    const dataTransfer = new DataTransfer();
    if (!fireDrag(source, 'dragstart', dragInit(from, dataTransfer))) return { dragged: false, canceled: true };
    const { target, accepted } = dragOver(source, path(from, to), dataTransfer);
    const dropped = accepted && !fireDrag(target, 'drop', dragInit(to, dataTransfer));
    fireDrag(source, 'dragend', dragInit(to, dataTransfer));
    return { dragged: true, dropped, target: describe(target) };
  }

  function pointerDrag(source, from, to) {
    let target = source;
    for (const point of path(from, to)) {
      target = deepElementAt(point) ?? target;
      firePointer(target, 'pointermove', mouseInit(point, { buttons: 1 }));
      fire(target, 'mousemove', mouseInit(point, { buttons: 1 }));
    }
    firePointer(target, 'pointerup', mouseInit(to));
    fire(target, 'mouseup', mouseInit(to));
    globalThis.__ainsepSyntheticHover = target;
    return { dragged: true, target: describe(target) };
  }

  function drag(source, from, to) {
    moveTo(source, from);
    const init = mouseInit(from, { buttons: 1 });
    const pressed = firePointer(source, 'pointerdown', init) && fire(source, 'mousedown', init);
    if (pressed) focusFrom(source);
    const draggable = pressed && draggableAncestor(source);
    return draggable ? nativeDrag(draggable, from, to) : pointerDrag(source, from, to);
  }

  function scrollable(overflow) {
    return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
  }

  function canScroll(node, { x, y }) {
    const style = getComputedStyle(node);
    const vertical = y !== 0 && scrollable(style.overflowY) && node.scrollHeight > node.clientHeight;
    return vertical || (x !== 0 && scrollable(style.overflowX) && node.scrollWidth > node.clientWidth);
  }

  function scrollerFor(element, delta) {
    for (let node = element; node?.nodeType === 1; node = node.parentElement ?? node.getRootNode().host) {
      if (canScroll(node, delta)) return node;
    }
    return rootScroller();
  }

  function rootScroller() {
    return document.scrollingElement ?? document.documentElement;
  }

  function scrollBy(element, delta) {
    const scroller = scrollerFor(element, delta);
    const before = [scroller.scrollLeft, scroller.scrollTop];
    scroller.scrollBy({ left: delta.x, top: delta.y, behavior: 'instant' });
    emulated.add('scroll');
    return before[0] !== scroller.scrollLeft || before[1] !== scroller.scrollTop;
  }

  function wheel(target, point, delta) {
    moveTo(target, point);
    const init = { ...mouseInit(point), deltaX: delta.x, deltaY: delta.y, deltaZ: 0, deltaMode: 0 };
    if (!target.dispatchEvent(new WheelEvent('wheel', init))) return { canceled: true, scrolled: false };
    return { canceled: false, scrolled: scrollBy(target, delta) };
  }

  function pointer(point) {
    const target = deepElementAt(point);
    if (!target) return { error: 'There is no element at that point in the page.' };
    if (isFrame(target)) return frameHop(target, { point, end: operation.end });
    if (operation.action === 'wheel') return { target: describe(target), ...wheel(target, point, operation.delta) };
    if (operation.action === 'drag') return { source: describe(target), ...drag(target, point, operation.end) };
    if (operation.action === 'move') return moveHeld(target, point);
    if (operation.action !== 'hover') return { target: describe(target), ...click(target, point, operation.action) };
    moveTo(target, point);
    return { target: describe(target) };
  }

  function textControl(element) {
    if (element.localName === 'textarea') return true;
    return element.localName === 'input' && textInputTypes.includes(element.type);
  }

  // Email and number fields report no selection and reject range edits.
  function selectable(element) {
    return textControl(element) && element.selectionStart !== null;
  }

  function editable(element) {
    if (element.isContentEditable) return true;
    return textControl(element) && !element.readOnly && !element.disabled;
  }

  function replaceRange(element, text, [start, end]) {
    element.setRangeText(text, Math.max(0, start), end, 'end');
    const inputType = text ? 'insertText' : 'deleteContentBackward';
    element.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType, data: text || null }));
  }

  function command(name, value) {
    try {
      return document.execCommand(name, false, value);
    } catch {
      return false;
    }
  }

  function insert(element, text) {
    emulated.add('insertText');
    if (command('insertText', text)) return true;
    if (!selectable(element)) return false;
    replaceRange(element, text, [element.selectionStart, element.selectionEnd]);
    return true;
  }

  function erase(element, key) {
    emulated.add(key === 'Backspace' ? 'delete' : 'forwardDelete');
    if (command(key === 'Backspace' ? 'delete' : 'forwardDelete') || !selectable(element)) return;
    const { selectionStart: start, selectionEnd: end } = element;
    if (start !== end) replaceRange(element, '', [start, end]);
    else if (key === 'Backspace') replaceRange(element, '', [start - 1, end]);
    else replaceRange(element, '', [start, end + 1]);
  }

  function tabbable(element) {
    if (element.disabled || element.tabIndex < 0 || element.type === 'hidden') return false;
    return element.getClientRects().length > 0;
  }

  function moveFocus(current, backward) {
    const selector = 'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable]';
    const candidates = [...document.querySelectorAll(selector)].filter(tabbable);
    // Positive tabindex values come first in ascending order, then everything else in document order.
    const order = (element) => (element.tabIndex > 0 ? element.tabIndex : Number.MAX_SAFE_INTEGER);
    const sorted = candidates
      .map((element, index) => ({ element, index }))
      .sort((a, b) => order(a.element) - order(b.element) || a.index - b.index)
      .map(({ element }) => element);
    if (!sorted.length) return;
    const index = sorted.indexOf(current);
    const step = backward ? -1 : 1;
    const next = /** @type {HTMLElement & {select?: () => void}} */ (
      sorted[(index + step + (index < 0 && backward ? 1 : 0) + sorted.length) % sorted.length]
    );
    next.focus();
    if (selectable(next)) next.select();
    emulated.add('focus');
  }

  function activate(element) {
    const selector = 'button, summary, a[href], [role=button], [role=checkbox], [role=switch], [role=tab]';
    const checkable = element.localName === 'input' && !textControl(element);
    if (!checkable && !element.matches(selector)) return false;
    element.click();
    emulated.add('click');
    return true;
  }

  function enter(element) {
    if (element.localName === 'textarea') return editable(element) && insert(element, '\n');
    if (element.isContentEditable) {
      emulated.add('insertParagraph');
      return void command('insertParagraph');
    }
    if (textControl(element) && element.form) {
      emulated.add('submit');
      return element.form.requestSubmit();
    }
    activate(element);
  }

  function shortcut(element, { code, shift }) {
    const name = code === 'KeyZ' && shift ? 'redo' : shortcuts[code];
    if (!name) return;
    emulated.add(name);
    if (name === 'selectAll' && selectable(element)) return element.select();
    command(name);
  }

  function moveCaret(element, { key, shift }) {
    const { selectionStart: start, selectionEnd: end, value } = element;
    const anchor = element.selectionDirection === 'backward' ? end : start;
    const focus = element.selectionDirection === 'backward' ? start : end;
    const moves = { ArrowLeft: focus - 1, ArrowRight: focus + 1, Home: 0, End: value.length };
    const target = Math.min(value.length, Math.max(0, moves[key]));
    if (shift)
      element.setSelectionRange(
        Math.min(anchor, target),
        Math.max(anchor, target),
        target < anchor ? 'backward' : 'forward',
      );
    else element.setSelectionRange(target, target);
    emulated.add('caret');
  }

  function modifySelection({ key, shift }) {
    const moves = {
      ArrowLeft: ['backward', 'character'],
      ArrowRight: ['forward', 'character'],
      ArrowUp: ['backward', 'line'],
      ArrowDown: ['forward', 'line'],
      Home: ['backward', 'lineboundary'],
      End: ['forward', 'lineboundary'],
    };
    if (!moves[key]) return;
    getSelection().modify(shift ? 'extend' : 'move', ...moves[key]);
    emulated.add('caret');
  }

  function scrollKey(element, key) {
    const page = innerHeight * pageScroll;
    const scroller = rootScroller();
    const deltas = {
      ArrowUp: { x: 0, y: -arrowScroll },
      ArrowDown: { x: 0, y: arrowScroll },
      ArrowLeft: { x: -arrowScroll, y: 0 },
      ArrowRight: { x: arrowScroll, y: 0 },
      PageUp: { x: 0, y: -page },
      PageDown: { x: 0, y: page },
      ' ': { x: 0, y: page },
      Home: { x: 0, y: -scroller.scrollHeight },
      End: { x: 0, y: scroller.scrollHeight },
    };
    if (deltas[key]) scrollBy(element, deltas[key]);
  }

  function navigate(element, press) {
    if (selectable(element) && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(press.key)) {
      return moveCaret(element, press);
    }
    if (element.isContentEditable) return modifySelection(press);
    if (press.key === ' ' && activate(element)) return;
    if (!textControl(element)) scrollKey(element, press.key);
  }

  function defaultAction(element, press) {
    if (press.command) return shortcut(element, press);
    if (press.key === 'Tab') return moveFocus(element, press.shift);
    if (press.key === 'Enter') return enter(element);
    if (press.key === 'Backspace' || press.key === 'Delete') return editable(element) && erase(element, press.key);
    if (press.text !== undefined && editable(element)) return insert(element, press.text);
    navigate(element, press);
  }

  function keyInit(key, press, extra = {}) {
    const { ctrl, alt, shift, meta } = press;
    const init = { bubbles: true, cancelable: true, composed: true, view: window };
    return {
      ...init,
      key: key.key,
      code: key.code,
      keyCode: key.keyCode,
      which: key.keyCode,
      ctrlKey: ctrl,
      altKey: alt,
      shiftKey: shift,
      metaKey: meta,
      ...extra,
    };
  }

  function pressKey(press) {
    const target = deepActiveElement();
    for (const modifier of press.modifiers) fireKey(target, 'keydown', keyInit(modifier, press));
    let allowed = fireKey(target, 'keydown', keyInit(press, press));
    if (allowed && press.text !== undefined) {
      const charCode = press.text.charCodeAt(0);
      allowed = fireKey(target, 'keypress', keyInit(press, press, { charCode, keyCode: 0, which: charCode }));
    }
    if (allowed) defaultAction(target, press);
    const after = deepActiveElement();
    fireKey(after, 'keyup', keyInit(press, press));
    for (const modifier of [...press.modifiers].reverse()) fireKey(after, 'keyup', keyInit(modifier, press));
    return allowed;
  }

  function enterValueMatches(element) {
    if (!operation.enterToken) return true;
    const proof = globalThis.__ainsepTypedValue;
    return proof?.token === operation.enterToken && proof.matches(element);
  }

  function keys() {
    const focused = deepActiveElement();
    if (operation.ref && globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el !== focused) {
      return { error: 'The original field lost focus before Enter.' };
    }
    if (!enterValueMatches(focused))
      return { error: 'The typed value changed before Enter. Inspect the field before continuing.' };
    if (isFrame(focused)) return frameHop(focused, {});
    let canceled = 0;
    for (const press of operation.presses) canceled += pressKey(press) ? 0 : 1;
    return { target: describe(focused), presses: operation.presses.length, canceled };
  }

  function text() {
    const focused = deepActiveElement();
    if (isFrame(focused)) return frameHop(focused, {});
    if (!editable(focused)) return { target: describe(focused), inserted: false };
    return { target: describe(focused), inserted: insert(focused, operation.text) };
  }

  const pointerInput = () => (operation.action === 'release' ? release() : pointer(operation.point));
  const run = { pointer: pointerInput, keys, text }[operation.kind];
  if (!run) return { error: 'Unsupported synthetic input.' };
  const result = run();
  return result.frame || result.error ? result : { ...result, emulated: [...emulated] };
}
