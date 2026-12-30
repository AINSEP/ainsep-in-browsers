
  function stopRecording() {
    if (globalThis.__ainsepRecorder?.id === operation.recordingId) {
      globalThis.__ainsepRecorder.abort.abort();
      delete globalThis.__ainsepRecorder;
    }
    return { stopped: true };
  }

  function startRecording() {
    globalThis.__ainsepRecorder?.abort.abort();
    const abort = new AbortController();
    const id = operation.recordingId;
    globalThis.__ainsepRecorder = { abort, id };
    const events = { signal: abort.signal, capture: true };
    const selector = 'a[href], button, input, textarea, select, summary, [contenteditable=true], [role=button], [role=link], [role=checkbox], [role=radio], [role=menuitem], [role=tab], [role=textbox]';
    const report = (el, action, option) => {
      if (!visible(el) || shadowRoot(el)?.mode === 'closed') return;
      const info = actionTarget(el);
      if (info.sensitive) return;
      (globalThis.browser ?? globalThis.chrome).runtime.sendMessage({ type: 'ainsep-recorded-step', id, action, role: info.role, label: info.label, option }).catch(() => {});
    };
    document.addEventListener('click', (event) => {
      const target = event.composedPath()[0];
      if (!event.isTrusted || !(target instanceof Element)) return;
      const el = closestComposed(target, selector);
      if (!el || el.matches('textarea, select, [contenteditable], [role=textbox]')
        || (el instanceof HTMLInputElement && !['button', 'submit', 'checkbox', 'radio', 'reset', 'image'].includes(el.type))) return;
      report(el, 'click');
    }, events);
    recordChanges(report, events);
    return { recording: true };
  }

  function recordChanges(report, events) {
    const recordedChanges = new WeakSet();
    const recordChange = (event) => {
      if (!event.isTrusted || recordedChanges.has(event)) return;
      recordedChanges.add(event);
      const el = event.composedPath()[0];
      if (el instanceof HTMLSelectElement && !el.multiple && el.selectedOptions[0]) report(el, 'select', clean(el.selectedOptions[0].label));
      if (el instanceof HTMLInputElement && el.type === 'file') report(el, 'upload');
      if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && ['text', 'email', 'url', 'search', 'tel', 'number'].includes(el.type))) {
        report(el, 'type');
      }
    };
    const observedRoots = new WeakSet();
    const observeChanges = (root) => {
      if (observedRoots.has(root)) return;
      observedRoots.add(root);
      root.addEventListener('change', recordChange, events);
    };
    observeChanges(document);
    for (const { node } of walkTree(documentRoot)) {
      if (node.shadowRoot) observeChanges(node.shadowRoot);
    }
    document.addEventListener('focusin', (event) => {
      if (!event.isTrusted) return;
      for (const item of event.composedPath()) {
        if (item instanceof ShadowRoot && item.mode === 'open') observeChanges(item);
      }
    }, events);
  }

  function checkPage() {
    const phrase = operation.phrase.toLocaleLowerCase();
    const title = clean(document.title);
    const body = composedText(documentRoot).toLocaleLowerCase();
    return { title, matched: title.toLocaleLowerCase().includes(phrase) || body.includes(phrase) || textMatches(phrase, 1).matches.length > 0 };
  }
