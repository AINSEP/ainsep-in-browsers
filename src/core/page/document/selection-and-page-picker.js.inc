
  function selectElements() {
    let elements;
    try {
      elements = selectorMatches(operation.documentFirst);
    } catch {
      // Return a stable error without echoing selectors that can contain form values.
      return { invalid: true };
    }
    const matches = Array.from(elements, selectorDescription);
    if (elements.length === 1) matches[0].ref = stableRef(elements[0], operation.matchRef);
    return { matches };
  }

  function selectorMatches(documentFirst) {
    const local = documentFirst ? [...document.querySelectorAll(operation.selector)] : [];
    return local.length ? local : composedMatches(document, operation.selector);
  }

  function verifySelector() {
    let elements;
    try {
      elements = selectorMatches(true);
    } catch {
      return { error: 'Invalid CSS selector.' };
    }
    if (elements.length > 1) return { error: 'CSS selector matched multiple elements. Choose a unique selector.' };
    const [element] = elements;
    const shown = Boolean(element && visible(element));
    if (operation.condition === 'hidden') return { matched: !shown };
    const matched = operation.condition === 'visible' ? shown : shown && !disabled(element);
    if (!matched) return { matched };
    // Return a reference so the caller acts on the element it waited for.
    return { matched, ref: stableRef(element, operation.matchRef), label: selectorDescription(element).label };
  }

  function selectorDescription(element) {
    const tag = element.localName;
    // A form control is named as a snapshot names it, never by its value. Content inside private text stays masked.
    if (sensitive(element) || closestComposed(composedParent(element), privateText)) return { tag, label: 'Sensitive field' };
    return { tag, label: label(element, labelPreviewChars, true) };
  }

  function selectedRangeText(range) {
    const parts = [];
    const lines = textLines((line) => parts.push(line.parts.join('').trim()));
    for (const node of readableNodes(range.commonAncestorContainer)) {
      if (range.intersectsNode(node)) collectSelectedNode(node, { range, lines });
    }
    lines.finish();
    return parts.filter(Boolean).join('\n');
  }

  function collectSelectedNode(node, { range, lines }) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.localName === 'br') lines.finish();
      else lines.enter(node);
      return;
    }
    if (node.nodeType !== Node.TEXT_NODE || !readableText(node)) return;
    const start = range.startContainer === node ? range.startOffset : 0;
    const end = range.endContainer === node ? range.endOffset : node.length;
    // Collapse ordinary HTML whitespace while retaining line breaks from block elements and br.
    lines.add(node, node.data.slice(start, end).replace(/\s+/g, ' '));
  }

  function selectedText() {
    const selection = document.getSelection();
    const ranges = Array.from({ length: selection?.rangeCount ?? 0 }, (_, index) => selection.getRangeAt(index));
    const text = ranges.map(selectedRangeText).filter(Boolean).join('\n');
    // Replace line breaks with one space for matching across rendered lines without changing match offsets.
    const matches = [...text.replaceAll('\n', ' ').matchAll(textPattern)];
    const masked = matches.reduceRight((result, match) =>
      result.slice(0, match.index) + '[masked]' + result.slice(match.index + match[0].length), text);
    return { text: masked, focused: document.hasFocus(), childFocused: Boolean(document.activeElement?.matches(embeddedFrame)) };
  }

  function shareElement(target) {
    if (!target?.isConnected || !pageNode(target) || insideSensitive(target)) return {};
    const element = closestComposed(target, treeActionable) ?? target;
    const info = description(element);
    if (info.sensitive || !visible(element)) return {};
    const text = clean(labelTextParts(element, { limit: treeStubLimit, read: true }), treeStubLimit);
    const role = treeRole(element);
    return { text: text || role, element: { role, label: text }, refs: currentElementRefs(element, info) };
  }

  function currentElementRefs(element, info) {
    const refs = [];
    for (const [ref, entry] of globalThis.__ainsepDocumentNodes ?? []) {
      if (entry.el === element && (entry.stable || entry.signature === JSON.stringify(info))) refs.push(ref);
    }
    return refs;
  }

  function contextElement() {
    const target = globalThis.__ainsepContextElement?.deref();
    delete globalThis.__ainsepContextElement;
    return shareElement(target);
  }

  function dismissPagePicker() {
    const current = globalThis.__ainsepPagePicker;
    if (current?.id === operation.pickerId) current.finish({ closed: true });
    return { closed: true };
  }

  function pagePicker() {
    globalThis.__ainsepPagePicker?.finish({ closed: true });
    const overlay = document.createElement('div');
    const abort = new AbortController();
    const id = operation.pickerId;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.dataset.ainsepPagePicker = '';
    overlay.style.cssText = 'display:none;position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;border:2px solid #c59a2e';
    document.documentElement.append(overlay);
    return new Promise((resolve) => {
      const finish = (result) => {
        overlay.remove();
        abort.abort();
        delete globalThis.__ainsepPagePicker;
        resolve(result);
      };
      globalThis.__ainsepPagePicker = { id, overlay, finish };
      const events = { capture: true, signal: abort.signal };
      window.addEventListener('pointermove', (event) => pointPicker(event, overlay), events);
      window.addEventListener('pointerdown', stopPickerEvent, events);
      window.addEventListener('pointerup', stopPickerEvent, events);
      // These also reach page handlers or open links from the same press, so picking must swallow them.
      for (const type of ['mousedown', 'mouseup', 'auxclick', 'dblclick', 'contextmenu']) {
        window.addEventListener(type, stopPickerEvent, events);
      }
      window.addEventListener('click', (event) => pickPageElement(event, finish), events);
      window.addEventListener('keydown', (event) => cancelPicker(event, finish), events);
      window.addEventListener('pagehide', () => finish({ closed: true }), events);
    });
  }

  function pointPicker(event, overlay) {
    if (!event.isTrusted) return;
    const target = event.composedPath().find((node) => node.nodeType === Node.ELEMENT_NODE);
    const box = target?.getBoundingClientRect();
    if (!box) return;
    const { top, left, width, height } = box;
    Object.assign(overlay.style, { display: 'block', top: `${top}px`, left: `${left}px`, width: `${width}px`, height: `${height}px` });
  }

  function stopPickerEvent(event) {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function pickPageElement(event, finish) {
    if (!event.isTrusted) return;
    stopPickerEvent(event);
    const target = event.composedPath().find((node) => node.nodeType === Node.ELEMENT_NODE);
    finish(shareElement(target));
  }

  function cancelPicker(event, finish) {
    if (!event.isTrusted || event.key !== 'Escape') return;
    stopPickerEvent(event);
    finish({ cancelled: true });
  }
