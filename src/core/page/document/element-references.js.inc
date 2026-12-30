
  function refIdentity(info) {
    const identity = { ...info };
    delete identity.disabled;
    delete identity.checked;
    delete identity.expanded;
    return JSON.stringify(identity);
  }

  function verifyRef() {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!entry?.el) return { error: 'This reference is no longer available. Take a fresh snapshot.' };
    const { el } = entry;
    const shown = visible(el);
    const condition = operation.condition;
    if (condition === 'visible' || condition === 'hidden') {
      return { matched: shown === (condition === 'visible') };
    }
    if (!shown) return { matched: false };
    const info = description(el);
    // The requested state can change since the snapshot, so verify identity without requiring that state to match.
    const previous = JSON.parse(entry.signature);
    if (!entry.stable && refIdentity(info) !== refIdentity(previous)) return { error: 'The element changed. Take a fresh snapshot.' };
    return verifyRefState(el, info, condition);
  }

  function verifyRefState(el, info, condition) {
    if (condition === 'enabled' || condition === 'disabled') {
      return { matched: info.disabled === (condition === 'disabled') };
    }
    if (condition === 'checked' || condition === 'unchecked') return verifyChecked(info.checked, condition);
    return verifyValue(el, info);
  }

  function verifyChecked(checked, condition) {
    if (typeof checked !== 'boolean' && checked !== 'mixed') return { error: 'This control does not report a checked state.' };
    return { matched: checked === (condition === 'checked') };
  }

  function isTextInput(el) {
    return el instanceof HTMLInputElement && ['text', 'search', 'email', 'url', 'tel', 'number'].includes(el.type);
  }

  function verifyValue(el, info) {
    if (info.sensitive || el.matches('input[type=password], input[type=hidden]')) {
      return { error: 'Sensitive field values require manual verification.' };
    }
    if (el.isContentEditable) return { matched: editorText(el) === solidText(operation.value) };
    if (el instanceof HTMLTextAreaElement || isTextInput(el)) return { matched: el.value === operation.value };
    return { error: 'Choose an editable text field to verify its value.' };
  }

  function checkedReadEntry(ref = operation.ref) {
    const entry = globalThis.__ainsepDocumentNodes?.get(ref);
    if (!entry?.el || !visible(entry.el)) return { error: 'The element is no longer visible. Take a fresh snapshot.' };
    const { el } = entry;
    const info = description(el);
    if (!entry.stable && entry.signature !== JSON.stringify(info)) return { error: 'The element changed. Take a fresh snapshot.' };
    return { el, info, manual: info.sensitive };
  }

  function readRef() {
    const { el, info, manual, error } = checkedReadEntry();
    if (error) return { error };
    const data = { tag: el.tagName.toLowerCase(), role: info.role,
      label: manual ? 'Sensitive field' : label(el, labelPreviewChars, true), disabled: info.disabled, manual };
    if (manual) return operation.styles ? { element: data } : data;
    const element = { ...data, ...publicRefState(el, info) };
    return operation.styles ? { element, styles: elementStyles(el) } : element;
  }

  function elementStyles(el) {
    const computed = getComputedStyle(el, operation.pseudo);
    const properties = operation.styles === true ? Array.from(computed) : operation.styles;
    return Object.fromEntries(properties.map((name) => [name, computed.getPropertyValue(name).replace(textPattern, '[masked]')]));
  }

  function showHighlight() {
    const { el, manual, error } = checkedReadEntry();
    if (error) return { error };
    if (manual) return { highlighted: false };
    const { color = '#2563eb', highlightId, ref, hidden } = operation; // A blue outline contrasts with the activity glow.
    if (!CSS.supports('color', color)) return { error: 'Choose a valid CSS color.' };
    globalThis.__ainsepHighlight?.remove();
    const { host, box, suspend } = mountHighlight(color);
    globalThis.__ainsepHighlight = followHighlight(el, { host, box, suspend, id: highlightId, ref });
    suspend(hidden);
    return { highlighted: true };
  }

  function mountHighlight(color) {
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.inert = true;
    const shadow = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    // Fixed geometry leaves the document flow alone. Use the top stacking level for a visible outline.
    sheet.replaceSync(`:host { all: initial !important; pointer-events: none !important; z-index: 2147483647 !important;
      position: fixed !important; inset: 0 !important; display: block !important; }
      :host::before,:host::after { content:none !important; }
      div { position: absolute; box-sizing: border-box; pointer-events: none; border: 2px solid; }
      [hidden] { display:none; } @media print { div { display:none; } }`);
    shadow.adoptedStyleSheets = [sheet];
    const box = document.createElement('div');
    box.style.borderColor = color;
    shadow.append(box);
    document.documentElement.append(host);
    return { host, box, suspend: (hidden) => { box.hidden = Boolean(hidden); } };
  }

  function followHighlight(el, overlay) {
    const { id, host, box } = overlay;
    let frame;
    function remove() {
      cancelAnimationFrame(frame);
      host.remove();
      window.removeEventListener('pagehide', remove);
      if (globalThis.__ainsepHighlight?.id === id) delete globalThis.__ainsepHighlight;
    }
    function update() {
      if (!el.isConnected || !host.isConnected) return remove();
      const { left, top, width, height } = el.getBoundingClientRect();
      box.style.left = `${left}px`;
      box.style.top = `${top}px`;
      box.style.width = `${width}px`;
      box.style.height = `${height}px`;
      frame = requestAnimationFrame(update);
    }
    window.addEventListener('pagehide', remove);
    update();
    return { ...overlay, remove };
  }

  function updateHighlight() {
    const highlight = globalThis.__ainsepHighlight;
    if (highlight && highlight.id === operation.highlightId) {
      if (operation.kind === 'highlight-clear') highlight.remove();
      else highlight.suspend(operation.hidden);
    }
    return { highlighted: Boolean(globalThis.__ainsepHighlight) };
  }
