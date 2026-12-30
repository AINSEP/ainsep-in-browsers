
  function pageObservation() {
    return `${location.href}\n${document.title}\n${excerpt()}`;
  }

  function unchangedAfterAction(el, before) {
    return el.isConnected && before === pageObservation() && operation.signature === JSON.stringify(description(el));
  }

  function activateElement(el) {
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
  }

  function clickElement(el) {
    // click() leaves focus alone, but a real click puts the caret in a text field, ready for keyboard input.
    if (writable(el)) el.focus({ preventScroll: true });
    activateElement(el);
  }

  function performAction(el, { chosen, point }) {
    const before = pageObservation();
    if (operation.action === 'press') return pressKey(el, before);
    if (operation.action === 'type') return typeText(el);
    if (operation.action === 'check') return checkControl(el);
    if (operation.action === 'select') return chosen ? selectOption(el, chosen) : openPicker(el);
    if (operation.action === 'upload') return operation.drop ? dropFiles(point) : uploadFiles(el);
    return performClick(el, before);
  }

  function performClick(el, before) {
    const consent = operation.consentSave && consentSaveState(operation.consentSave, el);
    if (consent?.dispatched === false) return consent;
    clickElement(el);
    return {
      dispatched: true,
      ...consent,
      observed: unchangedAfterAction(el, before)
        ? 'No immediate page change was observed.' : 'Page text, title, URL or control state changed.',
    };
  }

  function keyActivates(el, keyName) {
    const button = el.matches('button, summary, input[type=button], input[type=submit], input[type=reset], input[type=image]');
    return keyName === 'Enter' ? button || el.matches('a[href]')
      : keyName === 'Space' && (button || el.matches('input[type=checkbox], input[type=radio]'));
  }

  function pressKey(el, before) {
    const keyName = operation.key;
    const key = keyName === 'Space' ? ' ' : keyName;
    focusField(el, { preventScroll: true });
    if (!approvedKeyTarget(el, operation.signature, holdsInput)) {
      return { error: 'Focus moved or the element changed before keyboard input.' };
    }
    const keyboard = (type) => new KeyboardEvent(type, { key, code: keyName, bubbles: true, cancelable: true, composed: true });
    const href = location.href;
    const down = el.dispatchEvent(keyboard('keydown'));
    const up = el.isConnected && holdsInput(el) && el.dispatchEvent(keyboard('keyup'));
    const activate = keyActivates(el, keyName);
    const approved = () => approvedKeyTarget(el, operation.signature, holdsInput);
    if (down && up && activate && location.href === href && approved()) activateElement(el);
    return {
      dispatched: true,
      observed: unchangedAfterAction(el, before)
        ? 'Keyboard events were delivered. No immediate page change was observed.' : 'Page text, title, URL or control state changed.',
    };
  }

  function typeText(el) {
    focusField(el);
    const ready = () => holdsInput(el) && el.isConnected && sameFocusedTarget(description(el), operation.signature);
    if (!ready()) return { error: 'Focus moved or the field changed before input.' };
    if (el.isContentEditable) return typeInEditor(el, ready);
    const text = operation.append ? el.value + operation.text : operation.text;
    setNativeValue(el, text);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: operation.text }));
    const verified = el.value === text;
    if (verified) rememberTypedValue(el, text);
    return { dispatched: true, verified, observed: verified
      ? 'The field reflects the requested value.' : 'No matching field value was observed.' };
  }

  function setNativeValue(el, value) {
    const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, value);
  }

  async function typeInEditor(el, ready) {
    const { text, append, format } = operation;
    const content = format === 'html' ? pastedContent(text) : { text };
    if (!content) return { error: 'This markup reads differently each time it is parsed. Send simpler HTML or plain text.' };
    const { dispatched, verified, changed } = await writeEditor(el, { content, append }, ready);
    if (!dispatched) return { error: 'Focus moved or the field changed before input.' };
    if (verified) {
      rememberTypedValue(el, typedEditorValue(el));
      return { dispatched, verified, observed: 'The editor shows the requested text.' };
    }
    return { dispatched, verified, observed: changed
      ? 'The editor changed, but its text does not match the request. Read it before retrying.'
      : 'The editor text did not change. Read it before retrying, or click in it and use browser_keyboard.' };
  }

  // Editors read a new selection and redraw their content shortly after the event, not during it.
  const editorSettleMs = 150;

  function editorSettles() {
    return new Promise((resolve) => { setTimeout(resolve, editorSettleMs); });
  }

  // Editors split text into blocks and add invisible characters to hold the caret, so compare without either.
  function solidText(text) {
    return String(text).replace(/[\s\u200B]/gu, ''); // Whitespace and the zero-width space.
  }

  function editorText(el) {
    return solidText(el.textContent);
  }

  // Many editors keep their own document model and ignore or undo a direct DOM edit. Offer them the events that typing
  // and pasting produce. The browser's editing command writes the text when no handler takes the event.
  async function writeEditor(el, { content, append }, ready) {
    const added = solidText(content.text);
    const before = editorText(el);
    let dispatched = false;
    let after = before;
    for (const offer of editorOffers(content)) {
      selectEditor(el, append);
      await editorSettles();
      if (!ready()) break;
      dispatched = true;
      if (!offer(el)) insertByCommand(content);
      await editorSettles();
      after = editorText(el);
      // Repeating a replacement is harmless. Repeating an addition could insert the text twice.
      if (append || after !== before || after === added) break;
    }
    return { dispatched, changed: after !== before, verified: el.isConnected && editorHolds(added, { before, after, append }) };
  }

  function editorHolds(added, { before, after, append }) {
    // An editor can replace its placeholder on the first addition, so only the end of the text is certain.
    return append ? after !== before && after.endsWith(added) : after === added;
  }

  // Each offer returns whether a page handler took the content. The last one leaves it to the editing command.
  function editorOffers(content) {
    const paste = (el) => !el.dispatchEvent(pasteEvent(content));
    const type = (el) => !el.dispatchEvent(typingEvent(content.text));
    const command = () => false;
    // Typed text carries no formatting, and a typed line break can submit a message.
    const pasted = content.html !== undefined || /[\r\n]/u.test(content.text);
    if (pasted) return [paste, command];
    return content.text ? [type, paste, command] : [type, command];
  }

  function selectEditor(el, append) {
    const range = document.createRange();
    range.selectNodeContents(el);
    if (append) collapseToEnd(range, el);
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // The end of the editor itself is outside its last paragraph, where some browsers would start a line without one.
  function collapseToEnd(range, el) {
    let block = el;
    while (block.lastChild?.isContentEditable && block.lastChild.firstChild) block = block.lastChild;
    const last = block.lastChild;
    range.setStart(block, block.childNodes.length);
    // A closing line break only holds an empty line open, so the text goes before it.
    if (last?.nodeName === 'BR') range.setStartBefore(last);
    range.collapse(true);
  }

  function typingEvent(text) {
    const { startContainer, startOffset, endContainer, endOffset } = document.getSelection().getRangeAt(0);
    return new InputEvent('beforeinput', {
      bubbles: true, cancelable: true, composed: true, data: text || null,
      inputType: text ? 'insertText' : 'deleteContentBackward',
      targetRanges: [new StaticRange({ startContainer, startOffset, endContainer, endOffset })],
    });
  }

  function pasteEvent({ text, html }) {
    const fill = (transfer) => {
      transfer.setData('text/plain', text);
      if (html !== undefined) transfer.setData('text/html', html);
      return transfer;
    };
    const event = new ClipboardEvent('paste', {
      bubbles: true, cancelable: true, composed: true, clipboardData: fill(new DataTransfer()),
    });
    // Firefox ignores the transfer in these options and gives the event an empty one. Fill that one through the page's
    // own view of the event, because the page cannot read data that this isolated script added.
    const pageEvent = /** @type {any} */ (event).wrappedJSObject;
    if (pageEvent) fill(pageEvent.clipboardData);
    return event;
  }

  /** @param {{ text: string, html?: string }} content */
  function insertByCommand({ text, html }) {
    if (html !== undefined) document.execCommand('insertHTML', false, html);
    else if (text) document.execCommand('insertText', false, text);
    else document.execCommand('delete');
  }

  // Text inside noscript and template elements can turn into live elements when the markup is parsed a second time.
