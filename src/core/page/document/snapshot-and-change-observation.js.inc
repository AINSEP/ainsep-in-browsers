
  const controlSelector = 'a[href], button, input:not([type=hidden]), textarea, select, summary, [contenteditable=true], [contenteditable=""], [contenteditable=plaintext-only], [draggable=true], [aria-label], [aria-labelledby], [role~="button"], [role~="link"], [role~="checkbox"], [role~="radio"], [role~="menuitem"], [role~="menuitemcheckbox"], [role~="switch"], [role~="listbox"], [role~="option"], [role~="tab"], [role~="textbox"], [role~="searchbox"], [role~="combobox"], [role~="slider"], [role~="spinbutton"]';

  function snapshot() {
    const nodes = new Map();
    const elements = [];
    let found = 0;
    let omitted = false;
    for (const el of readableNodes(documentRoot)) {
      if (!matchesControl(el, controlSelector) || !visible(el)) continue;
      // The elements before the offset were in the earlier replies.
      if (++found <= (operation.offset ?? 0)) continue;
      if (elements.length >= operation.maxElements) { omitted = true; break; }
      const info = description(el);
      const ref = `${operation.snapshotId}:${elements.length + 1}`;
      nodes.set(ref, { el, signature: JSON.stringify(info) });
      elements.push(snapshotElement(el, ref, info));
    }
    keepStableNodes(nodes);
    const highlight = globalThis.__ainsepHighlight;
    if (highlight && !nodes.has(highlight.ref)) highlight.remove();
    return {
      title: clean(document.title), elements,
      omitted,
      ...(operation.includeText ? { text: excerpt(operation.textChars, operation.textChars) } : {}),
    };
  }

  function keepStableNodes(nodes) {
    // A continued snapshot keeps the references that its earlier replies named.
    const continued = operation.offset !== undefined;
    for (const [ref, entry] of globalThis.__ainsepDocumentNodes ?? []) {
      if ((continued || entry.stable) && entry.el.isConnected) nodes.set(ref, entry);
    }
    globalThis.__ainsepDocumentNodes = nodes;
  }

  // A page can start to require a field after another answer. Keep that out of the description, which identifies a reference.
  function snapshotElement(el, ref, info) {
    return {
      ref, role: info.role, label: info.sensitive ? 'Sensitive field' : label(el, labelPreviewChars, true),
      disabled: info.disabled, manual: info.sensitive,
      ...(requiredField(el) && { required: true }),
      ...(!info.sensitive && snapshotControlMetadata(el)),
      ...(!info.sensitive && info.choices ? { options: info.choices.map(([label]) => label) } : {}),
      ...(!info.sensitive && info.checked !== undefined ? { checked: info.checked } : {}),
    };
  }

  function snapshotControlMetadata(el) {
    const fieldName = el.matches('button, input, select, textarea, output') && clean(el.getAttribute('name'));
    return {
      tag: el.localName,
      ...(el instanceof HTMLInputElement && { inputType: el.type }),
      ...(fieldName && { fieldName }),
      submitsForm: Boolean(el.form) && submitControl(el),
    };
  }

  // A whole new view can hold hundreds of lines, so a report keeps the first few of each kind and says that it left some out.
  const changeLimits = { controls: 100, shown: 100, gone: 100 };
  // Long enough to read a message or a table row without repeating a paragraph.
  const changeTextLimit = 1000;
  const changeAttributes = { expanded: 'aria-expanded', selected: 'aria-selected', pressed: 'aria-pressed', invalid: 'aria-invalid' };

  function changeStart() {
    globalThis.__ainsepChanges?.stop();
    const invalid = new Set();
    const reject = ({ target }) => invalid.add(target);
    // A blocked submission fires this event on each field that fails validation. It does not bubble, so capture it.
    document.addEventListener('invalid', reject, true);
    const { elements, ...page } = readChangeState();
    globalThis.__ainsepChanges = {
      ...page,
      invalid,
      signatures: new WeakMap(elements),
      stop() {
        document.removeEventListener('invalid', reject, true);
        delete globalThis.__ainsepChanges;
      },
    };
    return { ready: true };
  }

  async function changeReport() {
    const before = globalThis.__ainsepChanges;
    if (!before) return { error: 'The page was not read before the action.' };
    if (operation.settle) await changePause();
    let changes = describeChanges(before);
    // A background tab runs its timers about once a second. A pause there still ends after the page's own short timers,
    // but two pauses would take longer than the wait for this answer.
    if (nothingChanged(changes) && !(document.hidden && operation.settle)) {
      await changePause();
      changes = describeChanges(before);
    }
    before.stop();
    return { changes, hidden: document.hidden };
  }

  function changePause() {
    // Menus and messages usually appear within a frame or two of the event, after a short script delay.
    return new Promise((resolve) => { setTimeout(resolve, 120); });
  }

  function nothingChanged(changes) {
    return Object.keys(changes).every((name) => name === 'omitted');
  }

  function readChangeState() {
    const state = { title: document.title, href: location.href, lines: new Map(), names: new Map(), controls: new Map(), elements: [], cut: false };
    const readable = textReader();
    const lines = textLines(({ parts }) => countKey(state.lines, treeCompact(parts.join(''))));
    let visited = 0;
    for (const node of readableNodes(documentRoot)) {
      // Menus are often added at the end of the body, so read further than the searches that repeat while waiting.
      if (++visited > 200_000) {
        state.cut = true;
        break;
      }
      if (node.nodeType === 1) readChangeElement(node, lines, state);
      else if (node.nodeType !== 3) continue; // Node types 1 and 3 are elements and text.
      else if (!node.nodeValue.trim()) lines.space();
      else if (readable(node)) lines.add(node, node.nodeValue);
    }
    lines.finish();
    return state;
  }

  function readChangeElement(el, lines, state) {
    scanElement(el, lines);
    if (el.matches(embeddedFrame) && visible(el)) {
      lines.finish();
      countKey(state.lines, `Embedded frame: ${clean(el.title || el.name || 'untitled')}`);
    }
    if (!matchesControl(el, controlSelector) || !visible(el)) return;
    const control = controlState(el);
    const signature = JSON.stringify(control);
    state.elements.push([el, signature]);
    countKey(state.controls, signature);
    // A control without text of its own leaves no line behind when it goes away.
    if (!labelText(el)) countKey(state.names, control.label);
  }

  // Remembers the answer for each ancestor, because reading a whole page would otherwise repeat them for every line.
  function textReader(allowEditor = false) {
    const known = new Map();
    const open = (el) => {
      if (!el) return true;
      if (!known.has(el)) known.set(el, readableLevel(el, allowEditor) && open(composedParent(el)));
      return known.get(el);
    };
    return (node) => {
      const el = composedParent(node);
      return getComputedStyle(el).visibility === 'visible' && open(el) && textHasBox(node, el);
    };
  }

  function readableLevel(el, allowEditor) {
    const { opacity, display } = getComputedStyle(el);
    if (opacity === '0' || display === 'none') return false;
    const excluded = el.matches(privateText) && !(allowEditor && el.isContentEditable);
    return !el.matches('[hidden], [inert], [aria-hidden="true"]') && !excluded && !sensitive(el);
  }

  function countKey(counts, key) {
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  function addedKeys(before, now) {
    return [...now.keys()].filter((key) => now.get(key) > (before.get(key) ?? 0));
  }

  function controlState(el) {
    const info = description(el);
    const value = clean(treeValue(el));
    if (info.sensitive) return { role: info.role, label: 'Sensitive field', manual: true };
    return {
      role: info.role,
      label: info.label,
      ...(value && { value }),
      ...(info.disabled && { disabled: true }),
      ...(info.checked !== undefined && { checked: info.checked }),
      ...attributeStates(el),
    };
  }

  function attributeStates(el) {
    const states = {};
    for (const [name, attribute] of Object.entries(changeAttributes)) {
      const value = el.getAttribute(attribute);
      // A valid field needs no mention, while a closed menu or an unselected tab does.
      if (!value || (name === 'invalid' && value === 'false')) continue;
      states[name] = value === 'true' || (value !== 'false' && clean(value));
    }
    return states;
  }

  function describeChanges(before) {
    const now = readChangeState();
    const controls = changedControls(before, now);
    // The text of a listed control is already in its label or value.
    const listed = new Set(controls.slice(0, changeLimits.controls).flatMap(({ state }) => [state.label, state.value]));
    const lost = addedKeys(now.lines, before.lines);
    const lists = {
      controls,
      shown: addedKeys(before.lines, now.lines).filter((line) => !listed.has(line)).map((line) => changedPart(line, lost)),
      gone: [...lost.map((line) => clean(line, changeTextLimit)), ...addedKeys(now.names, before.names)],
    };
    /** @type {Record<string, any>} */
    const changes = {
      ...(now.title !== before.title && { title: clean(now.title) || 'None' }),
      ...(now.href !== before.href && { url: now.href }),
    };
    let omitted = before.cut || now.cut;
    for (const [name, limit] of Object.entries(changeLimits)) {
      const list = lists[name];
      omitted ||= list.length > limit;
      if (list.length) changes[name] = list.slice(0, limit);
    }
    if (changes.controls) changes.controls = changes.controls.map(changedControl);
    return { ...changes, ...(omitted && { omitted }) };
  }

  function changedControl({ el, state }, index) {
    return { ref: stableRef(el, `${operation.refPrefix}:${index + 1}`), ...state };
  }

  function changedControls(before, now) {
    const rejected = [...before.invalid].filter((el) => el.validationMessage && visible(el)).map(rejectedField);
    const listed = new Set(rejected.map(({ el }) => el));
    const extra = new Map(addedKeys(before.controls, now.controls)
      .map((signature) => [signature, now.controls.get(signature) - (before.controls.get(signature) ?? 0)]));
    const changed = now.elements.filter(([el, signature]) => {
      // A page that redraws a list replaces every element, so count equal controls instead of listing all of them.
      if (listed.has(el) || !extra.get(signature) || before.signatures.get(el) === signature) return false;
      extra.set(signature, extra.get(signature) - 1);
      return true;
    });
    return [...rejected, ...changed.map(([el, signature]) => ({ el, state: JSON.parse(signature) }))];
  }

  function rejectedField(el) {
    const state = controlState(el);
    // A browser message can quote the value, so a sensitive field gets a fixed one.
    const message = state.manual ? 'The page rejected this field.' : clean(el.validationMessage);
    return { el, state: { ...state, message } };
  }

  // A long line can change after its first part, so start the excerpt near the first difference.
  function changedPart(line, lost) {
    if (line.length <= changeTextLimit) return line;
    const previous = lost.find((other) => other.startsWith(line.slice(0, changeTextLimit)));
    if (!previous) return line.slice(0, changeTextLimit);
    let start = changeTextLimit;
    while (line[start] === previous[start]) start++;
    // Keep some of the unchanged text so that the place in the line stays recognizable.
    return `…${line.slice(start - 40, start - 40 + changeTextLimit)}`;
  }
