
  function sensitiveName(el, name) {
    return fieldPattern.test(name) || (pinPattern.test(name)
      && el.matches('input:not([type=button],[type=submit],[type=reset]), textarea, select, [contenteditable], [role=textbox], [role=spinbutton], [role=combobox]'));
  }

  function basicSensitive(el) {
    return el.matches('input[type=password], input[type=hidden]')
      || sensitiveName(el, [el.getAttribute('autocomplete'), el.getAttribute('name'), el.id, el.getAttribute('aria-label'),
        el.getAttribute('placeholder')].join(' '));
  }

  function labelReferences(el) {
    const ids = el.getAttribute('aria-labelledby')?.trim();
    if (!ids) return [];
    const root = el.getRootNode?.() ?? document;
    if (typeof root.getElementById !== 'function') return [];
    // Cap label lookups so very long page-authored ID lists cannot stall control inspection.
    return ids.split(/\s+/).slice(0, 1000)
      .map((id) => root.getElementById(id)).filter(Boolean);
  }

  // Use a short default sample because snapshots and sensitive-field checks read many labels.
  const labelScanChars = 2_000;

  function labelText(el, allowHidden = false, maxChars = labelScanChars) {
    return labelDetails(el, { allowHidden, maxChars }).text;
  }

  function labelDetails(el, { allowHidden = false, omitAriaHidden = false, read = false, closed = read, maxChars = labelScanChars }) {
    let value = '';
    let visited = 0;
    let cut = false;
    // Leave room for whitespace and masking before normalizing the requested label.
    const textSample = maxChars + 80;
    const nodes = readableNodes(el, closed);
    for (const node of nodes) {
      // This work bound also applies to repeated form and sensitivity checks.
      if (++visited > labelScanNodes(maxChars) || value.length >= maxChars) {
        cut = true;
        break;
      }
      if (!isLabelText(node, { allowHidden, omitAriaHidden, read })) continue;
      // Keep enough of a text node to identify the label without copying a long description.
      value += ' ' + node.nodeValue.slice(0, textSample);
      cut ||= node.nodeValue.length > textSample;
    }
    return { text: value.trim(), cut };
  }

  // Extraction asks for a whole name. 5,000 nodes are enough to name any ordinary control.
  function labelScanNodes(maxChars) {
    return maxChars === Infinity ? Infinity : 5_000;
  }

  function readLabel(el, options) {
    return labelDetails(el, { ...options, read: true }).text;
  }

  function isLabelText(node, options) {
    return node.nodeType === textNode && labelParent(composedParent(node), options);
  }

  function labelParent(parent, { allowHidden, omitAriaHidden, read }) {
    if (!parent || closestComposed(parent, privateText)) return false;
    if (omitAriaHidden && closestComposed(parent, '[aria-hidden="true"]')) return false;
    if (read && insideSensitive(parent)) return false;
    return allowHidden || displayAllowed(parent, { transparent: omitAriaHidden });
  }

  // Detect secret-bearing elements so agent reads and field actions route them to manual handling.
  function sensitive(el, labelsOf = ownLabels) {
    const matched = basicSensitive(el) || [...labelReferences(el), ...labelsOf(el)]
      // Follow the composed label without calling the sensitive-content filter from inside itself.
      .some((reference) => sensitiveName(el, labelDetails(reference, { allowHidden: true, closed: true }).text));
    return matched && !namedOnly(el);
  }

  // A button, link or toggle that a secret's name matches stays public, unless it displays a key itself.
  function namedOnly(el) {
    if (el.matches('input, textarea, select, [contenteditable]')) return el.matches(namedInputs) && !showsKey(el.value);
    return el.matches(namedControls) && !showsKey(el.textContent);
  }

  function showsKey(value) {
    const text = String(value).trim();
    return shownKey.test(text) || Boolean(text.match(textPattern));
  }

  function secretField(el) {
    return el.matches(valueFields) && sensitive(el);
  }

  function ownLabels(el) {
    return Array.from(el.labels ?? []);
  }

  // Each element's labels list searches its whole tree again, so a scan of every element reads each tree's labels once.
  function labelIndex() {
    const trees = new Map();
    return (el) => {
      if (!('labels' in el)) return []; // Testing for the property does not run the search.
      const root = el.getRootNode();
      if (!trees.has(root)) trees.set(root, labelsByControl(root));
      return trees.get(root).get(el) ?? [];
    };
  }

  function labelsByControl(root) {
    const labels = new Map();
    for (const label of root.querySelectorAll('label')) {
      if (!labels.has(label.control)) labels.set(label.control, []);
      labels.get(label.control).push(label);
    }
    return labels;
  }
