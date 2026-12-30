
  function act() {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    const el = entry?.el;
    if (!el || !visible(el)) return { error: 'The element is no longer visible. Take a fresh snapshot.' };
    const current = description(el);
    // Only typing into a password or code field is the person's step. Space types there; no other key press does.
    const allowSensitive = operation.action === 'upload'
      ? el.type === 'file' : operation.action === 'press' && operation.key !== 'Space';
    const error = actionError(actionTarget(el, current), allowSensitive);
    if (error) return { error };
    return validateAction(el, current, entry);
  }

  function writable(el) {
    return el.isContentEditable || (el.matches('textarea') && !el.readOnly)
      || (el.matches('input') && !el.readOnly && ['text', 'search', 'email', 'url', 'tel', 'number'].includes(el.type));
  }

  function controlActionError(el, editable) {
    if (operation.action === 'type' && !editable) return 'This element is not a writable text field.';
    if (operation.format === 'html' && !el.isContentEditable) return 'This field holds plain text only. Type without the html format.';
    if (operation.action === 'check' && (checkboxState(el) === undefined || typeof operation.checked !== 'boolean')) {
      return 'Choose a checkbox or switch with an observable checked state.';
    }
  }

  function validateAction(el, current, entry) {
    const editable = writable(el);
    const error = controlActionError(el, editable);
    if (error) return { error };
    const { chosen, error: selectionError } = requestedChoices(el);
    if (selectionError) return { error: selectionError };
    const uploadError = validateUpload(el);
    if (uploadError) return { error: uploadError };
    if (operation.action === 'press' && operation.native) {
      const result = prepareNativeKeys(el, current, editable);
      if (result) return result;
    }
    return verifyAction(el, current, { entry, chosen });
  }

  function requestedChoices(el) {
    if (operation.action !== 'select') return {};
    const native = el instanceof HTMLSelectElement;
    if (operation.date) return native ? { error: 'Choose a date field or a calendar.' } : {};
    if (operation.labels) return chooseOptions(el, operation.labels, [selectOptions, optionsByValue]);
    if (!native) return {};
    if (el.multiple) return { error: 'This list takes several options. Pass them in labels.' };
    const choices = selectOptions(el, operation.label);
    return choices.length === 1 ? { chosen: new Set(choices) } : { error: 'Choose a unique option from a single-choice dropdown.' };
  }

  function validateUpload(el) {
    // A chooser request names the control. Its files are validated against the input that the chooser belongs to.
    // A drop names the element under the pointer, and the page decides which files it takes.
    if (operation.action === 'upload' && !operation.chooser && !operation.drop) return fileInputError(el);
  }

  function fileInputError(el) {
    if (!(el instanceof HTMLInputElement) || el.type !== 'file'
      || !operation.files?.length || (operation.files.length > 1 && !el.multiple)) {
      return 'Choose a file input that accepts this number of files.';
    }
  }

  function prepareNativeKeys(el, current, editable) {
    const error = nativeKeyError(el, editable);
    if (error) return { error };
    if (operation.kind === 'key-focus' || operation.kind === 'key-verify') return verifyNativeKeys(el, current);
  }

  function nativeKeyError(el, editable) {
    if (document.visibilityState !== 'visible') return 'Native keys need a visible control.';
    const key = operation.key;
    const textInput = editable || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    const deletable = editable || el.matches('input[type=password]:not([readonly])');
    if (['Backspace', 'Delete'].includes(key) && !deletable) return 'Choose a writable text field for text deletion.';
    if (key === 'Enter' && textInput) return formSubmitError(el);
  }

  function rememberTypedValue(el, expected) {
    if (!operation.enterToken) return;
    globalThis.__ainsepTypedValue = {
      token: operation.enterToken,
      matches: (target) => target === el && typedEditorValue(target) === expected,
    };
  }

  function typedEditorValue(el) {
    // A trailing line break or caret holder can appear after typing without changing the text.
    return el.isContentEditable ? solidText(el.innerText ?? el.textContent) : el.value;
  }

  function typedValueMatches(el) {
    if (!operation.enterToken) return true;
    const entry = globalThis.__ainsepTypedValue;
    return entry?.token === operation.enterToken && entry.matches(el);
  }

  function clearTypedValue() {
    if (globalThis.__ainsepTypedValue?.token === operation.enterToken) delete globalThis.__ainsepTypedValue;
    return { cleared: true };
  }

  function typedEnterGuard(el) {
    if (!el || !visible(el)) return 'The typed field was replaced or is no longer visible. Take a fresh snapshot.';
    if (!writable(el) || !holdsInput(el)) return 'The original field changed or lost focus after typing.';
    if (!typedValueMatches(el)) return 'The typed value changed before Enter. Inspect the field before continuing.';
  }

  function typedEnterTarget() {
    const el = globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el;
    const guard = typedEnterGuard(el);
    if (guard) return { error: guard };
    const info = actionTarget(el);
    const error = actionError(info) || formSubmitError(el);
    if (error) return { error };
    if (operation.kind === 'typed-enter-page') return pressTypedEnter(el);
    const native = hasFocus(el) && window === window.top && document.visibilityState === 'visible';
    return { native, role: info.role, destination: info.destination };
  }

  function typedEnterDefault(el) {
    if (el.isContentEditable) return document.execCommand('insertParagraph');
    if (el.matches('textarea')) return document.execCommand('insertText', false, '\n');
    const form = el.form;
    const submit = form && [...form.elements].find((field) => ['submit', 'image'].includes(field.type));
    if (form && !submit?.disabled) form.requestSubmit(submit);
  }

  function pressTypedEnter(el) {
    const key = (type) => new KeyboardEvent(type, {
      key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, composed: true,
    });
    const down = el.dispatchEvent(key('keydown'));
    const allowed = down && el.isConnected && holdsInput(el) && el.dispatchEvent(key('keypress'));
    if (allowed && el.isConnected && holdsInput(el) && typedValueMatches(el) && !formSubmitError(el)) typedEnterDefault(el);
    if (el.isConnected && holdsInput(el)) el.dispatchEvent(key('keyup'));
    return { dispatched: true, trusted: false, canceled: !allowed };
  }

  function formSubmitError(el) {
    const form = el.form ?? closestComposed(el, 'form');
    if (!form) return;
    const submit = [...form.elements].find((field) => ['submit', 'image'].includes(field.type));
    if (submit) return actionError(actionTarget(submit));
    // A form without a button still submits on Enter.
    if (holdsCard(form)) return approvalError({ manualAction: true, label: '', destination: form.getAttribute('action') ?? '' });
  }

  function verifyNativeKeys(el, current) {
    if (operation.signature !== JSON.stringify(current)) return { error: 'The key target changed. Take a fresh snapshot.' };
    if (operation.kind === 'key-focus') {
      if (!revealedPoint(el, nearestFirst, { native: true, forAct: true })) return { error: 'The key target is covered or out of view.' };
      el.focus({ preventScroll: true });
    }
    if (!approvedKeyTarget(el, operation.signature)) {
      return { error: 'Focus moved or the element changed before keyboard input.' };
    }
    return { focused: true };
  }

  function verifyAction(el, current, { entry, chosen }) {
    if (operation.kind === 'inspect') {
      const signature = JSON.stringify(current);
      if (!entry.stable && signature !== entry.signature) return { error: 'The target changed after the snapshot. Take a fresh snapshot.' };
      return { label: current.label, role: current.role, destination: current.destination || undefined, signature };
    }
    if (operation.signature !== JSON.stringify(current)) return { error: 'The target changed. Take a fresh snapshot.' };
    const { error, point } = verifyActionPoint(el);
    if (error) return { error };
    return performAction(el, { chosen, point });
  }

  function verifyActionPoint(el) {
    const approvedPoint = operation.requireLocalPoint;
    const found = approvedPoint ? hitPoint(el, { frameLocal: true, native: true, forAct: true })
      : revealedPoint(el, ['center', 'start', 'end'], { forAct: true });
    if (!found || found.error) return { error: 'The element is covered or out of view.' };
    if (approvedPoint && (!Number.isFinite(approvedPoint.x) || !Number.isFinite(approvedPoint.y)
      || Math.hypot(found.x - approvedPoint.x, found.y - approvedPoint.y) > 1)) {
      return { error: 'The embedded control moved after its position was verified.' };
    }
    return { point: found.local };
  }
