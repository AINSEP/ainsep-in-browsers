
  function treeCompact(text) {
    // Collapse whitespace runs the way rendered text reads.
    return String(text).replace(/\s+/g, ' ').trim().replace(textPattern, '[masked]');
  }

  function treeRole(el) {
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0]; // The first listed role is the one browsers use.
    if (explicit) return explicit;
    if (el.localName === 'input') return treeInputRoles[el.type] ?? role(el);
    if (el.matches(treeNativeControls) || svgLink(el)) return role(el);
    if (el.isContentEditable) return 'textbox';
    return treeImplicitRole(el);
  }

  function treeImplicitRole(el) {
    // Headings h1 to h6 share one role with a level.
    if (/^h[1-6]$/.test(el.localName)) return 'heading';
    if (el.localName === 'img' && el.getAttribute('alt') === '') return 'presentation';
    return Object.hasOwn(treeRoles, el.localName) ? treeRoles[el.localName] : 'generic';
  }

  function treeLabels(labels, allowHidden) {
    const names = Array.from(labels, (el) => labelDetails(el, {
      allowHidden: allowHidden && !displayAllowed(el, { transparent: true }),
      omitAriaHidden: true, read: true,
    }));
    return { text: names.map(({ text }) => text).filter(Boolean).join(' '), cut: names.some(({ cut }) => cut) };
  }

  function treeName(el, fromContent) {
    const referenced = treeLabels(labelReferences(el), true);
    if (referenced.text) return referenced;
    const aria = treeCompact(el.getAttribute('aria-label') ?? '');
    if (aria) return { text: aria };
    const labels = treeLabels(el.labels ?? [], false);
    if (labels.text) return labels;
    const alt = el.getAttribute('alt');
    if (alt) return { text: alt };
    const content = fromContent ? treeContentName(el) : {};
    return content.text ? content : { text: el.getAttribute('title') || el.getAttribute('placeholder') || '' };
  }

  function treeContentName(el) {
    // Options and button-like inputs have native names outside their text descendants.
    if (el instanceof HTMLOptionElement) return { text: el.label };
    if (el instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(el.type)) return { text: el.value };
    return labelDetails(el, { omitAriaHidden: true, read: true });
  }

  function treeValue(el) {
    if (sensitive(el)) return '';
    if (el instanceof HTMLSelectElement) return Array.from(el.selectedOptions, (option) => option.label).join(', ');
    if (el instanceof HTMLTextAreaElement) return el.value;
    if (el instanceof HTMLInputElement) return treeValueless.has(el.type) ? '' : el.value;
    if (el.isContentEditable) return el.textContent;
    return treeRangeValue(el);
  }

  function treeRangeValue(el) {
    const value = el.getAttribute('aria-valuetext') ?? el.getAttribute('aria-valuenow');
    if (value !== null || !el.matches('progress, meter')) return value ?? '';
    return el.getAttribute('value') ?? '';
  }

  function treeExpanded(el) {
    const expanded = el.getAttribute('aria-expanded');
    if (expanded === 'true' || expanded === 'false') return expanded === 'true';
    if (el.localName === 'summary' && el.parentElement?.localName === 'details') return el.parentElement.hasAttribute('open');
    return undefined;
  }

  function treeState(el) {
    const state = {};
    const checked = controlChecked(el);
    if (checked !== undefined) state.checked = checked;
    const expanded = treeExpanded(el);
    if (expanded !== undefined) state.expanded = expanded;
    for (const [key, test] of treeFlags) {
      if (test(el)) state[key] = true;
    }
    return Object.keys(state).length ? state : undefined;
  }

  function treeElementNode(el, { role, name }) {
    const node = { role };
    if (name) node.name = name;
    const value = treeValue(el);
    if (value) node.value = value.replace(textPattern, '[masked]');
    const state = treeState(el);
    if (state) node.state = state;
    const level = role === 'heading' ? headingLevel(el) : Number(el.getAttribute('aria-level'));
    if (level > 0) node.level = level;
    if (linkHref(el)) node.href = linkHref(el);
    return node;
  }

  function treeEntry(el, read) {
    const actionable = el.matches(treeActionable) || svgLink(el);
    if (read.filter === 'interactive' && !actionable) return undefined;
    const role = treeRole(el);
    const contentNamed = treeContentRoles.has(role);
    const { text, cut } = treeName(el, contentNamed);
    const name = treeCompact(text);
    if (!actionable && treeQuiet.has(role) && !name) return undefined;
    return { actionable, contentNamed, cut, node: treeElementNode(el, { role, name }) };
  }

  function treeVisit(node, scope, read) {
    if (!pageNode(node)) return undefined;
    // Node type 3 is text and 1 is an element.
    if (node.nodeType === 3) return treeText(node, scope, read);
    if (node.nodeType !== 1 || node.matches(treeSkipped)) return undefined;
    const style = getComputedStyle(node);
    if (style.display === 'none' || node.matches('[hidden], [aria-hidden="true"]')) return undefined;
    const shown = style.visibility === 'visible';
    const entry = shown ? treeEntry(node, read) : undefined;
    if (entry && scope.depth >= read.maxDepth) return undefined;
    if (entry) read.entries.push({ depth: scope.depth, el: node, ...entry });
    return treeDescend(node, treeInnerScope(scope, { node, entry, shown, read }), read);
  }

  function treeInnerScope(scope, { node, entry, shown, read }) {
    const named = scope.named || Boolean(entry?.contentNamed);
    const flow = treePhrasing.has(node.localName) ? scope.flow : {};
    return { depth: entry ? scope.depth + 1 : scope.depth, named, flow, text: shown && !named && read.filter === 'all' };
  }

  function treeDescend(node, scope, read) {
    if (node.matches(treeLeaf) || node.isContentEditable || sensitive(node)) return undefined;
    for (const child of composedChildren(node, elementShadow(node))) treeVisit(child, scope, read);
    return undefined;
  }

  function treeText(node, scope, read) {
    const text = treeCompact(node.nodeValue);
    if (!scope.text || !text || scope.depth >= read.maxDepth) return undefined;
    const last = read.entries.at(-1);
    // Adjacent text in one line, split only by unnamed inline wrappers, reads as one text node.
    if (last?.text && last.depth === scope.depth && last.flow === scope.flow) {
      last.node.name = treeCompact(last.node.name + ' ' + text);
      return undefined;
    }
    read.entries.push({ depth: scope.depth, text: true, flow: scope.flow, node: { role: 'text', name: text } });
    return undefined;
  }
