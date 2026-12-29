
  const fillSelector = 'input, textarea, select, [contenteditable]:not([contenteditable=false])';

  function fillTarget({ ref, label: name, value }) {
    if (ref) return globalThis.__ainsepDocumentNodes?.get(ref)?.el;
    const matches = [];
    const wanted = treeCompact(name).toLowerCase();
    for (const { node } of walkTree(documentRoot)) {
      if (!(node instanceof HTMLElement) || !node.matches(fillSelector) || !visible(node)) continue;
      if (matchesFillLabel(node, wanted) || radioChoice(node, { wanted, value })) matches.push(node);
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  function matchesFillLabel(el, wanted) {
    // Keep accepting the published snapshot label. Read one extra character for a long name to distinguish prefixes.
    const limit = wanted.length > labelPreviewChars ? wanted.length + 1 : labelPreviewChars;
    return label(el, limit).toLowerCase() === wanted;
  }

  function radioChoice(el, { wanted, value }) {
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || typeof value !== 'string') return false;
    const legend = el.closest('fieldset')?.querySelector('legend');
    const group = treeCompact(legend ? labelText(legend) : el.name).toLowerCase();
    return group === wanted && [el.value, label(el)].includes(value);
  }

  function setFillText(el, value) {
    setNativeValue(el, value);
    return () => el.value === value;
  }

  function setFillChoice(el, value) {
    const several = Array.isArray(value);
    const { chosen, error } = chooseOptions(el, several ? value : [value], [optionsByValue, selectOptions]);
    if (chosen) return applyChoices(el, chosen);
    // A single value has no position to name, so it keeps the general field error.
    return several ? { error } : undefined;
  }

  function setFillChecked(el, value) {
    const checked = typeof value === 'string' ? el.type === 'radio' && [el.value, label(el)].includes(value) : value;
    if (typeof checked !== 'boolean' || (typeof value === 'string' && !checked)) return undefined;
    el.indeterminate = false;
    if (el.checked !== checked && (checked || el.type === 'checkbox')) {
      // Native activation notifies click-based change handlers and emits its own input/change pair.
      el.click();
      return { verify: () => el.checked === checked && !el.indeterminate };
    }
    // Clicking an already selected radio cannot deselect it.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked').set.call(el, checked);
    return () => el.checked === checked && !el.indeterminate;
  }

  function writeField(el, value) {
    if (el instanceof HTMLSelectElement) return setFillChoice(el, value);
    if (Array.isArray(value)) return undefined;
    if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)) return setFillChecked(el, value);
    const dateOrRange = el instanceof HTMLInputElement && ['date', 'range', 'time', 'datetime-local', 'month', 'week', 'color'].includes(el.type) && !el.readOnly;
    if (writable(el) || dateOrRange) return setFillText(el, String(value));
  }

  function fillField() {
    const el = fillTarget(operation);
    if (!el || !visible(el)) return { error: 'The field is missing, hidden or ambiguous. Use a current ref.' };
    const error = actionError(actionTarget(el));
    if (error) return { error };
    return el.isContentEditable && !Array.isArray(operation.value) ? fillEditor(el) : fillControl(el);
  }

  async function fillEditor(el) {
    focusField(el);
    const ready = () => holdsInput(el) && el.isConnected && !actionError(actionTarget(el));
    const { dispatched, verified } = await writeEditor(el, { content: { text: String(operation.value) }, append: false }, ready);
    return dispatched ? { dispatched, verified } : { error: 'Focus moved or the field changed before input.' };
  }

  function fillControl(el) {
    const written = writeField(el, operation.value);
    if (typeof written === 'object' && 'error' in written) return { error: written.error };
    if (typeof written === 'object') return { dispatched: true, verified: el.isConnected && written.verify() };
    const verify = written;
    if (!verify) return { error: 'The value does not identify a writable field value or a unique choice.' };
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { dispatched: true, verified: el.isConnected && verify() };
  }

  function checkControl(el) {
    const initial = checkboxState(el);
    if (initial === operation.checked) {
      return { dispatched: false, checked: initial, observed: 'The control already has the requested state.' };
    }
    activateElement(el);
    const checked = el.isConnected ? checkboxState(el) : undefined;
    return {
      dispatched: true,
      checked: checked ?? null,
      observed: checked === operation.checked
        ? 'The control reports the requested state.' : 'The click ran. Check the page before trying another change.',
    };
  }

  function selectOption(el, chosen) {
    const verify = applyChoices(el, chosen);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const verified = verify();
    if (operation.labels) return selectionReceipt(el, verified);
    return { dispatched: true, verified, observed: verified ? 'The requested option is selected.' : 'Selection changed after input.' };
  }
