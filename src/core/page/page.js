// Chrome serializes this function and executes it in the extension's isolated world.
export function operateOnDocument(operation) {
  // A blank frame has the origin "null" until its page writes it with document.open, which gives it the page's address.
  // Its document ID already identifies it, so the origin adds nothing there.
  if (operation.origin !== 'null' && location.origin !== operation.origin && !operation.origins?.includes(location.origin)) {
    return { error: 'The page changed to a different site.' };
  }

  const textPattern = /\b(?:\d[ -]?){13,19}\b|\b(?:sk-[a-z0-9_-]{12,}|Bearer\s+[a-z0-9_.-]{12,})\b/gi;
  // The same values read across element edges, where boxes can join with no space and so leave no word boundary.
  const splitPattern = /(?:\d[ -]?){13,}|(?:sk-[a-z0-9_-]{12,}|Bearer ?[a-z0-9_.-]{12,})/gi;
  // The card words. A form that holds one of these pays when it is submitted. Card names need a token boundary and a
  // known ending, so that ordinary acc-* identifiers and an email form's cc-recipients are not cards.
  const cardPattern = /(?:card.number|(?:^|[^a-z0-9])cc-(?:num(?:ber)?|exp(?:iry|iration|-month|-year)?|csc|cvv|cvc|type|name|given-name|additional-name|family-name)(?![a-z])|cvv|cvc|credit.card)/i;
  const otherSecretPattern = /(?:password|passcode|one.time.code|verification.code|security.code|api.key|access.token|private.key|seed.phrase|routing.number|secret|(?:^|[\s_-])(?:otp|ssn)(?:$|[\s_-]))/i;
  const fieldPattern = new RegExp(`${cardPattern.source}|${otherSecretPattern.source}`, 'i');
  // The controller knows a payment, delete or permission target by this prefix (core/controller/approvals.js).
  const approvalMarker = 'approval-needed:';
  const pressableControls = 'a[href], area[href], button, input[type=button], input[type=submit], input[type=image], input[type=reset], [role~=button], [role~=link], [role~=menuitem]';
  // PIN also names ordinary actions such as pinning a tab. Treat it as a credential on value controls.
  const pinPattern = /(?:^|[\s_-])pin(?:$|[\s_-])/i;
  const privateText = 'script, style, noscript, input, textarea, select, [contenteditable]';
  // These hold or take a value, so a secret one is left to the person. Pressing anything else reveals nothing.
  const valueFields = 'input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox], [role=searchbox], [role=spinbutton], [role=combobox]';
  // Their names say what they do, not what they hold: "API keys", "Reset password", "Show password".
  const namedInputs = 'input[type=button], input[type=submit], input[type=reset], input[type=image], input[type=checkbox], input[type=radio], input[type=file]';
  const namedControls = 'a[href], area[href], summary, button, [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=switch], [role=checkbox], [role=radio]';
  // Six or more characters without a space that mix letters and digits can be a key or password shown on a button.
  const shownKey = /^(?=\S*\d)(?=\S*[a-z])\S{6,}$/i;
  const embeddedFrame = 'iframe, frame';
  const pointerControls = [
    'a, area, button, input, textarea, select, option, summary, label, video[controls], audio[controls]',
    '[contenteditable]:not([contenteditable=false]), [role=button], [role=link], [role=checkbox], [role=radio]',
    '[role=menuitem], [role=menuitemcheckbox], [role=switch], [role=listbox], [role=option], [role=tab], [role=textbox]',
  ].join(', ');
  const documentRoot = document.body ?? document.documentElement;
  // The debugger tags the input that a page control's file chooser belongs to.
  const chooserAttribute = 'data-ainsep-file-chooser';
  // A page tree read gives references to the elements that the action tools can target.
  const treeActionable = 'a[href], area[href], button, input:not([type=hidden]), textarea, select, summary, [contenteditable=true], [contenteditable=""], [contenteditable=plaintext-only], [draggable=true], [tabindex]:not([tabindex="-1"]), [onclick], [role~="button"], [role~="link"], [role~="checkbox"], [role~="radio"], [role~="menuitem"], [role~="menuitemcheckbox"], [role~="menuitemradio"], [role~="switch"], [role~="listbox"], [role~="option"], [role~="tab"], [role~="textbox"], [role~="searchbox"], [role~="combobox"], [role~="slider"], [role~="spinbutton"], [role~="treeitem"]';
  const treeNativeControls = 'a[href], button, select, textarea, summary';
  // These elements never render content, and a title element only names its parent.
  const treeSkipped = 'script, style, noscript, template, title';
  // Their contents are field values, embedded documents or media rather than readable children.
  const treeLeaf = 'textarea, iframe, frame, object, embed, video, audio, canvas';
  const treeRoles = {
    area: 'link', article: 'article', aside: 'complementary', blockquote: 'blockquote', caption: 'caption', code: 'code',
    dd: 'definition', details: 'group', dialog: 'dialog', dl: 'list', dt: 'term', fieldset: 'group', figure: 'figure',
    footer: 'contentinfo', form: 'form', header: 'banner', hr: 'separator', iframe: 'iframe', img: 'img', legend: 'legend',
    li: 'listitem', main: 'main', menu: 'list', meter: 'meter', nav: 'navigation', ol: 'list', optgroup: 'group',
    option: 'option', output: 'status', progress: 'progressbar', search: 'search', section: 'region', table: 'table',
    tbody: 'rowgroup', td: 'cell', tfoot: 'rowgroup', th: 'columnheader', thead: 'rowgroup', tr: 'row', ul: 'list',
  };
  const treeInputRoles = { range: 'slider', number: 'spinbutton', search: 'searchbox', image: 'button' };
  // Unnamed wrappers add depth without meaning, so their children are lifted into the parent.
  const treeQuiet = new Set(['generic', 'presentation', 'none', 'region', 'rowgroup']);
  // These roles take their name from their content, which would otherwise repeat as text children.
  const treeContentRoles = new Set(['button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'checkbox', 'radio', 'switch', 'treeitem', 'columnheader', 'rowheader', 'tooltip', 'legend', 'caption']);
  const treeValueless = new Set(['button', 'submit', 'reset', 'image', 'checkbox', 'radio']);
  // Text inside these inline elements continues the surrounding line, so adjacent pieces merge into one text node.
  const treePhrasing = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i',
    'ins', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var']);
  /** @type {[string, (element: Element) => boolean][]} */
  const treeFlags = [
    ['disabled', (el) => el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true'],
    ['selected', (el) => el.getAttribute('aria-selected') === 'true' || (el instanceof HTMLOptionElement && el.selected)],
    ['focused', (el) => hasFocus(el)],
    ['required', (el) => requiredField(el)],
  ];
  // MCP replies carry the result twice, as text and as structured content, under the 1 MiB message limit.
  // Covers the children array punctuation that nesting adds around a node in both copies.
  const treeNesting = 32;
  // The most text one field of a node or one extracted string holds. A node too big for a page is cut further.
  const treeTextLimit = 100_000;
  // Continued ancestors repeat context from an earlier page, so a short name is enough.
  const treeStubLimit = 200;
  // The reference schema numbers at most 999 references for each read id.
  const treeMaxRefs = 999;
  // A very long title would crowd every page header.
  // Each kept page read holds its whole tree, so the oldest goes once this many are being paged.
  const maxTreeReads = 16;
  const treeTitleLimit = 10_000;
  const treeEncoder = new TextEncoder();

  function clean(text, limit = 160) {
    return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit + 80)
      .replace(textPattern, '[masked]')
      .slice(0, limit);
  }

  function shadowRoot(el) {
    // Firefox exposes privileged root access on the element itself.
    return el.shadowRoot ?? el.openOrClosedShadowRoot ?? (el instanceof HTMLElement ? globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) : null);
  }

  function composedParent(node) {
    return node.assignedSlot ?? node.parentElement ?? node.parentNode?.host ?? null;
  }

  function closestComposed(el, selector) {
    for (let ancestor = el; ancestor; ancestor = composedParent(ancestor)) {
      if (ancestor.matches(selector)) return ancestor;
    }
    return null;
  }

  function containsComposed(el, hit) {
    if (el.contains(hit)) return true;
    for (let ancestor = composedParent(hit); ancestor; ancestor = composedParent(ancestor)) {
      if (el === ancestor) return true;
    }
    return false;
  }

  function* walkTree(root, includeClosed = false) {
    const stack = [[root].values()];
    while (stack.length) {
      const next = stack.at(-1).next();
      if (next.done) {
        stack.pop();
        continue;
      }
      const node = next.value;
      if (!pageNode(node)) continue;
      const shadow = elementShadow(node);
      const closed = shadow?.mode === 'closed';
      const item = { node, skipChildren: closed && !includeClosed };
      yield item;
      // A consumer can also set skipChildren to leave a subtree out after it has seen the element.
      if (item.skipChildren) continue;
      const children = composedChildren(node, shadow);
      if (children?.length) stack.push(children.values());
    }
  }

  function* readableNodes(root, closed = true) {
    for (const { node } of walkTree(root, closed)) yield node;
  }

  function composedMatches(root, selector) {
    const nodes = [...readableNodes(root)];
    const matches = new Set(root.querySelectorAll(selector));
    for (const node of nodes) {
      const shadow = elementShadow(node);
      if (!shadow) continue;
      for (const match of shadow.querySelectorAll(selector)) matches.add(match);
    }
    return nodes.filter((node) => matches.has(node));
  }

  function pageNode(node) {
    // The agent indicator must not count toward page reads, masks, or layout stability checks.
    return node && node !== globalThis.__ainsepAgentGlow?.host && node !== globalThis.__ainsepHighlight?.host
      && node !== globalThis.__ainsepPagePicker?.overlay;
  }

  function elementShadow(node) {
    return node.nodeType === 1 ? shadowRoot(node) : null;
  }

  function composedChildren(node, shadow) {
    const assigned = node.localName === 'slot' ? node.assignedNodes?.() : null;
    return assigned?.length ? assigned : (shadow ?? node).childNodes;
  }

  function displayAllowed(el, { transparent = false } = {}) {
    if (!el.isConnected || getComputedStyle(el).visibility !== 'visible') return false;
    for (let ancestor = el; ancestor; ancestor = composedParent(ancestor)) {
      const style = getComputedStyle(ancestor);
      if (ancestor.matches('[hidden], [inert], [aria-hidden="true"]') || (!transparent && style.opacity === '0') || style.display === 'none') return false;
    }
    return true;
  }

  function visible(el) {
    return displayAllowed(el) && [...el.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0);
  }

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

  function role(el) {
    return el.getAttribute('role')?.trim().split(/\s+/)[0] || ({
      A: 'link', BUTTON: 'button', SELECT: el.multiple || el.size > 1 ? 'listbox' : 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button',
      INPUT: ({ button: 'button', submit: 'button', checkbox: 'checkbox', radio: 'radio', reset: 'button', file: 'file input' })[el.type] ?? 'textbox',
    })[String(el.tagName).toUpperCase()] || (el.isContentEditable ? 'textbox' : 'control');
  }

  // Keep labels short in repeated snapshot and action receipts.
  const labelPreviewChars = 160;

  function label(el, limit = labelPreviewChars, read = false) {
    return clean(labelTextParts(el, { limit, read }) || role(el), limit);
  }

  function labelTextParts(el, { limit, read }) {
    // Keep the existing scan size for short labels and read more when comparing a longer name.
    const maxChars = Math.max(labelScanChars, limit);
    const names = (refs, allowHidden) => Array.from(refs, (reference) =>
      labelDetails(reference, { allowHidden, maxChars, read }).text).filter(Boolean).join(' ');
    return names(labelReferences(el), true)
      || el.getAttribute('aria-label')
      || names(el.labels ?? [], false)
      || fallbackLabel(el)
      || labelContent(el, { read, maxChars })
      || el.getAttribute('name');
  }

  function fallbackLabel(el) {
    return el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder');
  }

  function syntheticTargetDescription(el) {
    const manual = sensitive(el);
    // Keep a bounded, already-masked tool receipt and never copy editable control contents.
    const limit = 80;
    return { tag: el.localName, label: manual ? 'Sensitive field' : clean(labelTextParts(el, { limit, read: true }), limit) };
  }

  function labelContent(el, options) {
    return (el.isContentEditable || el instanceof HTMLSelectElement ? '' : labelDetails(el, options).text)
      // A same-origin frame has its own element classes, so instanceof would miss the caption of its buttons.
      || (el.localName === 'input' && ['submit', 'button', 'reset'].includes(el.type) ? el.value : '');
  }

  function options(el) {
    return Array.from(el.options).filter((option) => !option.disabled && !option.closest('optgroup[disabled]'));
  }

  function checkboxState(el) {
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      return el.indeterminate ? 'mixed' : el.checked;
    }
    if (!['checkbox', 'switch', 'menuitemcheckbox'].includes(role(el))) return undefined;
    const checked = el.getAttribute('aria-checked');
    if (checked === 'true') return true;
    if (checked === 'false') return false;
    return checked === 'mixed' ? 'mixed' : undefined;
  }

  function disabled(el) {
    return el.matches(':disabled') || Boolean(closestComposed(el, '[aria-disabled="true"]'));
  }

  function requiredField(el) {
    return el.required === true || el.getAttribute('aria-required') === 'true';
  }

  function submitControl(el) {
    return el.matches('button, input') && ['submit', 'image'].includes(el.type);
  }

  function cardField(el) {
    if (!el.matches('input:not([type=submit], [type=button], [type=reset]), select, textarea')) return false;
    const names = ['autocomplete', 'name', 'id', 'aria-label', 'placeholder'].map((name) => el.getAttribute(name));
    const labels = [...labelReferences(el), ...ownLabels(el)]
      .map((label) => labelDetails(label, { allowHidden: true, closed: true }).text);
    return cardPattern.test([...names, ...labels].join(' '));
  }

  function holdsCard(form) {
    return [...(form?.elements ?? [])].some(cardField);
  }

  function linkHref(el) {
    // SVG anchors expose an animated string rather than an HTML URL.
    const href = el?.href;
    return typeof href === 'string' ? href : href?.baseVal;
  }

  function svgLink(el) {
    return !(el instanceof HTMLElement) && el.localName === 'a' && Boolean(linkHref(el));
  }

  function matchesControl(el, selector) {
    // SVG links are not HTML elements, and the older xlink:href form never matches a[href].
    return el instanceof HTMLElement ? el.matches(selector) : svgLink(el);
  }

  function description(el) {
    const target = closestComposed(el, 'a, area');
    const form = el.form ?? el.closest('form');
    const submits = el.matches('button, input') && ['submit', 'image'].includes(el.type);
    const destination = linkHref(target) || (submits ? submitDestination(el, form) : '') || '';
    return {
      role: role(el),
      label: label(el),
      disabled: disabled(el),
      sensitive: sensitive(el),
      destination,
      checked: controlChecked(el),
      expanded: el.getAttribute('aria-expanded'),
      multiple: Boolean(el.multiple),
      choices: selectChoices(el),
    };
  }

  function submitDestination(el, form) {
    return el.getAttribute('formaction') ? el.formAction : form?.action;
  }

  function controlChecked(el) {
    return checkboxState(el) ?? (el instanceof HTMLInputElement && el.type === 'radio' ? el.checked : undefined);
  }

  function selectOptions(el, label) {
    const choices = options(el);
    const exact = choices.filter((option) => clean(option.label, Infinity) === label);
    // Snapshots abbreviate long labels. Keep accepting a unique abbreviated option label.
    return exact.length ? exact : choices.filter((option) => clean(option.label) === label);
  }

  function optionsByValue(el, value) {
    return options(el).filter((option) => option.value === value);
  }

  // The form tools document labels or values first, so each caller passes its own lookup order.
  function namedOptions(el, name, lookups) {
    for (const lookup of lookups) {
      const matches = lookup(el, name);
      if (matches.length) return matches;
    }
    return [];
  }

  function choiceError(el, name, count) {
    if (count) return 'matches more than one option. Use its value.';
    const known = Array.from(el.options).some((option) => option.value === name || clean(option.label, Infinity) === name);
    return known ? 'is disabled.' : 'is not an option.';
  }

  // Errors name a choice by its position so they never repeat page text.
  function chooseOptions(el, names, lookups) {
    if (!(el instanceof HTMLSelectElement)) return { error: 'Choose a dropdown or list.' };
    const chosen = new Set();
    for (const [index, name] of names.entries()) {
      const matches = namedOptions(el, name, lookups);
      if (matches.length !== 1) return { error: `Choice ${index + 1} ${choiceError(el, name, matches.length)}` };
      chosen.add(matches[0]);
    }
    if (!el.multiple && chosen.size !== 1) return { error: 'This dropdown takes exactly one option.' };
    return { chosen };
  }

  function applyChoices(el, chosen) {
    if (!el.multiple) {
      const [choice] = chosen;
      el.selectedIndex = choice.index;
      return () => el.options[el.selectedIndex] === choice;
    }
    for (const option of el.options) option.selected = chosen.has(option);
    return () => el.selectedOptions.length === chosen.size && Array.from(el.selectedOptions).every((option) => chosen.has(option));
  }

  function selectChoices(el) {
    return el instanceof HTMLSelectElement ? options(el).map((option) => [clean(option.label), option.value]) : undefined;
  }

  function actionCaption(label) {
    // Zero-width characters could otherwise split a phrase that still reads as one.
    return label.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  }

  function pays(label) {
    // Match complete phrases, so text about an unrelated action still runs normally.
    return /\b(pay now|buy now|place order|send money|(?:confirm|make|submit) (?:a )?payment|(?:confirm|complete) (?:purchase|checkout))\b/i.test(actionCaption(label));
  }

  function grantsAccess(label) {
    // A single word such as "authorize" can refer to an ordinary sign-in action.
    return /\b(grant access|authorize app)\b/i.test(actionCaption(label));
  }

  function captionDisplayed(el) {
    if (!el.isConnected || getComputedStyle(el).visibility !== 'visible') return false;
    for (let ancestor = el; ancestor; ancestor = composedParent(ancestor)) {
      const style = getComputedStyle(ancestor);
      if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
    }
    return true;
  }

  function captionPart(node) {
    const hasArea = (rect) => rect.width > 0 && rect.height > 0;
    if (node.localName === 'input' && ['submit', 'button', 'reset'].includes(node.type)) {
      if (captionDisplayed(node) && [...node.getClientRects()].some(hasArea)) return node.value;
    }
    if (node.nodeType !== 3) return '';
    const parent = composedParent(node);
    if (!parent || closestComposed(parent, privateText) || !captionDisplayed(parent)) return '';
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].some(hasArea) ? node.nodeValue : '';
  }

  // A delete control's caption starts with the word, at most after a lead such as "Yes," or "Permanently". Text that
  // only mentions deleting, and names such as delete.js, do not count.
  function saysDelete(label) {
    return /^\W*(?:(?:yes|ok|okay|confirm|permanently|bulk)\W+)*(?:delete(?![-./_]?\w)|empty (?:the )?(?:recycle )?(?:trash|bin)\b)/i
      .test(label.replace(/[\u200B-\u200D\u2060\uFEFF]/g, ''));
  }

  // Hovering, scrolling and keys other than Enter and Space leave a delete control unpressed.
  function pressesTarget() {
    return !operation.passive && (!operation.key || ['Enter', 'Space'].includes(operation.key));
  }

  // Only a button or link deletes. The control around the target decides, so a press on its icon counts too.
  function deletes(el) {
    const control = pressesTarget() && closestComposed(el, pressableControls);
    return Boolean(control) && (saysDelete(label(control)) || captionSays(control, saysDelete));
  }

  function captionSays(el, says) {
    const parts = [];
    let length = 0;
    let visited = 0;
    for (const { node } of walkTree(el, true)) {
      // A short caption identifies the control without scanning an entire large subtree.
      if (++visited > 500 || length >= 240) break;
      // Collapse whitespace first so indentation or padding cannot use up the text budget.
      const part = captionPart(node).replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/\s+/g, ' ').slice(0, 240);
      if (!part.trim()) continue;
      parts.push(part);
      length += part.length + 1;
    }
    // Text runs can split either words or their separators.
    return says(clean(parts.join(' '), 240)) || says(clean(parts.join(''), 240));
  }

  function actionTarget(el, info = description(el)) {
    // Submitting a form that holds a card field pays, whatever the button says.
    const paysCard = submitControl(el) && holdsCard(el.form ?? el.closest('form'));
    const payment = paysCard || pays(info.label) || captionSays(el, pays);
    const ordinaryAction = !payment && (grantsAccess(info.label) || captionSays(el, grantsAccess) || deletes(el));
    return {
      ...info,
      sensitive: info.sensitive && el.matches(valueFields),
      manualAction: payment || ordinaryAction,
      ordinaryAction,
    };
  }

  // The controller repeats the operation with its exact target key in `approved`.
  function approvalError({ manualAction, label, destination, ordinaryAction = false }) {
    if (!manualAction) return;
    // Only the ordinary action key can use the MCP client's approval. Payment keys still repeat as before.
    const key = JSON.stringify(ordinaryAction ? [label, destination, true] : [label, destination]);
    if (!operation.approved?.includes(key)) return approvalMarker + key;
  }

  function actionError(info, allowSensitive = false) {
    if (info.disabled) return 'The element is disabled.';
    if (info.sensitive && !allowSensitive) return 'Complete this sensitive action manually.';
    return approvalError(info);
  }

  function insideSensitive(el) {
    for (let ancestor = el; ancestor; ancestor = composedParent(ancestor)) {
      if (sensitive(ancestor)) return true;
    }
    return false;
  }

  function readableText(node) {
    const el = composedParent(node);
    if (!el || !displayAllowed(el) || closestComposed(el, privateText)) return false;
    return !insideSensitive(el) && textHasBox(node, el);
  }

  function textHasBox(node, el) {
    if ([...el.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0)) return true;
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0);
  }

  // A snapshot asks for more than the default, so the walk and the text of each node grow with it.
  function excerpt(limit = 2400, nodeChars = 280) {
    const scale = Math.ceil(limit / 2400);
    let result = '';
    let visited = 0;
    let textNodes = 0;
    for (const node of readableNodes(documentRoot)) {
      // Bound the work on pages with sparse text as well as the bytes returned in a snapshot.
      if (++visited > 200_000 * scale || result.length >= limit) break;
      if (node.nodeType !== 3) continue;
      if (++textNodes > 50_000 * scale) break;
      if (!readableText(node)) continue;
      const value = clean(node.nodeValue, nodeChars);
      result = appendExcerpt(result, value);
    }
    return clean(result, limit);
  }

  function appendExcerpt(result, value) {
    if (!value) return result;
    return result + (result ? ' ' : '') + value;
  }

  function textMatches(query, limit, root = documentRoot) {
    const matches = [];
    const seen = new Set();
    const term = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const full = () => matches.length === limit;
    const append = (value, ref) => {
      const index = value.search(term);
      if (index < 0) return false;
      const start = Math.max(0, index - 40);
      const excerpt = value.slice(start, start + 240).trim();
      if (seen.has(excerpt) || full()) return true;
      seen.add(excerpt);
      matches.push({ text: excerpt, ...(ref ? { ref } : {}) });
      return true;
    };

    const scan = { append, full, root };
    const omitted = scanRefMatches(append, full, root) || scanTextMatches(scan);
    return { matches, omitted };
  }

  function scanRefMatches(append, full, root) {
    for (const [ref, { el, signature }] of globalThis.__ainsepDocumentNodes ?? []) {
      if (!visible(el) || sensitive(el) || signature !== JSON.stringify(description(el))) continue;
      if (root !== documentRoot && !containsComposed(root, el)) continue;
      append(label(el, labelPreviewChars, true), ref);
      if (full()) return true;
    }
    return false;
  }

  // Ruby, tables and controls keep their own text. Other inline boxes continue the text around them.
  function continuesLine(el) {
    // Matches inline, inline-block, inline-flex and inline-grid, and slots or wrappers without a box of their own.
    return /^(?:inline(?!-table)|contents)/.test(getComputedStyle(el).display)
      && !el.matches('button, summary, select, option, textarea');
  }

  function textFlow(node) {
    let el = composedParent(node);
    while (el && continuesLine(el)) el = composedParent(el);
    return el;
  }

  // Collects the pieces of each line of text, however many inline elements split it, and reports each finished line.
  function textLines(report) {
    let line;
    function finish() {
      const done = line;
      line = undefined;
      if (done) report(done);
    }
    return {
      finish,
      add(node, text) {
        const flow = textFlow(node);
        if (line?.flow !== flow) finish();
        line ??= { flow, node, parts: [] };
        line.parts.push(text);
      },
      // An empty block still separates the text before and after it. An element without boxes is not rendered.
      enter(el) {
        if (line && !continuesLine(el) && el.getClientRects().length) finish();
      },
      space() {
        line?.parts.push(' ');
      },
    };
  }

  function scanTextMatches({ append, full, root }) {
    const lines = textLines(({ parts }) => {
      // Joined numbers, such as a row of page links, can read as one private number, so try each piece first.
      // Join without a space because "#<b>1</b>" reads as "#1".
      const combined = treeCompact(parts.join(''));
      if (combined.includes('[masked]')) {
        append(combined);
        return;
      }
      const found = parts.filter((part) => append(treeCompact(part)));
      if (!found.length && parts.length > 1) append(combined);
    });
    for (const node of readableNodes(root)) {
      if (node.nodeType === 3) scanTextNode(node, lines); // Text nodes have node type 3.
      else if (node.nodeType === 1) scanElement(node, lines);
      if (full()) return true;
    }
    lines.finish();
    return full();
  }

  function scanTextNode(node, lines) {
    if (readableText(node)) lines.add(node, node.nodeValue);
  }

  function scanElement(el, lines) {
    if (el.localName === 'br') lines.space();
    else lines.enter(el);
  }

  function isPointerBoundary(el, includeOpen = true) {
    const root = shadowRoot(el);
    return el.matches('iframe, frame, fencedframe, object, embed, portal, img[usemap]')
      || Boolean(root && (includeOpen || root.mode === 'closed'));
  }

  function openHit(doc, x, y) {
    return shadowHit(doc, { x, y });
  }

  function targetRoot(host, target) {
    // Only the target’s own closed roots can participate in hit testing. A different closed host still covers it.
    for (let root = target?.getRootNode?.(); root?.host; root = root.host.getRootNode()) {
      if (root.host === host) return root;
    }
  }

  function shadowHit(doc, { x, y }, target) {
    let hit = doc.elementFromPoint(x, y);
    // Cap descent for pathological nesting, as with ordinary open-root hit checks.
    for (let depth = 0; hit && depth < 80; depth++) {
      const root = targetRoot(hit, target) ?? hit.shadowRoot;
      const nested = root?.elementFromPoint?.(x, y);
      if (!nested || hit === nested || !containsComposed(hit, nested)) break;
      hit = nested;
    }
    return hit;
  }

  function rootOf(el) {
    return el.getRootNode?.() ?? document;
  }

  function hasFocus(el) {
    return rootOf(el).activeElement === el && !shadowRoot(el)?.activeElement;
  }

  // Chrome ignores focus() in a sandboxed frame that nobody has clicked. No page handler runs then, so the target still holds.
  function focusField(el, options) {
    const root = rootOf(el);
    const before = root.activeElement;
    let heard = false;
    const hear = () => { heard = true; };
    root.addEventListener('focus', hear, true);
    el.focus(options);
    root.removeEventListener('focus', hear, true);
    const refused = !heard && root.activeElement === before;
    globalThis.__ainsepRefusedFocus = refused ? { el, before } : undefined;
  }

  // Scripted input reaches its element without focus. It only has to stay where it was when focus was refused.
  function holdsInput(el) {
    if (hasFocus(el)) return true;
    const refused = globalThis.__ainsepRefusedFocus;
    return refused?.el === el && rootOf(el).activeElement === refused.before;
  }

  function deepActiveElement() {
    let el = document.activeElement;
    while (el) {
      const nested = el.shadowRoot?.activeElement;
      if (nested) {
        el = nested;
        continue;
      }
      const child = el.matches(embeddedFrame) && /** @type {HTMLIFrameElement | HTMLFrameElement} */ (el).contentDocument;
      if (!child) break;
      el = child.activeElement;
    }
    return el;
  }

  // Enter or Space presses a focused button or link. Enter in a field submits its form.
  function keyPressError(el) {
    if (keyActivates(el, operation.key)) return approvalError(actionTarget(el));
    if (operation.key === 'Enter') return formSubmitError(el);
  }

  function focusSensitive() {
    const el = deepActiveElement();
    if (!el) return { sensitive: false, editable: false };
    const error = ['Enter', 'Space'].includes(operation.key) && keyPressError(el);
    if (error) return { error };
    // An opaque frame exposes its host as the active element but cannot expose the focused control.
    if (el.matches(embeddedFrame)) {
      const view = /** @type {HTMLIFrameElement} */ (el).contentWindow;
      return { sensitive: secretField(el), editable: null, frame: { path: framePath(view) } };
    }
    return { sensitive: secretField(el), editable: writable(el) && !disabled(el) };
  }

  function sameFocusedTarget(info, signature) {
    // Opening a combobox on focus may change expanded without changing the approved target.
    return JSON.stringify({ ...info, expanded: JSON.parse(signature).expanded }) === signature;
  }

  // Native keys go wherever the browser's focus is, so only scripted keys may pass a looser focus check.
  function approvedKeyTarget(el, signature, focused = hasFocus) {
    if (!focused(el) || !el.isConnected) return false;
    const info = description(el);
    return sameFocusedTarget(info, signature) && !approvalError(actionTarget(el, info));
  }

  function viewportPart(bounds) {
    const left = Math.max(0, bounds.left);
    const top = Math.max(0, bounds.top);
    const right = Math.min(innerWidth, bounds.right);
    const bottom = Math.min(innerHeight, bounds.bottom);
    return right <= left || bottom <= top ? null : { left, top, width: right - left, height: bottom - top };
  }

  // A sticky bar or widget can cover the middle of a control and leave its sides and corners clear.
  const pointOffsets = [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5], [0.5, 0.1], [0.5, 0.9], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
  // A link rarely wraps over more lines than this, and each point costs a hit test.
  const maxTargetRects = 6;

  // The center of a wrapped link's bounding box can fall outside the link, so its line boxes are separate candidates.
  function targetPoints(el) {
    const lines = [...el.getClientRects()].slice(0, maxTargetRects);
    const parts = [el.getBoundingClientRect(), ...(lines.length > 1 ? lines : [])].map(viewportPart).filter(Boolean);
    return pointOffsets.flatMap(([across, down]) => parts.map(({ left, top, width, height }) => (
      { x: left + width * across, y: top + height * down })));
  }

  function nativeViewportUnsupported(owner, native) {
    const viewport = owner.visualViewport;
    return native && viewport && (viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop);
  }

  function descendantSensitive(hit, el) {
    for (let descendant = hit; descendant && descendant !== el; descendant = composedParent(descendant)) {
      if (secretField(descendant)) return true;
    }
    return false;
  }

  function anotherInteractiveTarget(hit, el) {
    const interactive = closestComposed(hit, pointerControls);
    return (interactive && interactive !== el) || (el instanceof HTMLLabelElement && el.control);
  }

  function hitError(hit, el, { target, native, forAct, clickGesture }) {
    if (target !== el) return;
    if (native && !forAct) {
      if (isPointerBoundary(hit)) return 'The pointer would enter a frame or control without a verified target.';
      if (descendantSensitive(hit, el)) return 'The pointer would enter a sensitive control.';
    }
    if (clickGesture && anotherInteractiveTarget(hit, el)) {
      return 'The pointer would activate a different control. Select that control from the snapshot.';
    }
  }

  function transformedFrame(target, owner, native) {
    // Frame rectangles only map to viewport coordinates when their ancestors preserve scale and orientation.
    for (let ancestor = target; native && ancestor; ancestor = composedParent(ancestor)) {
      const style = owner.parent.getComputedStyle(ancestor);
      if (['transform', 'rotate', 'scale', 'translate', 'offsetPath'].some((key) => style[key] && style[key] !== 'none')
        || (style.zoom && !['1', 'normal'].includes(style.zoom))) return true;
    }
    return false;
  }

  function hitAtPoint(target, owner, { x, y, native, labels }) {
    if (nativeViewportUnsupported(owner, native)) return null;
    const hit = shadowHit(owner.document, { x, y }, target);
    if (!hit) return null;
    // Another control inside the label is the closest control there, so only the label's own area counts.
    return containsComposed(target, hit) || labels.includes(closestComposed(hit, pointerControls)) ? hit : null;
  }

  // A styled label often covers its native checkbox or radio, and pressing it operates that control.
  function coveringLabels(el, forAct) {
    return forAct && !operation.drop ? [...(el.labels ?? [])] : [];
  }

  /** @typedef {{clickGesture?: boolean, frameLocal?: boolean, native?: boolean, forAct?: boolean}} HitOptions */

  function hitPoint(el, /** @type {HitOptions} */ options) {
    const labels = coveringLabels(el, options.forAct);
    let failure = null;
    for (const local of [el, ...labels].flatMap(targetPoints)) {
      const found = checkPoint(el, { ...options, labels, local });
      if (found && !found.error) return found;
      failure ??= found;
    }
    return failure;
  }

  // Scroll again only when a fixed or sticky cover hides every point at the first position.
  function revealedPoint(el, blocks, /** @type {HitOptions} */ options) {
    let failure = null;
    for (const block of blocks) {
      el.scrollIntoView({ block, inline: 'nearest', behavior: 'instant' });
      const found = hitPoint(el, options);
      if (found && !found.error) return found;
      failure ??= found;
    }
    return failure;
  }

  function checkPoint(el, /** @type {HitOptions & {labels: Element[], local: {x: number, y: number}}} */ { clickGesture, frameLocal, native, forAct, labels, local }) {
    let { x, y } = local;
    let covering = labels;
    let target = el;
    /** @type {Window} */
    let owner = window;
    while (true) {
      const hit = hitAtPoint(target, owner, { x, y, native, labels: covering });
      if (!hit) return null;
      const error = hitError(hit, el, { target, native, forAct, clickGesture });
      if (error) return { error };
      if (frameLocal || owner === owner.top) return { x, y, local };
      target = owner.frameElement;
      if (!target || transformedFrame(target, owner, native)) return null;
      const frame = target.getBoundingClientRect();
      const style = owner.parent.getComputedStyle(target);
      x += frame.left + target.clientLeft + (parseFloat(style.paddingLeft) || 0);
      y += frame.top + target.clientTop + (parseFloat(style.paddingTop) || 0);
      owner = owner.parent;
      // Labels belong to the control's own document.
      covering = [];
    }
  }

  function findText() {
    if (operation.kind === 'wait-probe' && operation.ref) return waitForRef();
    if (operation.embedded && undisplayedFrame()) return { matched: false, omitted: false };
    const query = String(operation.query ?? '').trim().replace(/\s+/g, ' ');
    if (!query) return { error: 'Provide a literal search term.' };
    const result = textMatches(query, operation.kind === 'wait-probe' ? 1 : 10);
    if (operation.kind === 'wait-probe') return { matched: result.matches.length > 0, omitted: !result.matches.length && result.omitted };
    return { title: clean(document.title), ...result };
  }

  // Text in a collapsed or hidden frame is not on the page. Only a same-origin frame can read its owner's style.
  function undisplayedFrame() {
    if (!window.innerWidth || !window.innerHeight) return true;
    /** @type {Window} */
    let view = window;
    for (; view.frameElement; view = view.parent) {
      if (!visible(view.frameElement)) return true;
    }
    return false;
  }

  const searchSynonyms = [
    ['sign in', 'log in', 'login', 'logon'],
    ['sign up', 'register', 'create account'],
    ['checkout', 'check out', 'purchase', 'buy'],
    ['search', 'look up', 'find'],
    ['delete', 'remove', 'discard'],
    ['add', 'new', 'create'],
    ['email', 'e mail', 'mail'],
    ['textbox', 'field', 'input', 'text box'],
    ['combobox', 'dropdown', 'drop down', 'selector'],
    ['checkbox', 'check box', 'tick box'],
  ];
  const searchFiller = new Set(['the', 'a', 'an', 'to', 'for', 'in', 'on', 'with', 'of', 'and', 'please', 'click']);
  // One more than a reply holds, so the caller can tell that another reply follows.
  const searchResults = 51;
  // Show a little text before the hit so a pattern match reads in context.
  const patternLeadChars = 40;
  // Keep each pattern excerpt and its context short so a reply full of matches stays readable.
  const patternExcerptChars = 240;
  const patternContextChars = 240;
  // Three named ancestors plus a nearby heading identify where a match lives.
  const patternContextParts = 3;

  function searchWords(value) {
    // Use Unicode letters and numbers so punctuation and word boundaries work across scripts.
    return clean(value).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  }

  function searchPhrase(value) {
    let phrase = ' ' + searchWords(value).join(' ') + ' ';
    for (const [canonical, ...aliases] of searchSynonyms) {
      for (const alias of aliases) phrase = phrase.replaceAll(' ' + alias + ' ', ' ' + canonical + ' ');
    }
    return phrase.trim();
  }

  function nearbyText(el) {
    const section = closestComposed(el, 'fieldset, section, article, form, [role=group], li, tr');
    const heading = section?.querySelector('legend, h1, h2, h3, h4, h5, h6, th');
    const near = el.previousElementSibling === heading ? null : el.previousElementSibling;
    const parts = [section?.getAttribute('aria-label'), heading && labelText(heading), near && labelText(near)];
    return clean(parts.filter(Boolean).join(' '));
  }

  function searchScore(terms, phrase, facets) {
    let score = 0;
    for (const term of terms) {
      const weight = Math.max(...facets.map(({ words, weight }) => words.has(term) ? weight : 0));
      if (!weight) return 0;
      score += weight;
    }
    // Exact short names outrank matches assembled from a role and nearby text.
    return score + (facets[0].phrase === phrase ? 10 : 0);
  }

  function rankedCandidate(el, query) {
    if (!matchesControl(el, treeActionable) || !visible(el) || sensitive(el)) return undefined;
    const role = treeRole(el);
    const name = clean(treeName(el, treeContentRoles.has(role)).text);
    const context = nearbyText(el);
    // Names and associated labels are stronger evidence than placeholder, role or surrounding copy.
    const facets = [[name, 6], [label(el), 6], [el.getAttribute('placeholder'), 4], [role, 4], [context, 2]]
      .map(([value, weight]) => {
        const phrase = searchPhrase(value);
        return { phrase, words: new Set(phrase.split(' ')), weight: Number(weight) };
      });
    const score = searchScore(query.terms, query.phrase, facets);
    return score ? { el, score, role, name, context } : undefined;
  }

  function rankFind() {
    const root = operation.ref ? globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el : documentRoot;
    if (!root?.isConnected) return { error: 'The search reference is no longer available.' };
    // An imperative opener describes the search action, except when the query is just that word.
    const query = operation.query.replace(/^(?:find|locate|show me)\s+/iu, '');
    const phrase = searchPhrase(query);
    const terms = [...new Set(phrase.split(' ').filter((word) => word && !searchFiller.has(word)))];
    const matches = [];
    for (const node of readableNodes(root)) {
      if (!terms.length) break;
      const match = rankedCandidate(node, { phrase, terms });
      if (match) matches.push(match);
    }
    matches.sort((a, b) => b.score - a.score);
    const limit = operation.limit ?? searchResults;
    const refAt = searchRefs();
    const ranked = matches.slice(0, limit).map(({ el, ...candidate }, index) => ({
      ...candidate,
      ref: stableRef(el, refAt(index)),
      text: candidate.name,
      label: candidate.name,
    }));
    const literal = textMatches(query.trim(), Infinity, root);
    const names = new Set(ranked.map(({ text }) => text));
    const text = literal.matches.filter((match) => !names.has(match.text)).map(({ text }) => ({ text, score: 0 }));
    return { title: clean(document.title), matches: [...ranked, ...text].slice(0, limit), omitted: literal.omitted };
  }

  // A reference ends in at most three digits, so a long result list takes a new prefix after every 999 matches.
  function searchRefs() {
    const ids = [operation.snapshotId ?? searchReferenceId()];
    return (index) => `${(ids[Math.floor(index / 999)] ??= searchReferenceId())}:${(index % 999) + 1}`;
  }

  function patternFind() {
    const root = operation.ref ? globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el : documentRoot;
    if (!root?.isConnected) return { error: 'The search reference is no longer available.' };
    let term;
    try {
      // Match literal search with Unicode-aware, case-insensitive matching.
      term = new RegExp(operation.pattern, 'iu');
    } catch {
      // The protocol validates first, but a direct page call must still fail safely.
      return { error: 'Invalid search pattern.' };
    }
    const refAt = searchRefs();
    return {
      title: clean(document.title),
      omitted: false,
      matches: patternMatches(term, root).map(({ el, ...match }, index) => ({
        ...match,
        ...(el && { ref: stableRef(el, refAt(index)) }),
      })),
    };
  }

  function patternMatches(term, root) {
    const scan = { term, found: [], named: [], lines: textLines((line) => patternLine(line, scan)) };
    const limit = operation.limit ?? searchResults;
    for (const node of readableNodes(root)) {
      if (scan.found.length >= limit) break;
      if (node.nodeType === 3) patternText(node, scan); // Text nodes have node type 3.
      else if (node.nodeType === 1) patternElement(node, scan);
    }
    scan.lines.finish();
    return scan.found.slice(0, limit);
  }

  function patternText(node, scan) {
    if (readableText(node)) scan.lines.add(node, node.nodeValue);
  }

  function patternLine({ node, parts }, scan) {
    // Compact the whole line so a private number split across inline elements is masked as a whole.
    const text = treeCompact(parts.join(''));
    const excerpt = text && matchExcerpt(text, scan.term);
    // A matching heading, link or button already reports the text it is named by.
    const reported = scan.named.some(({ el, name }) => name.includes(text) && containsComposed(el, node));
    if (!excerpt || reported) return;
    const parent = composedParent(node);
    scan.found.push({ text: excerpt, context: patternContext(parent, parent) });
  }

  function patternElement(el, scan) {
    if (el.localName === 'br') scan.lines.finish();
    else scan.lines.enter(el);
    const role = treeRole(el);
    const name = treeCompact(treeName(el, treeContentRoles.has(role)).text);
    if (!name || !scan.term.test(name)) return;
    const parent = composedParent(el);
    if (!displayAllowed(el) || sensitive(el) || closestComposed(parent, privateText)) return;
    scan.named.push({ el, name });
    const shown = name.slice(0, patternExcerptChars);
    const actionable = (el.matches(treeActionable) || svgLink(el)) && visible(el);
    scan.found.push({ role, name: shown, label: shown, context: patternContext(el, parent), ...(actionable && { el }) });
  }

  function matchExcerpt(value, term) {
    const index = value.search(term);
    if (index < 0) return undefined;
    const start = Math.max(0, index - patternLeadChars);
    return value.slice(start, start + patternExcerptChars).trim();
  }

  function patternContext(el, nearest) {
    const parts = [];
    for (let ancestor = nearest; ancestor?.nodeType === 1; ancestor = composedParent(ancestor)) {
      const role = treeRole(ancestor);
      if (!treeQuiet.has(role)) {
        const name = treeCompact(treeName(ancestor, treeContentRoles.has(role)).text);
        if (name) parts.unshift(`${role} ${name}`);
      }
      if (parts.length === patternContextParts) break;
    }
    const nearby = nearbyText(el);
    if (nearby) parts.push(nearby);
    return clean(parts.join(' > '), patternContextChars);
  }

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

  function searchReferenceId() {
    // getRandomValues works in HTTP documents. Four 32-bit words form the 128-bit reference prefix.
    const words = crypto.getRandomValues(new Uint32Array(4));
    // Render each word as eight hex digits so the same ref format works for per-frame results.
    const [a, b, c, d] = Array.from(words, (word) => word.toString(16).padStart(8, '0'));
    return `${a}-${b.slice(0, 4)}-${b.slice(4)}-${c.slice(0, 4)}-${c.slice(4)}${d}`;
  }

  // Keep a single live reference per element. A detached node may already have been pruned from the registry.
  function existingRef(el) {
    const ref = globalThis.__ainsepStableRefs?.get(el);
    if (globalThis.__ainsepDocumentNodes.get(ref)?.el === el) return ref;
  }

  function stableRef(el, proposed) {
    globalThis.__ainsepDocumentNodes ??= new Map();
    globalThis.__ainsepStableRefs ??= new WeakMap();
    const ref = existingRef(el) ?? proposed;
    globalThis.__ainsepStableRefs.set(el, ref);
    globalThis.__ainsepDocumentNodes.set(ref, { el, signature: JSON.stringify(description(el)), stable: true });
    return ref;
  }

  function waitForRef() {
    const reference = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!reference) return { error: 'This reference is no longer available. Take a fresh snapshot.' };
    const matched = visible(reference.el);
    if (matched && !reference.stable && reference.signature !== JSON.stringify(description(reference.el))) {
      return { error: 'The target changed. Take a fresh snapshot.' };
    }
    return { matched, omitted: false };
  }

  function extract() {
    const { root, error } = extractionRoot();
    return error ? { error } : extractFields(root);
  }

  /** @returns {{ root?: Element, error?: string }} */
  function extractionRoot() {
    if (!operation.ref) return { root: documentRoot };
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!entry?.el || !visible(entry.el) || entry.signature !== JSON.stringify(description(entry.el))) {
      return { error: 'The extraction target changed. Take a fresh snapshot.' };
    }
    const root = entry.el;
    if (sensitive(root) || closestComposed(root, privateText)) return { error: 'This element requires manual inspection.' };
    return { root };
  }

  function extractFields(root) {
    const lists = operation.fields.filter(({ kind }) => kind === 'records').length;
    const budgets = {
      // The reply carries a result twice, so keep both copies of all fields well inside the message limit.
      records: Math.floor(48_000 / lists),
      // Share a second budget across all other requested fields.
      other: Math.floor(32_000 / (operation.fields.length - lists)),
    };
    const results = [];
    const omitted = [];
    const omissions = {};
    for (const request of operation.fields) {
      const { name } = request;
      const read = extractRequest(root, request, budgets);
      if (read.error) return { error: `${name}: ${read.error}` };
      if (read.limited) omitted.push(name);
      if (read.omissions) omissions[name] = read.omissions;
      results.push([name, read.value]);
    }
    const reported = lists || Object.keys(omissions).length;
    return { fields: Object.fromEntries(results), omitted, ...(reported && { omissions }) };
  }

  /** @returns {{ value?: any, limited?: boolean, omissions?: object[], error?: string }} */
  function extractRequest(root, request, budgets) {
    const { kind } = request;
    // Snapshots cut the title to the same length.
    if (kind === 'title') return { value: clean(document.title, 160) };
    const matches = phraseMatcher(request);
    const encoder = new TextEncoder();
    // Records skip to their start position before they are read.
    if (kind === 'records') return extractRecords(root, request, extractionField(encoder, budgets.records));
    const field = extractionField(encoder, budgets.other, request.start);
    if (kind === 'text') extractText(root, field, matches);
    else extractElements(root, kind, { field, matches });
    const omissions = field.omissions();
    return {
      value: kind === 'text' ? field.parts.join(' ') : field.parts,
      limited: omissions.length > 0,
      ...(omissions.length && { omissions }),
    };
  }

  function phraseMatcher({ match }) {
    // Compare text the way it reads, with each whitespace run as one space.
    const query = match?.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    return (value) => !query || value.toLocaleLowerCase().includes(query);
  }

  /** @returns {{ value?: any, limited?: boolean, omissions?: object[], error?: string }} */
  function extractRecords(root, request, field) {
    const { item, columns, start = 0 } = request;
    const { scan, items, error } = recordItems(root, request);
    if (error) return { error };
    for (const el of items.slice(start)) {
      if (!field.add(readRecord(el, item, columns))) break;
    }
    const left = Math.max(items.length - start - field.parts.length, 0);
    const omissions = [
      ...regionOmissions(scan),
      ...columnOmissions(field.parts),
      ...(left ? [{ reason: 'limit', count: left, next: start + field.parts.length }] : []),
    ];
    return { value: field.parts.map(({ values }) => values), limited: left > 0, omissions };
  }

  /** @returns {{ section?: Element, scan?: any, items?: Element[], error?: string }} */
  function recordItems(root, request) {
    const { item, within, columns, match } = request;
    if (![item, within, ...columns.map(({ selector }) => selector)].every(validSelector)) return { error: 'Invalid CSS selector.' };
    const sections = within ? scanRecords(root, within).shown : [root];
    if (sections.length !== 1) {
      return { error: `The within selector matched ${sections.length} visible elements. Choose one section.` };
    }
    const [section] = sections;
    const scan = scanRecords(section, item);
    const matches = phraseMatcher(request);
    const items = match ? scan.shown.filter((el) => matches(recordContent(el).text)) : scan.shown;
    return { section, scan, items };
  }

  // A list can load more rows as it scrolls, or keep only the visible ones on the page. Read it one step at a time.
  // The controller asks for each step, so a stopped task ends the scrolling at once.
  async function collectStart() {
    const { root, error } = extractionRoot();
    if (error) return { error };
    const list = recordItems(root, operation.field);
    if (list.error) return { error: list.error };
    const area = listArea(list);
    if (!area) return { error: 'This document has no scrollable area.' };
    globalThis.__ainsepCollection = {
      root, area, top: area.scrollTop, scan: list.scan, counts: new Map(), problems: [], empty: 0,
    };
    if (area.scrollTop) await scrollList(area, -area.scrollTop);
    return { ready: true };
  }

  /** @param {{ section?: Element, scan?: { shown: Element[] } }} list */
  function listArea({ section, scan }) {
    const area = findScrollableArea(scan.shown[0] ?? section, false);
    // The viewport takes over the body's scrolling, unless the root element has its own.
    const viewport = !area || (area === document.body && getComputedStyle(document.documentElement).overflowY === 'visible');
    return viewport ? document.scrollingElement : area;
  }

  /** @returns {Promise<{ records?: object[], more?: boolean, moved?: boolean, hidden?: boolean, error?: string }>} */
  async function collectStep() {
    const state = globalThis.__ainsepCollection;
    if (!state) return { error: 'The list is no longer being read. Start again.' };
    const list = recordItems(state.root, operation.field);
    if (list.error) return { error: list.error };
    state.scan = list.scan;
    // An app can replace the whole list while it loads.
    if (!state.area.isConnected) state.area = listArea(list);
    const { records, more, awaited } = unseenRecords(list.items, state);
    if (awaited) await pageChanged(1000, () => true); // The same patience as at the end of the list.
    const moved = !more && await scrollList(state.area, state.area.clientHeight * listOverlap);
    return { records, more, moved, hidden: document.hidden };
  }

  // Overlap neighboring steps so that a list that keeps only its visible rows never skips one.
  const listOverlap = 0.8;

  function unseenRecords(items, state) {
    const { item, columns } = operation.field;
    const onPage = new Map();
    const records = [];
    let size = 0;
    let empty = 0;
    for (const el of items) {
      const { values, problems } = readRecord(el, item, columns);
      const key = JSON.stringify(values);
      if (Object.values(values).every((value) => value === null)) empty += 1;
      else if (!countedBefore(key, onPage, state.counts)) {
        size += key.length;
        // Keep one reply between the page and the extension at a moderate size, with at least one record.
        if (records.length && size > 48_000) return { records, more: true };
        state.counts.set(key, onPage.get(key));
        state.problems.push({ problems });
        records.push(values);
      }
    }
    const awaited = awaitedRows(empty, state);
    return { records, more: awaited, awaited };
  }

  // Rows leave and return as a list scrolls. Equal records are separate only if the page shows them together.
  function countedBefore(key, onPage, counts) {
    const count = (onPage.get(key) ?? 0) + 1;
    onPage.set(key, count);
    return count <= (counts.get(key) ?? 0);
  }

  // Placeholder rows fill in a moment later, while a header row stays empty. Wait once for each new group.
  function awaitedRows(empty, state) {
    const added = empty > state.empty;
    state.empty = empty;
    return added;
  }

  async function scrollList(area, top) {
    const { scrollTop, scrollHeight } = area;
    area.scrollBy({ top, behavior: 'instant' });
    // Browsers send no scroll events in a background tab, and many lists need them to show their next rows.
    if (document.hidden) (area === document.scrollingElement ? document : area).dispatchEvent(new Event('scroll'));
    const moved = area.scrollTop !== scrollTop;
    // At the end, more rows can take a while to arrive. Between steps, the page needs only a moment to draw.
    await pageChanged(moved ? 60 : 1000, () => moved || area.scrollHeight > scrollHeight);
    return moved || area.scrollHeight > scrollHeight;
  }

  // Waits up to the given time for a change that counts, and then until the page is still.
  function pageChanged(patience, counts) {
    return new Promise((/** @type {(value?: any) => void} */ resolve) => {
      const finish = () => {
        observer.disconnect();
        clearTimeout(timer);
        clearTimeout(last);
        resolve();
      };
      const observer = new MutationObserver(() => {
        if (!counts()) return;
        clearTimeout(timer);
        timer = setTimeout(finish, 60); // Long enough for a list that draws its rows in several parts.
      });
      observer.observe(document, { childList: true, subtree: true, characterData: true });
      let timer = setTimeout(finish, patience);
      const last = setTimeout(finish, patience + 300); // An animated page never becomes still.
    });
  }

  function collectStop() {
    const state = globalThis.__ainsepCollection;
    if (!state) return { omissions: [] };
    delete globalThis.__ainsepCollection;
    state.area.scrollTo({ top: state.top, behavior: 'instant' });
    const { scan, empty, problems } = state;
    return { omissions: [...regionOmissions(scan), ...(empty ? [{ reason: 'empty', count: empty }] : []), ...columnOmissions(problems)] };
  }

  function validSelector(selector) {
    try {
      if (selector) document.createDocumentFragment().querySelector(selector);
      return true;
    } catch {
      return false;
    }
  }

  // Walk the composed tree because lists built from web components keep their items in shadow roots.
  function scanRecords(root, selector) {
    const scan = { shown: [], hidden: 0, frames: 0 };
    for (const node of readableNodes(root)) {
      if (node.nodeType === 1) scanRecordElement(node, { item: node.matches(selector), scan });
    }
    return scan;
  }

  function scanRecordElement(el, { item, scan }) {
    if (el.matches(embeddedFrame) && recordShown(el)) scan.frames += 1;
    if (!item) return;
    if (recordShown(el)) scan.shown.push(el);
    else scan.hidden += 1;
  }

  // Rows laid out with display: contents show their cells but have no box of their own.
  function recordShown(el) {
    return visible(el) || (getComputedStyle(el).display === 'contents' && displayAllowed(el));
  }

  function regionOmissions({ hidden, frames }) {
    return Object.entries({ hidden, 'embedded-frame': frames })
      .filter(([, count]) => count)
      .map(([reason, count]) => ({ reason, count }));
  }

  // Group equal problems so one column that fails in every record takes one entry.
  function columnOmissions(records) {
    const groups = new Map();
    for (const [index, { problems }] of records.entries()) {
      for (const problem of problems) {
        const key = JSON.stringify(problem);
        const group = groups.get(key) ?? { ...problem, records: [] };
        group.records.push(index);
        groups.set(key, group);
      }
    }
    return [...groups.values()];
  }

  function readRecord(el, item, columns) {
    const values = {};
    const problems = [];
    for (const column of columns) {
      const { name, selector } = column;
      const found = selector ? composedMatches(el, selector) : [el];
      // Keep the order in which the page shows the elements, also across shadow roots.
      // A record inside this one is returned on its own, so its values do not belong here.
      const own = found.filter((node) => closestComposed(node, item) === el);
      const { value = null, ...problem } = readColumn(own, column);
      values[name] = value;
      if (problem.reason) problems.push({ column: name, ...problem });
    }
    return { values, problems };
  }

  /** @returns {{ value?: any, reason?: string, text?: string }} */
  function readColumn(found, column) {
    const { type = 'text' } = column;
    const [el, ...others] = found.filter(recordShown);
    if (!el) return found.length ? { reason: 'hidden' } : missingColumn(column);
    const { text, withheld } = recordContent(el);
    if (withheld) return { value: type === 'text' ? recordText(text) : undefined, reason: 'sensitive' };
    return typedValue({ el, text }, column, others.length > 0);
  }

  function typedValue({ el, text }, column, several) {
    const { type = 'text' } = column;
    const value = recordTypes[type]({ el, text });
    // Return a short sample of the text that did not convert so the caller can interpret it.
    if (value === undefined) return text ? { reason: 'type', text: text.slice(0, 160) } : missingColumn(column);
    if (several) return { value, reason: 'first-of-several' };
    return { value, reason: type === 'text' && value.length < text.length ? 'truncated' : undefined };
  }

  function missingColumn({ optional }) {
    return optional ? {} : { reason: 'missing' };
  }

  // One long value must not use the space for all other records.
  function recordText(text) {
    return text.slice(0, treeTextLimit) || undefined;
  }

  const recordTypes = {
    text: ({ text }) => recordText(text),
    number: ({ text }) => recordNumber(text),
    boolean: ({ el, text }) => controlChecked(el) ?? recordBoolean(text),
    date: ({ el, text }) => recordDate(el.getAttribute('datetime') ?? text),
    link: ({ el }) => linkHref(closestComposed(el, 'a[href], area[href]')),
  };

  function recordNumber(text) {
    // Allow a currency symbol or three-letter code, a sign, comma thousands groups, a decimal point and a percent sign.
    const parts = /^(?:[A-Z]{3}\s*)?([-+\u2212]?)\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(?:%|[A-Z]{3})?$/.exec(text.replace(/\p{Sc}/gu, '').trim());
    if (!parts) return undefined;
    const [, sign, whole, fraction = ''] = parts;
    // A point before exactly three digits can separate thousands, as in 1.234, so report the text instead of guessing.
    if (/^[1-9]\d{0,2}$/.test(whole) && fraction.length === 4) return undefined;
    const value = Number(whole.replaceAll(',', '') + fraction);
    return sign && sign !== '+' ? -value : value;
  }

  function recordBoolean(text) {
    if (/^(?:true|yes)$/i.test(text)) return true; // Accept only whole words so a sentence is not a value.
    if (/^(?:false|no)$/i.test(text)) return false; // Any other text is reported instead of guessed.
    return undefined;
  }

  function recordDate(text) {
    // Accept an ISO date with an optional time and zone. Other formats can swap the day and month.
    const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[-+]\d{2}:?\d{2})?)?$/.exec(text.trim());
    return iso && !Number.isNaN(Date.parse(iso[1])) ? iso[0] : undefined;
  }

  function recordContent(el) {
    if (insideSensitive(el)) return { text: '', withheld: true };
    if (el.isContentEditable || el.matches('input, textarea, select, progress, meter')) return recordReading(treeValue(el));
    const { texts, hidden } = recordLines(el);
    // Read all lines together so a private number that continues on another line is masked as a whole.
    const { text, withheld } = recordReading(texts.join(' '));
    // Icons and rating widgets carry their meaning in an accessible name.
    return { text: text || treeCompact(treeName(el, false).text), withheld: withheld || hidden };
  }

  function recordLines(root) {
    const texts = [];
    const lines = textLines(({ parts }) => texts.push(parts.join('')));
    let hidden = false;
    for (const node of readableNodes(root)) {
      if (node.nodeType === 1) {
        scanElement(node, lines);
        hidden ||= sensitive(node) && displayAllowed(node);
      } else if (node.nodeType === textNode && readableText(node)) lines.add(node, node.nodeValue); // Text nodes have node type 3.
    }
    lines.finish();
    return { texts, hidden };
  }

  function recordReading(raw) {
    const text = treeCompact(raw);
    return { text, withheld: text.includes('[masked]') };
  }

  function extractionField(encoder, budget, start = 0) {
    let consumed = 0;
    let seen = 0;
    const field = { parts: [], left: 0, cut: 0, add, omissions };
    function add(part, cut = false) {
      if (seen++ < start) return true;
      const bytes = encoder.encode(JSON.stringify(part)).length + 1;
      // The first part is always taken, so a continued read advances. After one part waits, the rest wait in order.
      if (field.left || (field.parts.length && consumed + bytes > budget)) {
        field.left += 1;
        return false;
      }
      consumed += bytes;
      field.parts.push(part);
      field.cut += Number(cut);
      return true;
    }
    function omissions() {
      return [
        ...(field.cut ? [{ reason: 'truncated', count: field.cut }] : []),
        ...(field.left ? [{ reason: 'limit', count: field.left, next: start + field.parts.length }] : []),
      ];
    }
    return field;
  }

  function extractText(root, field, matches) {
    const lines = textLines(({ parts }) => extractTextParts(parts, field, matches));
    for (const node of readableNodes(root)) {
      if (node.nodeType === 1) scanElement(node, lines);
      else if (node.nodeType === textNode && readableText(node)) lines.add(node, node.nodeValue);
    }
    lines.finish();
  }

  // Long text is returned in parts so a later read can continue it. Cut between words where possible,
  // because the parts are joined with a space.
  const extractedChunk = /[\s\S]{1,4000}(?!\S)|[\s\S]{1,4000}/g;
  const textNode = 3; // A text node carries rendered text in nodeValue rather than child elements.

  function extractTextParts(parts, field, matches) {
    const combined = treeCompact(parts.join(''));
    const eligible = combined.includes('[masked]') ? [combined] : parts;
    for (const part of eligible) {
      const text = clean(part, Infinity);
      if (text && matches(text)) {
        for (const chunk of text.match(extractedChunk)) field.add(chunk.trim());
      }
    }
  }

  function extractElements(root, kind, context) {
    for (const node of readableNodes(root)) {
      if (node.nodeType === 1 && extractElement(node, kind, context) === 'stop') break;
    }
  }

  function extractElement(node, kind, context) {
    if (kind === 'headings' && node.matches('h1, h2, h3, h4, h5, h6, [role=heading]')) return extractHeading(node, context);
    if (kind === 'links' && node.matches('a[href], area[href]')) return extractLink(node, context);
    if (kind === 'table' && node.localName === 'table') return extractTable(node, context);
  }

  // Extraction reads names and cells in full.
  const fullLabel = { maxChars: Infinity };

  function fullName(node, fallback) {
    const named = node.getAttribute('aria-label') || labelReferences(node).map((el) => readLabel(el, fullLabel)).join(' ');
    return extractedPart(named || (fallback ? readLabel(fallback, fullLabel) : ''));
  }

  // One string stops at the length where a tree read cuts one node. A scoped text read returns the rest.
  function extractedPart(raw) {
    const text = clean(raw, Infinity);
    return { text: text.slice(0, treeTextLimit), cut: text.length > treeTextLimit };
  }

  function extractHeading(node, { field, matches }) {
    if (!visible(node) || sensitive(node)) return;
    const { text, cut } = fullName(node, node);
    const level = headingLevel(node);
    if (text && matches(text)) field.add({ text, ...(level && { level }) }, cut);
  }

  function headingLevel(node) {
    const level = Number(node.getAttribute('aria-level') ?? node.localName.slice(1));
    return level >= 1 && level <= 6 && Number.isInteger(level) ? level : undefined;
  }

  function safeExtractedPath(url) {
    return url.origin === location.origin && !url.username && !url.password && ['http:', 'https:'].includes(url.protocol)
      && !url.pathname.startsWith('//') && clean(url.pathname, Infinity) === url.pathname;
  }

  function extractLink(node, { field, matches }) {
    if (!visible(node) || sensitive(node) || !URL.canParse(linkHref(node), location.href)) return;
    const url = new URL(linkHref(node), location.href);
    const { text, cut } = extractedPart(label(node, Infinity, true));
    if (safeExtractedPath(url) && matches(text)) field.add({ text, path: url.pathname }, cut);
  }

  function extractTable(node, { field, matches }) {
    if (!visible(node) || sensitive(node) || !matches(fullName(node, node.caption).text)) return;
    extractRows(node, field);
    return 'stop';
  }

  function extractRows(node, field) {
    for (const row of Array.prototype.slice.call(node.rows).filter((candidate) => visible(candidate))) {
      const cells = Array.prototype.slice.call(row.cells).filter((cell) => visible(cell))
        .map((cell) => extractedPart(sensitive(cell) ? '' : readLabel(cell, fullLabel)));
      field.add(cells.map(({ text }) => text), cells.some(({ cut }) => cut));
    }
  }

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

  const consentMarker = '[data-consent], [data-cookie-banner], [id*=cookie-banner i], [id*=consent i], [class*=cookie-banner i]';
  const dismissModal = 'dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]';
  const dismissControl = 'button, a[href], [role=button], input[type=button], input[type=submit], [role=switch], [role=checkbox], input[type=checkbox]';

  function isOverlay(el) {
    if (!visible(el) || el === documentRoot) return false;
    if (el.matches(`${dismissModal}, ${consentMarker}`)) return true;
    if (getComputedStyle(el).position !== 'fixed') return false;
    const { width, height } = el.getBoundingClientRect();
    // Exclude thin fixed bars and small floating controls that do not form an overlay.
    return width >= Math.min(220, innerWidth / 2) && height >= 48;
  }

  function normalizedPhrase(value) {
    // Trim UI punctuation and fold Unicode compatibility forms used in localized button captions.
    return value.normalize('NFKC').toLocaleLowerCase().replace(/[!！.。:：]+$/u, '').trim();
  }

  function overlayKind(el) {
    return el.matches(consentMarker) || mentions(el, operation.phrases.cookie) ? 'cookies' : 'overlay';
  }

  function mentions(el, words) {
    const text = normalizedPhrase(recordContent(el).text);
    return words.some((word) => text.includes(word));
  }

  function overlayWithin(el, target) {
    if (!target) return true;
    return containsComposed(el, target) || containsComposed(target, el);
  }

  function dismissCandidate(node, target) {
    if (node.nodeType !== 1 || !overlayWithin(node, target) || !isOverlay(node)) return;
    const kind = overlayKind(node);
    if (operation.dismissKind !== 'auto' && operation.dismissKind !== kind) return;
    const choice = operation.choice ?? (kind === 'cookies' ? 'decline' : 'close');
    const result = dismissTarget(node, { kind, choice, target });
    const ready = result.control && (target || dismissalInView(result.control));
    return { node, kind, choice, ready: Boolean(ready), ...result };
  }

  function dismissalInView({ target, type }) {
    if (type === 'escape') return true;
    // Prefer a control that can be hit now. The checked action still tries to reveal a fallback.
    return Boolean(hitPoint(target, { frameLocal: true, forAct: true }));
  }

  function preferredDismissal(found, candidate) {
    if (!candidate) return found;
    if (!found) return candidate;
    if (!candidate.control) return found;
    if (!found.control) return candidate;
    if (candidate.ready !== found.ready) return candidate.ready ? candidate : found;
    return candidate.kind === 'cookies' && found.kind !== 'cookies' ? candidate : found;
  }

  function dismissScan() {
    const target = operation.ref && globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el;
    if (operation.ref && !target?.isConnected) return { error: 'The dismissal reference is no longer on the page.' };
    let found;
    for (const node of readableNodes(documentRoot)) {
      found = preferredDismissal(found, dismissCandidate(node, target));
      if (found?.ready && found.kind === 'cookies') break;
    }
    return dismissalScanReceipt(found);
  }

  function dismissalScanReceipt(found) {
    if (!found) return { found: false };
    const { node, control, kind, choice, leftOn } = found;
    return { found: true, kind, choice, overlay: stableRef(node, operation.overlayRef), control: control && dismissRef(control), ...(leftOn?.length && { leftOn }) };
  }

  function dismissalGone() {
    const overlay = globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el;
    return { gone: !overlay || !isOverlay(overlay) };
  }

  function dismissTarget(overlay, { kind, choice, target }) {
    const actions = dismissalControls(overlay, operation.phrases);
    const preferred = target?.matches(dismissControl) ? actions.filter(({ node }) => node === target) : actions;
    if (kind === 'cookies' && choice === 'decline') return declineChoice(actions, preferred);
    const control = chooseDismissal(preferred, [choice === 'accept' ? 'accept' : 'close']);
    return { control: control ?? overlayEscape(overlay, { kind, choice }) };
  }

  function dismissalControls(overlay, phrases) {
    const controls = Array.from(readableNodes(overlay)).filter((node) => node.nodeType === 1 && node.matches(dismissControl));
    return controls.map((node) => dismissControlState(node, { overlay, phrases }));
  }

  function overlayEscape(overlay, { kind, choice }) {
    if (kind !== 'overlay' || choice !== 'close') return;
    const focused = deepActiveElement();
    if (focused && containsComposed(overlay, focused) && !actionError(actionTarget(focused))) {
      return { node: focused, type: 'escape', caption: 'Escape' };
    }
  }

  function dismissControlState(node, { overlay, phrases }) {
    const caption = label(node, labelPreviewChars, true);
    const normalized = normalizedPhrase(caption);
    const kind = Object.keys(phrases).find((name) =>
      !['cookie', 'cookieWord', 'requiredCategory'].includes(name) && phrases[name].includes(normalized));
    const type = kind === 'bareRefusal' ? bareRefusalType(overlay, phrases) : kind;
    const target = consentClickTarget(node, overlay);
    return {
      node, target, type, caption, checked: controlChecked(node), usable: Boolean(target), locked: disabled(node),
      necessary: phrases.requiredCategory.includes(normalized),
    };
  }

  // Elsewhere "Reject" may answer a timesheet or a data request, so it stays an unrecognised button.
  function bareRefusalType(overlay, { cookieWord }) {
    if (mentions(overlay, cookieWord)) return 'decline';
  }

  function consentClickTarget(node, overlay) {
    if (actionError(actionTarget(node))) return;
    if (visible(node)) return node;
    if (!node.matches('input[type=checkbox]')) return;
    return Array.from(node.labels).find((label) => containsComposed(overlay, label)
      && visible(label) && !actionError(actionTarget(label)));
  }

  function declineChoice(actions, preferred) {
    const direct = chooseDismissal(preferred, ['reject', 'decline', 'necessary']);
    if (direct) return { control: direct };
    const preferences = operation.preferences || actions.some(({ type }) => type === 'save');
    if (!preferences) return { control: chooseDismissal(preferred, ['manage']) };
    const checked = activePreferences(actions);
    const enabled = checked.filter(({ locked }) => !locked);
    const leftOn = checked.map(({ caption }) => caption);
    const inspected = checked.length || actions.some(({ checked, necessary }) => checked === false && !necessary);
    if (!enabled.length) return { control: inspected ? chooseDismissal(preferred, ['save']) : undefined, leftOn };
    const toggle = enabled.find((item) => item.checked === true && item.usable && preferred.includes(item));
    return { control: toggle && { ...toggle, type: 'optional' }, leftOn };
  }

  function chooseDismissal(actions, options) {
    for (const type of options) {
      const match = actions.find((item) => item.type === type && item.usable);
      if (match) return match;
    }
  }

  function activePreferences(actions) {
    return actions.filter(({ checked, necessary }) => (checked === true || checked === 'mixed') && !necessary);
  }

  function consentSaveState({ overlay, phrases }, button) {
    const panel = globalThis.__ainsepDocumentNodes?.get(overlay)?.el;
    const observed = 'Optional choices changed before saving. Inspect the consent preferences.';
    if (!panel?.isConnected || !containsComposed(panel, button)) return { dispatched: false, observed };
    const active = activePreferences(dismissalControls(panel, phrases));
    const leftOn = active.map(({ caption }) => caption);
    if (active.some(({ locked }) => !locked)) return { dispatched: false, observed, leftOn };
    return { leftOn };
  }

  function dismissRef({ node, target = node, type, caption }) {
    return { ref: stableRef(target, operation.matchRef), label: caption, type };
  }

  function deliverElement() {
    const { el, manual, error } = checkedReadEntry();
    if (error) return { error };
    if (manual) return { error: 'This element requires manual inspection.' };
    // The public side of a composed event loses any path segment within a closed root.
    for (let root = el.getRootNode(); root.host; root = root.host.getRootNode()) {
      if (root.mode === 'closed') return { error: 'The closed shadow root cannot hand off this exact element.' };
    }
    el.dispatchEvent(new Event(operation.eventName, { bubbles: true, composed: true }));
    return { delivered: true };
  }

  function publicRefState(el, info) {
    const bool = (value, fallback) => value === 'true' ? true : value === 'false' ? false : fallback;
    const selected = bool(el.getAttribute('aria-selected'), el instanceof HTMLOptionElement ? el.selected : undefined);
    const required = requiredField(el) || bool(el.getAttribute('aria-required'), el.required);
    const readOnly = bool(el.getAttribute('aria-readonly'), el.readOnly);
    const link = closestComposed(el, 'a[href], area[href]');
    const href = publicRefPath(link);
    return {
      href, selected, required, readOnly,
      checked: info.checked,
      expanded: bool(info.expanded),
      inputType: el instanceof HTMLInputElement ? el.type : undefined,
    };
  }

  function publicRefPath(link) {
    if (link && URL.canParse(linkHref(link), location.href)) {
      const target = new URL(linkHref(link), location.href);
      if (target.origin === location.origin && ['http:', 'https:'].includes(target.protocol)
        && !target.pathname.startsWith('//') && clean(target.pathname, 240) === target.pathname) return target.pathname;
    }
  }

  function pointerError(el, info, { forAct, clickGesture }) {
    if (clickGesture || forAct) {
      return actionError(actionTarget(el, info));
    }
    if (info.disabled || actionTarget(el, info).sensitive) return 'This pointer target requires manual interaction.';
  }

  function coordinateTargetError(hit) {
    // Inside another site's frame only a payment or delete stops a click; see core/controller/embedded-frames.js.
    const check = (el) => actionError(actionTarget(el), operation.framed);
    for (let el = hit; el; el = composedParent(el)) {
      if (el !== hit && !el.matches(pointerControls)) continue;
      const control = el.localName === 'label' && el.control;
      const error = check(el) || (control && check(control));
      if (error) return error;
    }
  }

  // The element at a point, inside closed shadow roots too, so its secret and payment checks still apply.
  function deepHit(doc, x, y) {
    let hit = doc.elementFromPoint(x, y);
    while (hit) {
      const nested = elementShadow(hit)?.elementFromPoint?.(x, y);
      if (!nested || nested === hit || !containsComposed(hit, nested)) break;
      hit = nested;
    }
    return hit;
  }

  // The indices that lead from this window down to a frame's window. Windows of other sites still compare.
  function framePath(target) {
    const path = [];
    let child = target;
    // Chrome reports at most ten frames in a chain.
    for (; child && child !== window && path.length < 10; child = child.parent) {
      let index = child.parent.length - 1;
      while (index >= 0 && child.parent[index] !== child) index--;
      // A frame inside a shadow root is not listed among its parent's frames.
      if (index < 0) return null;
      path.unshift(index);
    }
    return child === window ? path : null;
  }

  // The same point in a frame's own viewport. A CSS scale shows as a box wider than its layout; a move is in the box.
  function pointInFrame(frame, { x, y }) {
    const box = frame.getBoundingClientRect();
    const style = getComputedStyle(frame);
    const scale = (shown, layout) => shown / layout || 1;
    return {
      x: (x - box.left) / scale(box.width, frame.offsetWidth) - frame.clientLeft - (parseFloat(style.paddingLeft) || 0),
      y: (y - box.top) / scale(box.height, frame.offsetHeight) - frame.clientTop - (parseFloat(style.paddingTop) || 0),
    };
  }

  // What a person can read about a frame that may not be checkable: its own label, and the address it loads.
  function frameTakesPayment(frame) {
    const label = ['title', 'aria-label', 'name'].map((name) => frame.getAttribute(name) ?? '').join(' ');
    const source = frame.getAttribute('src') ?? frame.getAttribute('data') ?? '';
    // A data: address is the frame's content, and a query often only names the page to return to.
    const address = source.startsWith('data:') ? '' : source.split(/[?#]/)[0];
    // Letters are refused on both sides, so words such as "display" do not count.
    const payment = /(?<![a-z])(pay|payments?|paypal|checkout|purchase|buy now|place order|send money)(?![a-z])/i;
    return payment.test(label) || payment.test(address);
  }

  // A frame the walk did not enter is checked from inside, at the same point in its own viewport.
  /** @param {{hit?: any, x?: any, y?: any}} reached */
  function frameAtPoint({ hit, x, y }) {
    if (!hit?.matches(embeddedFrame)) return {};
    const frame = { path: framePath(hit.contentWindow), point: pointInFrame(hit, { x, y }) };
    return { frame: { ...frame, pays: frameTakesPayment(hit) } };
  }

  // Follows a viewport point into frames of the same origin and checks what it reaches at each level.
  /** @returns {{error?: string, hit?: any, x?: any, y?: any}} */
  function targetAtPoint({ x, y }) {
    let doc = document;
    while (true) {
      const hit = deepHit(doc, x, y);
      const error = coordinateTargetError(hit);
      if (error) return { error };
      const child = hit?.matches(embeddedFrame) && hit.contentDocument;
      if (!child || transformedFrame(hit, child.defaultView, true)) return { hit, x, y };
      ({ x, y } = pointInFrame(hit, { x, y }));
      doc = child;
    }
  }

  function coordinatePoint() {
    const { error, ...reached } = targetAtPoint(operation.point);
    return error ? { error } : { ...operation.point, ...frameAtPoint(reached) };
  }

  function pointer() {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!entry?.el || !visible(entry.el)) return { error: 'The pointer target is no longer available. Take a fresh snapshot.' };
    const info = description(entry.el);
    const signature = JSON.stringify(info);
    if (entry.signature !== signature || (operation.kind === 'pointer-point' && operation.signature !== signature)) {
      return { error: 'The pointer target changed. Take a fresh snapshot.' };
    }
    const forAct = operation.forAct === true;
    const clickGesture = !forAct && ['click', 'double', 'right', 'middle'].includes(operation.action);
    const error = pointerError(entry.el, info, { forAct, clickGesture });
    if (error) return { error };
    return resolvePointer(entry.el, { info, signature, forAct, clickGesture });
  }

  const nearestFirst = ['nearest', 'center', 'start', 'end'];

  function resolvePointer(el, { info, signature, forAct, clickGesture }) {
    if (!forAct && isPointerBoundary(el, false)) return { error: 'Select a specific control instead of its frame or container.' };
    if (operation.kind === 'pointer-inspect')
      return { label: info.label, role: info.role, destination: info.destination || undefined, signature };
    const options = { clickGesture, frameLocal: operation.frameLocal === true, native: true, forAct };
    const point = operation.reveal ? revealedPoint(el, nearestFirst, options) : hitPoint(el, options);
    if (!point) return { error: 'The pointer target is covered, out of view, or in a transformed frame.' };
    return point.error ? point : { x: point.x, y: point.y };
  }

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

  function pictureChanged(picture, viewport) {
    return picture?.id !== operation.pictureId || picture.changed
      || document.visibilityState !== 'visible' || viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop
      || !picture.geometry || picture.geometry.some((value, index) => value !== [viewport.width, viewport.height, viewport.pageLeft, viewport.pageTop][index]);
  }

  /**
   * @template T
   * @typedef {{error: string} | (T & {error?: never})} PageResult
   */

  /** @returns {PageResult<ReturnType<typeof actionTarget>>} */
  function pictureTarget(hit) {
    let target;
    for (let el = hit; el; el = composedParent(el)) {
      if (el.matches('a, area, button, summary, [role], [draggable=true]')) {
        const info = actionTarget(el);
        const error = actionError(info);
        if (error) return { error };
        target ??= info;
      }
    }
    // targetAtPoint already checked the hit element, and the loop checked any control around it.
    return target ?? actionTarget(hit);
  }

  function picturePoint() {
    const picture = globalThis.__ainsepPicture;
    const viewport = visualViewport;
    const { x, y } = operation.point;
    if (pictureChanged(picture, viewport)) return { error: 'The screenshot or viewport changed. Take a new screenshot.' };
    if (outsidePictureViewport(x, y, viewport)) return { error: 'The point is outside the viewport.' };
    const reached = targetAtPoint(operation.point);
    const { hit, error } = reached;
    if (error) return { error };
    if (!hit || !visible(hit)) return { error: 'The screenshot point has no visible target.' };
    const info = pictureTarget(hit);
    if (info.error !== undefined) return info;
    const { label, role } = /** @type {ReturnType<typeof actionTarget>} */ (info);
    return { x, y, label, role, ...frameAtPoint(reached) };
  }

  function outsidePictureViewport(x, y, viewport) {
    return x < 0 || y < 0 || x >= viewport.width || y >= viewport.height;
  }

  function mask() {
    const viewport = visualViewport;
    const fullPage = operation.fullPage;
    const previous = globalThis.__ainsepFullPageCapture;
    if (fullPage?.phase === 'position') return { x: scrollX, y: scrollY };
    if (fullPage?.phase === 'cancel') {
      if (previous?.id === fullPage.id) previous.close();
      return { cancelled: true };
    }
    return captureMasks(viewport, fullPage, previous);
  }

  /**
   * @typedef {object} CaptureSelection
   * @property {{x: number, y: number, width: number, height: number}} selection
   * @property {number[]} elementGeometry
   * @property {{role: string, label: string}} target
   *
   * @typedef {object} MaskMeasurement
   * @property {number[][]} rects
   * @property {ShadowRoot[]} roots
   * @property {{read: () => DOMRectList, floats?: boolean, coordinates: string}[]} watchedMasks
   * @property {string} [warning]
   * @property {ReturnType<typeof preparePicture>} [picture]
   * @property {CaptureSelection} [selection]
   * @property {{index: number, whole: number[][], origin: number[] | null}[]} frames
   *
   * @typedef {MaskMeasurement & {documentSize?: {width: number, height: number}, restores: (() => void)[], x: number, y: number}} CaptureMeasurement
   */

  function captureMasks(viewport, fullPage, previous) {
    const changed = 'The page shifted during full-page capture. Try a viewport screenshot.';
    const phase = prepareFullPage(fullPage, previous);
    if (phase.changed) return { error: changed };
    const { starting, finishing } = phase;
    const measured = measureCapture(viewport, fullPage, starting);
    if (measured.error) return measured;
    const capture = /** @type {CaptureMeasurement} */ (measured);
    if (starting) watchFullPage(fullPage.id, viewport, capture);
    if (finishing) previous.close();
    return maskResult(capture, viewport);
  }

  function prepareFullPage(fullPage, previous) {
    const starting = fullPage?.phase === 'start';
    const finishing = fullPage?.phase === 'finish';
    if (starting) previous?.close();
    return { starting, finishing, changed: finishing && captureChanged(previous, fullPage) };
  }

  /** @returns {PageResult<CaptureMeasurement>} */
  function measureCapture(viewport, fullPage, starting) {
    // Deferred content changes the layout when it renders, so it renders before anything is measured.
    const restores = fullPage && starting ? renderDeferredContent() : [];
    const scroller = fullPage && document.scrollingElement;
    const documentSize = scroller && { width: scroller.scrollWidth, height: scroller.scrollHeight };
    // Pinch zoom moves only the visual viewport, and a full page is measured from the document's own scroll.
    const x = fullPage ? scrollX : viewport.pageLeft;
    const y = fullPage ? scrollY : viewport.pageTop;
    if (fullPage) {
      const error = fullPageError(documentSize);
      if (error) return restoreDeferred(restores, { error });
    }
    const measured = measureMasks(viewport, fullPage, { starting, documentSize });
    if (measured.error) return restoreDeferred(restores, /** @type {{error: string}} */ (measured));
    return { .../** @type {MaskMeasurement} */ (measured), documentSize, restores, x, y };
  }

  function captureChanged(previous, fullPage) {
    if (previous?.id !== fullPage.id) return true;
    previous.verify();
    return previous.changed;
  }

  function fullPageError(documentSize) {
    if (!documentSize || document.visibilityState !== 'visible') return 'Full-page capture requires a visible document.';
  }

  function maskBounds(viewport, fullPage, documentSize) {
    const width = documentSize?.width ?? viewport.width;
    const height = documentSize?.height ?? viewport.height;
    const shiftX = fullPage ? scrollX : -viewport.offsetLeft;
    const shiftY = fullPage ? scrollY : -viewport.offsetTop;
    return { width, height, shiftX, shiftY };
  }

  // Only secrets are covered. The caller runs this probe inside each frame that holds a document.
  const nestedSelector = 'iframe, frame, object';
  // What these show cannot be read from here, so without a document to probe they are covered whole.
  const sealedSelector = 'iframe, frame, fencedframe, object, embed, portal';
  const imagePattern = /\.(?:png|jpe?g|gif|webp|avif|svg)(?:[?#]|$)/i; // Images are shown wherever they come from.
  // Each node costs a few microseconds to check, so this many keeps the scan within about half a minute.
  const maskNodeBudget = 5_000_000;
  // Each new box is compared with the others, so this many keeps painting within seconds.
  const maskRectBudget = 10_000;
  const maskTooLarge = 'This page is too large to prepare a masked preview.';
  const maskTooMany = 'Too many visible regions to mask reliably.';
  const floatingWarning = 'Fixed or sticky content can sit elsewhere in a full page, so masks over it cover their whole column.';

  /** @returns {PageResult<MaskMeasurement>} */
  function measureMasks(viewport, fullPage, { starting, documentSize }) {
    const bounds = maskBounds(viewport, fullPage, documentSize);
    const selection = operation.elementRef ? captureSelection(viewport) : undefined;
    if (selection?.error) return /** @type {{error: string}} */ (selection);
    const rects = [];
    const picture = operation.pictureId ? preparePicture() : undefined;
    const emptyRun = () => ({ run: { line: null, parts: [], length: 0, spaced: false } });
    const state = { picture, watchedMasks: [], roots: [], frames: [], floating: new WeakSet(), shown: emptyRun(),
      hidden: emptyRun() };
    const collectMasks = maskCollector(state, maskRectCollector(rects, bounds), starting);
    const error = scanMasks(state, { collectMasks, bounds, starting, fullPage, rects })
      || collectExplicitMasks({ collectMasks, floating: state.floating, rects });
    if (error) return { error };
    return { ...state, rects, selection: /** @type {CaptureSelection | undefined} */ (selection) };
  }

  function embeddedCaptureSelection() {
    const viewport = visualViewport;
    if (viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop) {
      return { error: 'Capture the embedded element in an unzoomed viewport.' };
    }
    return captureSelection(viewport);
  }

  /** @returns {PageResult<CaptureSelection>} */
  function captureSelection(viewport) {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.elementRef);
    if (!entry?.el || !visible(entry.el)) return { error: 'The screenshot element is no longer visible. Take a fresh snapshot.' };
    const info = description(entry.el);
    if (entry.signature !== JSON.stringify(info)) return { error: 'The screenshot element changed. Take a fresh snapshot.' };
    if (info.sensitive) return { error: 'Choose a visible element outside a masked region.' };
    const { left, top, right, bottom } = entry.el.getBoundingClientRect();
    const x = Math.max(0, Math.floor(left - viewport.offsetLeft));
    const y = Math.max(0, Math.floor(top - viewport.offsetTop));
    const width = Math.min(viewport.width, Math.ceil(right - viewport.offsetLeft)) - x;
    const height = Math.min(viewport.height, Math.ceil(bottom - viewport.offsetTop)) - y;
    if (width <= 0 || height <= 0) return { error: 'Scroll the screenshot element into view before capturing it.' };
    return { selection: { x, y, width, height }, elementGeometry: [left, top, right, bottom],
      target: { role: info.role, label: info.label } };
  }

  function preparePicture() {
    const picture = globalThis.__ainsepPicture;
    if (picture?.id === operation.pictureId) return picture;
    picture?.invalidate();
    // Animated pages change all the time, so only a scroll or a new viewport makes a screenshot stale.
    const state = { id: operation.pictureId, changed: false };
    state.invalidate = () => {
      state.changed = true;
      window.removeEventListener('scroll', state.invalidate, true);
    };
    globalThis.__ainsepPicture = state;
    // Scrolling any visible container can move the pixels under the point.
    window.addEventListener('scroll', state.invalidate, { capture: true, passive: true });
    return state;
  }

  function boxCoordinates(boxes, floats) {
    return Array.from(boxes, ({ left, top, right, bottom }) => floats ? [left, right] : [left, top, right, bottom]);
  }

  // A fixed or sticky box can move up, down or back over the scroll in a page-sized render, so cover that whole column.
  function column({ left, right }) {
    return { left: left - scrollX, right, top: -Infinity, bottom: Infinity };
  }

  function maskCollector(state, addRect, starting) {
    return (read, floats) => {
      const boxes = read();
      if (starting) state.watchedMasks.push({ read, floats, coordinates: JSON.stringify(boxCoordinates(boxes, floats)) });
      for (const rect of boxes) addRect(floats ? column(rect) : rect);
      if (floats && boxes.length) state.warning = floatingWarning;
    };
  }

  function containsRect(outer, inner) {
    return outer[0] <= inner[0] && outer[1] <= inner[1]
      && outer[0] + outer[2] >= inner[0] + inner[2] && outer[1] + outer[3] >= inner[1] + inner[3];
  }

  function maskRectCollector(rects, { width, height, shiftX, shiftY }) {
    return function addRect(rect) {
      const x = Math.max(0, rect.left + shiftX);
      const y = Math.max(0, rect.top + shiftY);
      const right = Math.min(width, rect.right + shiftX);
      const bottom = Math.min(height, rect.bottom + shiftY);
      if (right <= x || bottom <= y) return;
      const region = [x, y, right - x, bottom - y];
      if (rects.some((existing) => containsRect(existing, region))) return;
      for (let i = rects.length - 1; i >= 0; i--) {
        if (containsRect(region, rects[i])) rects.splice(i, 1);
      }
      rects.push(region);
    };
  }

  function scanMasks(state, context) {
    const { fullPage, rects } = context;
    const maskContext = { ...context, textRange: document.createRange(), lines: new Map(), unrendered: new WeakSet(),
      floating: state.floating, labelsOf: labelIndex() };
    let visited = 0;
    for (const item of walkTree(fullPage ? document.documentElement : documentRoot, true)) {
      // Fail closed if a large document cannot be masked without stalling the page.
      if (++visited > maskNodeBudget) return maskTooLarge;
      scanMaskNode(item, state, maskContext);
      // Stop here: a later, larger box can swallow earlier ones and hide that the rest was never scanned.
      if (rects.length > maskRectBudget) return maskTooMany;
    }
    maskSplitValues(state.shown.run, maskContext);
    maskSplitValues(state.hidden.run, maskContext);
    if (rects.length > maskRectBudget) return maskTooMany;
  }

  function collectExplicitMasks({ collectMasks, floating, rects }) {
    for (const ref of operation.maskRefs ?? []) {
      const { el, error } = checkedReadEntry(ref);
      if (error) return error;
      collectMasks(() => el.getClientRects(), floating.has(el));
      if (rects.length > maskRectBudget) return maskTooMany;
    }
  }

  function scanMaskNode(item, state, context) {
    const { node } = item;
    if (node.nodeType === 1) {
      scanMaskElement(item, state, context);
      skipUnrendered(item, context);
    }
    if (node.nodeType === 3) scanMaskText(item, state, context); // Text node.
  }

  // Nothing under display:none has a box, so a viewport picture skips it and keeps it out of the budget. A full-page
  // capture resizes the viewport, which can reveal it, so there it is still scanned and watched.
  function skipUnrendered(item, { fullPage, unrendered }) {
    const { node } = item;
    if (!unrendered.has(composedParent(node)) && getComputedStyle(node).display !== 'none') return;
    if (fullPage) unrendered.add(node);
    else item.skipChildren = true;
  }

  function scanMaskElement(item, state, context) {
    const { node } = item;
    observeMaskShadow(node, state, context.starting);
    if (context.fullPage) markFloating(node, state);
    if (node.matches(nestedSelector) && node.contentWindow) return noteFrame(node, state, context);
    if (shouldMaskElement(node, context.labelsOf)) {
      context.collectMasks(() => node.getClientRects(), state.floating.has(node));
    }
  }

  // The caller looks inside each frame. These boxes cover the frame if it cannot.
  function noteFrame(node, state, { bounds, starting }) {
    const whole = [];
    const floats = state.floating.has(node);
    maskCollector(state, maskRectCollector(whole, bounds), starting)(() => node.getClientRects(), floats);
    if (!whole.length) return; // A frame without a box shows nothing.
    const origin = !floats && movedOnly(node) ? contentOrigin(node, bounds) : null;
    state.frames.push({ index: frameIndex(node), whole, origin });
  }

  // A scaled or turned frame, or one that stays put in a full page, has no simple place for its fields.
  function movedOnly(el) {
    for (let node = el; node; node = composedParent(node)) {
      const { transform, rotate, scale, zoom } = getComputedStyle(node);
      if (!/^(?:none|matrix\(1, 0, 0, 1,.*)$/.test(transform || 'none')) return false; // Only a shift keeps sizes.
      if ([rotate, scale].some((value) => value && value !== 'none') || Number(zoom || 1) !== 1) return false;
    }
    return true;
  }

  function contentOrigin(el, { shiftX, shiftY }) {
    const { left, top } = el.getBoundingClientRect();
    const { paddingLeft, paddingTop } = getComputedStyle(el);
    return [left + el.clientLeft + (parseFloat(paddingLeft) || 0) + shiftX,
      top + el.clientTop + (parseFloat(paddingTop) || 0) + shiftY];
  }

  // A frame in a shadow tree is not among the window's frames, so which document it holds stays unknown.
  function frameIndex(el) {
    for (let index = 0; index < window.length; index++) {
      if (window.frames[index] === el.contentWindow) return index;
    }
    return -1;
  }

  // Which of its parent's frames this document is, so that the caller can place its masks.
  function indexInParentWindow() {
    for (let index = 0; index < window.parent.length; index++) {
      if (window.parent.frames[index] === window) return index;
    }
    return -1;
  }

  function markFloating(node, { floating }) {
    if (['fixed', 'sticky'].includes(getComputedStyle(node).position) || floating.has(composedParent(node))) floating.add(node);
  }

  // Deferred content is laid out only near the viewport, so a full page renders it all before measuring it.
  function renderDeferredContent() {
    const restores = [];
    for (const { node } of walkTree(document.documentElement, true)) {
      if (node.nodeType === 1 && getComputedStyle(node).contentVisibility === 'auto') restores.push(renderDeferred(node));
    }
    return restores;
  }

  function renderDeferred(node) {
    const value = node.style.getPropertyValue('content-visibility');
    const priority = node.style.getPropertyPriority('content-visibility');
    node.style.setProperty('content-visibility', 'visible', 'important');
    return () => node.style.setProperty('content-visibility', value, priority);
  }

  function restoreDeferred(restores, result) {
    for (const restore of restores) restore();
    return result;
  }

  // Content that cannot be read at all, so no secret in it can be picked out.
  function unreadable(node) {
    const opaque = !('openOrClosedShadowRoot' in node) && !globalThis.chrome?.dom?.openOrClosedShadowRoot && node.localName?.includes('-') && !node.shadowRoot;
    return opaque || (node.matches(sealedSelector) && !shownImage(node));
  }

  function shouldMaskElement(node, labelsOf) {
    if (unreadable(node)) return true;
    // A form named for its password also holds ordinary fields, so each field is judged on its own.
    return holdsSecretValue(node) || (!node.matches('form, fieldset') && sensitive(node, labelsOf));
  }

  function shownImage(node) {
    return node.matches('object, embed') && (String(node.getAttribute('type')).startsWith('image/')
      || imagePattern.test(node.getAttribute('data') ?? node.getAttribute('src')));
  }

  // A field with an ordinary name can still hold a card number or a key. Its value is not a text node.
  function holdsSecretValue(node) {
    if (!node.matches('input, textarea, select')) return false;
    const shown = node.selectedOptions ? Array.from(node.selectedOptions, (option) => option.label) : [node.value];
    return shown.some((value) => String(value).search(textPattern) >= 0);
  }

  function observeMaskShadow(node, { roots }, starting) {
    const shadow = starting && shadowRoot(node);
    if (shadow) roots.push(shadow);
  }

  function scanMaskText({ node }, state, context) {
    // Pages render a run of white space, including a line break in the source, as one space.
    const text = node.nodeValue.replace(/\s+/g, ' ');
    if (text.search(textPattern) >= 0) maskText(node, context);
    // Hidden text is joined on its own, so that it cannot break up a visible value around it.
    joinMaskText({ node, text }, context.unrendered.has(composedParent(node)) ? state.hidden : state.shown, context);
  }

  function maskText(node, { textRange, collectMasks, floating }) {
    collectMasks(() => {
      textRange.selectNodeContents(node);
      return textRange.getClientRects();
    }, floating.has(composedParent(node)));
  }

  // Inline-level boxes and the items of a flex row sit side by side, so one value can be split across them.
  function besideText(el) {
    const parent = composedParent(el);
    if (!parent) return false;
    if (/^(?:inline|contents|ruby)/.test(getComputedStyle(el).display)) return true; // Boxes that do not break a line.
    const { display, flexDirection = 'row' } = getComputedStyle(parent);
    return display.endsWith('flex') && flexDirection.startsWith('row');
  }

  // The nearest box that starts its own line. The map saves repeated style reads on deeply nested text.
  function maskLine(node, lines) {
    const path = [];
    let el = composedParent(node);
    while (!lines.has(el) && besideText(el)) {
      path.push(el);
      el = composedParent(el);
    }
    const line = lines.get(el) ?? el;
    for (const inner of path) lines.set(inner, line);
    return line;
  }

  function joinMaskText({ node, text }, side, context) {
    const line = maskLine(node, context.lines);
    if (side.run.line !== line) {
      maskSplitValues(side.run, context);
      side.run = { line, parts: [], length: 0, spaced: false };
    }
    const { run } = side;
    const part = run.spaced ? text.replace(/^ /, '') : text; // Spaces on both sides of an element edge render as one.
    if (!part) return;
    run.parts.push({ node, text: part, start: run.length, end: run.length + part.length });
    run.length += part.length;
    run.spaced = part.endsWith(' ');
  }

  // Masks every node that holds part of a value which no single node holds whole.
  function maskSplitValues({ parts }, context) {
    if (parts.length < 2) return;
    const joined = parts.map(({ text }) => text).join('');
    let first = 0;
    for (const match of joined.matchAll(splitPattern)) {
      while (parts[first].end <= match.index) first++;
      const end = match.index + match[0].length;
      if (parts[first].end >= end || insideWord(joined, match, parts[first])) continue;
      const held = partsBefore(parts, first, end);
      if (unrelatedFigures(match, held)) continue;
      for (const { node } of held) markSplitText(node, context);
    }
  }

  function markSplitText(node, context) {
    if (context.markText) context.markText(node);
    else maskText(node, context);
  }

  function partsBefore(parts, first, end) {
    let last = first;
    while (last < parts.length && parts[last].start < end) last++;
    return parts.slice(first, last);
  }

  // Boxes side by side can run unrelated figures together, such as a calendar week or page numbers. Digits from
  // several nodes are masked only if all of them make a card number, or four groups of four as printed on a card do.
  function unrelatedFigures({ 0: value, index }, held) {
    if (!/^\d/.test(value)) return false; // Tokens carry a prefix of their own.
    const groups = held.map(({ text, start }) => text.slice(Math.max(0, index - start), index + value.length - start))
      .join(' ').split(/\D+/).filter(Boolean); // A node edge ends a group, as a space or a hyphen does.
    return !cardNumber(groups.join('')) && !groups.some((_, at) => {
      // Sixteen-digit cards are printed as four groups of four.
      const four = groups.slice(at, at + 4);
      return four.every((group) => group.length === 4) && cardNumber(four.join(''));
    });
  }

  // Card numbers are 13 to 19 digits long and end in a Luhn check digit.
  function cardNumber(digits) {
    if (digits.length < 13 || digits.length > 19) return false;
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      const value = Number(digits[digits.length - 1 - i]) * (i % 2 + 1); // Every second digit from the right counts twice.
      sum += value > 9 ? value - 9 : value; // A two-digit product adds its digits, which is the product less nine.
    }
    return sum % 10 === 0; // Luhn totals are multiples of ten.
  }

  // A token prefix that continues a word within one node, as in "task-", is not the start of a token.
  function insideWord(joined, { 0: value, index }, part) {
    return /^\D/.test(value) && index > part.start && /\w/.test(joined[index - 1]); // Digit runs have no prefix.
  }


  function watchFullPage(id, viewport, { roots, watchedMasks, restores, x, y }) {
    const listeners = new AbortController();
    const state = { id, changed: false };
    // A page may animate, load or scroll inside itself. Only a moved mask or document scroll spoils the picture.
    state.verify = () => {
      if (state.changed) return;
      state.changed = scrollX !== x || scrollY !== y || watchedMasks.some(({ read, floats, coordinates }) => (
        JSON.stringify(boxCoordinates(read(), floats)) !== coordinates));
    };
    state.observer = new MutationObserver(state.verify);
    const options = { subtree: true, childList: true, attributes: true, characterData: true };
    state.observer.observe(document, options);
    for (const root of roots) state.observer.observe(root, options);
    const events = { signal: listeners.signal, capture: true, passive: true };
    // Chromium briefly resizes the layout viewport during a beyond-viewport capture.
    for (const name of ['scroll', 'load', 'error', 'animationstart', 'transitionrun', 'visibilitychange', 'resize']) {
      window.addEventListener(name, state.verify, events);
    }
    viewport.addEventListener('resize', state.verify, events);
    document.fonts.addEventListener('loading', state.verify, events);
    // Only a controller that died leaves this behind, so five minutes outlasts the largest capture.
    const timer = setTimeout(() => state.close(), 300_000);
    state.close = () => {
      clearTimeout(timer);
      state.observer.disconnect();
      listeners.abort();
      restoreDeferred(restores);
      delete globalThis.__ainsepFullPageCapture;
    };
    globalThis.__ainsepFullPageCapture = state;
  }

  function pictureReadiness(picture, viewport) {
    picture.geometry = [viewport.width, viewport.height, viewport.pageLeft, viewport.pageTop];
    return { ready: !picture.changed && document.visibilityState === 'visible'
      && viewport.scale === 1 && !viewport.offsetLeft && !viewport.offsetTop };
  }

  /** @param {CaptureMeasurement} capture */
  function maskResult({ rects, frames, picture, selection, documentSize, warning, x, y }, viewport) {
    const pointer = picture ? pictureReadiness(picture, viewport) : undefined;
    return { rects, width: viewport.width, height: viewport.height, x, y,
      pixelRatio: globalThis.devicePixelRatio,
      ...(frames.length && { frames }),
      ...(operation.inFrame && { index: indexInParentWindow() }),
      ...(documentSize && { documentSize }),
      ...(warning && { warning }),
      ...(pointer && { picture: pointer }),
      ...selection };
  }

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

  function scroll() {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (operation.ref && staleScrollTarget(entry)) {
      return { error: 'The scroll target changed. Take a fresh snapshot.' };
    }
    const label = entry ? `near “${description(entry.el).label}”` : 'the page';
    if (operation.kind === 'scroll-inspect') return { label };
    if (label !== operation.label) return { error: 'The scroll target changed. Take a fresh snapshot.' };
    return operation.direction ? scrollArea(entry) : scrollIntoSight(entry.el);
  }

  function staleScrollTarget(entry) {
    return !entry?.el || !visible(entry.el) || entry.signature !== JSON.stringify(description(entry.el));
  }

  function scrollIntoSight(el) {
    const before = el.getBoundingClientRect();
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const after = el.getBoundingClientRect();
    return { dispatched: true, deltaX: before.left - after.left, deltaY: before.top - after.top };
  }

  function scrollArea(entry) {
    const horizontal = operation.direction === 'left' || operation.direction === 'right';
    const amount = operation.pixels * (operation.direction === 'up' || operation.direction === 'left' ? -1 : 1);
    const area = findScrollableArea(entry?.el, horizontal) ?? document.scrollingElement;
    if (!area) return { error: 'This document has no scrollable area.' };
    const x = area.scrollLeft;
    const y = area.scrollTop;
    area.scrollBy({ left: horizontal ? amount : 0, top: horizontal ? 0 : amount, behavior: 'instant' });
    return { dispatched: true, deltaX: area.scrollLeft - x, deltaY: area.scrollTop - y, remaining: scrollRoom(area) };
  }

  function scrollRoom(area) {
    const { scrollLeft, scrollTop, scrollWidth, scrollHeight, clientWidth, clientHeight } = area;
    const room = {
      up: scrollTop, down: scrollHeight - clientHeight - scrollTop,
      left: scrollLeft, right: scrollWidth - clientWidth - scrollLeft,
    };
    return Math.max(0, Math.round(room[operation.direction]));
  }

  function findScrollableArea(area, horizontal) {
    while (area) {
      const style = getComputedStyle(area);
      const overflow = horizontal ? style.overflowX : style.overflowY;
      const sized = horizontal ? area.scrollWidth > area.clientWidth : area.scrollHeight > area.clientHeight;
      if (sized && ['auto', 'scroll', 'overlay'].includes(overflow)) break;
      area = composedParent(area);
    }
    return area;
  }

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
  const unsafeElements = 'script, style, noscript, template';

  // A browser drops everything that can run code from pasted markup. The editing command does not, so drop it here.
  // The editor parses the result again, and nested SVG, MathML and forms can come out differently the second time. So
  // repeat until another parse changes nothing, which shows that the editor gets exactly what was checked.
  function fetchedHtmlTokens() {
    const { markup, base } = operation;
    const { body } = pastedContent(markup, true);
    const root = body.querySelector('main, [role=main], article') ?? body;
    const tokens = [];
    const skip =
      'script, style, noscript, template, iframe, object, embed, input, textarea, select, [hidden], [inert], [aria-hidden=true]';
    function link(node) {
      const href = node.getAttribute('href');
      if (!href || !URL.canParse(href, base)) return undefined;
      const url = new URL(href, base);
      if (['http:', 'https:', 'mailto:'].includes(url.protocol) && !url.username && !url.password) {
        // Retain the link destination without response-provided query strings or fragments.
        url.search = '';
        url.hash = '';
        return { tag: 'a', href: url.href };
      }
    }
    function tokenFor(node) {
      // Only headings with a native HTML level receive Markdown heading syntax.
      if (/^h[1-6]$/i.test(node.localName)) return { tag: 'heading', level: Number(node.localName[1]) };
      if (node.localName === 'a') return link(node);
      if (node.localName === 'br') return { tag: 'br' };
      if (node.matches('p, main, div, section, article, li, tr')) return { tag: 'div', block: true };
    }
    function visit(node) {
      // Node types 3 and 1 identify text and element nodes.
      if (node.nodeType === 3) {
        // Source whitespace outside preformatted content renders as a single space.
        tokens.push(node.nodeValue.replace(/\s+/gu, ' '));
        return;
      }
      if (node.nodeType !== 1 || node.matches(skip)) return;
      const token = tokenFor(node);
      if (token) tokens.push(token);
      for (const child of node.childNodes) visit(child);
      if (token && token.tag !== 'br') tokens.push({ end: token.tag });
    }
    visit(root);
    maskContentRuns(tokens);
    return { tokens };
  }

  function pastedContent(markup, detached = false) {
    let html = markup;
    // Ordinary markup settles in two or three rounds.
    for (let round = 0; round < 10; round++) {
      const { body } = new DOMParser().parseFromString(html, 'text/html');
      for (const el of body.querySelectorAll('*')) dropCode(el);
      // Fetch readers consume the cleaned detached tree directly. Only paste needs a reparsing check.
      if (detached) return { body, html: body.innerHTML, text: body.textContent };
      if (body.innerHTML === html) return { html, text: body.textContent };
      html = body.innerHTML;
    }
    return undefined;
  }

  function dropCode(el) {
    if (el.matches(unsafeElements)) el.remove();
    for (const name of el.getAttributeNames()) if (runsCode(name, el.getAttribute(name))) el.removeAttribute(name);
  }

  function runsCode(name, value) {
    // A browser skips control characters and spaces when it reads the scheme of an address. Several attributes hold
    // addresses, and an SVG animation can write one later from its list of values, so check every value.
    const address = Array.from(value).filter((character) => character > ' ').join('').toLowerCase();
    const addresses = name === 'values' ? address.split(';') : [address];
    return name.startsWith('on') || name === 'srcdoc' || addresses.some((item) => item.startsWith('javascript:'));
  }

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

  const pickerOptions = '[role=option], [role=menuitemradio], [role=menuitemcheckbox], [role=menuitem], [role=treeitem]';
  // Some calendars draw their arrows as plain elements that only a class name identifies.
  const pickerControls = 'button, a, [role=button], [class*=next], [class*=prev]';
  const pickerChosen = '[aria-selected=true], [aria-checked=true], [aria-pressed=true]';

  // Opens a scripted dropdown or calendar. The controller reads what appears and chooses in further steps.
  function openPicker(el) {
    if (operation.date && el instanceof HTMLInputElement && el.type === 'date' && !el.readOnly) return setNativeDate(el);
    const { options: choices, rows, days } = pickerItems();
    const expanded = el.getAttribute('aria-expanded') === 'true';
    const inline = [...choices, ...days].some((item) => containsComposed(el, item));
    const state = {
      el, items: [], text: fieldText(el), focus: deepActiveElement(),
      // Only what appears after the press belongs to the control, unless it was open before.
      known: new Set(expanded ? [] : [...choices, ...rows, ...days]),
    };
    globalThis.__ainsepPicker = state;
    if (expanded || inline || dateSegments(el).length) return { picker: true };
    state.last = JSON.stringify(pickerView(state));
    pressItem(el);
    return { picker: true };
  }

  function setNativeDate(el) {
    const verify = setFillText(el, operation.date);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const verified = verify();
    return { dispatched: true, verified, observed: verified ? 'The field holds the date.' : 'The field does not accept this date.' };
  }

  // A day of the month from 1 to 31, with or without a leading zero.
  const dayPattern = /^\s*(?:0?[1-9]|[12]\d|3[01])\s*$/;

  function dayNumber(day) {
    // A cell can also hold a price or a marker, so read only the text that is a day.
    return Number(Array.from(day.childNodes).find((node) => node.nodeType === 3 && dayPattern.test(node.nodeValue)).nodeValue);
  }

  function pickerItems() {
    const found = { options: [], rows: [], days: [] };
    for (const { node } of walkTree(documentRoot)) {
      // Days are found by their text nodes, because calendars use many different elements for them.
      if (node.nodeType === 3) {
        if (dayText(node)) found.days.push(composedParent(node));
      } else if (node instanceof HTMLElement && node.matches(`${pickerOptions}, li`) && visible(node)) {
        (node.matches(pickerOptions) ? found.options : found.rows).push(node);
      }
    }
    return found;
  }

  function dayText(node) {
    if (!dayPattern.test(node.nodeValue)) return false;
    const parent = composedParent(node);
    // Row headers hold week numbers.
    return parent instanceof HTMLElement && !closestComposed(parent, 'th, [role=rowheader], [role=columnheader]') && visible(parent);
  }

  function pickerRoots(el) {
    const owners = [el, closestComposed(el, '[role=combobox]'), el.querySelector('[aria-controls], [aria-owns]')].filter(Boolean);
    const ids = owners.flatMap((owner) => ['aria-controls', 'aria-owns'].map((name) => owner.getAttribute(name)));
    // The IDs in these attributes are separated by spaces.
    const popups = ids.filter(Boolean).flatMap((value) => value.trim().split(/\s+/)).map((id) => el.getRootNode().getElementById?.(id));
    return [el, ...popups.filter(Boolean)];
  }

  function pickerView(state) {
    const { el, known } = state;
    state.items = [];
    const roots = pickerRoots(el);
    const related = (item) => !known.has(item) || roots.some((root) => containsComposed(root, item));
    const found = pickerItems();
    const calendars = pickerCalendars(state, found.days.filter(related));
    const choices = found.options.filter(related);
    // Older widgets use plain list items as their options.
    const shown = choices.length || calendars.length ? choices : found.rows.filter(related);
    return {
      options: shown.map((item) => ({
        index: pickerItem(state, item), label: clean(labelText(item)) || label(item),
        selected: item.matches(pickerChosen), disabled: pickerDisabled(item),
      })),
      calendars,
      segments: dateSegments(el).map((item) => ({
        index: pickerItem(state, item), max: Number(item.getAttribute('aria-valuemax')),
      })),
      writable: writable(el), hint: el.getAttribute('placeholder') ?? '', text: fieldText(el),
      lang: document.documentElement.lang,
    };
  }

  function pickerItem({ items }, item) {
    return items.push(item) - 1;
  }

  function pickerDisabled(item) {
    // Calendar libraries mark days they do not offer with a class such as "day-disabled".
    return disabled(item) || Boolean(item.closest(':disabled')) || [item, item.parentElement].some((el) => /(?:^|[\s_-])disabled(?:\s|$)/.test(el?.className));
  }

  function fieldText(el) {
    // A button also has a value, which is not the text it shows.
    return clean(el.matches('input, textarea') ? el.value : labelText(el));
  }

  // A date field made of separate month, day and year parts.
  function dateSegments(el) {
    if (!operation.date) return [];
    const group = el.matches('[role=spinbutton]') ? el.closest('[role=group]') ?? el.parentElement : el;
    return [...group.querySelectorAll('[role=spinbutton][aria-valuemax]')].filter(visible);
  }

  // A month has at least 28 numbered days, so the smallest element that holds 28 of them is its calendar.
  const shortestMonth = 28;

  function pickerCalendars(state, days) {
    const counts = new Map();
    for (const day of days) {
      for (let box = day; box; box = composedParent(box)) counts.set(box, (counts.get(box) ?? 0) + 1);
    }
    const groups = new Map();
    for (const day of days) {
      let box = day;
      while (box && counts.get(box) < shortestMonth) box = composedParent(box);
      if (box) groups.set(box, [...groups.get(box) ?? [], day]);
    }
    return [...groups].map(([box, cells]) => ({
      days: cells.map((day) => ({
        index: pickerItem(state, day), day: dayNumber(day), disabled: pickerDisabled(day),
      })),
      dates: cells.map((day) => dayName(day, counts)),
      levels: calendarLevels(state, box, cells),
    }));
  }

  // Collects the attributes that can hold a day's full date.
  function dayName(day, counts) {
    const names = [];
    // An element around several days says nothing about one of them.
    for (let el = day; counts.get(el) === 1; el = composedParent(el)) {
      for (const { name, value } of el.attributes) {
        // Calendars keep the date in one of these attributes, and data attributes have many names.
        if (/^(?:aria-label|title|datetime|data-.+)$/.test(name)) names.push(value.slice(0, 80));
      }
    }
    return clean(names.join(' '));
  }

  // The month name and the arrows are in the calendar or in an element around it.
  function calendarLevels(state, box, days) {
    const levels = [];
    const inline = containsComposed(state.el, box);
    // More than five levels up is usually the whole page.
    for (let area = box; area && area !== documentRoot && levels.length < 5; area = composedParent(area)) {
      if (!inline && containsComposed(area, state.el)) break;
      levels.push(calendarLevel(state, area, days));
    }
    return levels;
  }

  function calendarLevel(state, area, days) {
    const level = { text: '', fields: [], controls: [] };
    let visited = 0;
    for (const { node } of walkTree(area)) {
      // Calendars are small. A larger element is a part of the page around an inline one.
      if (++visited > 20_000) break;
      if (node.nodeType === 3) {
        if (!days.includes(composedParent(node)) && readableText(node)) level.text += ` ${node.nodeValue}`;
      } else if (node instanceof HTMLElement && visible(node)) {
        addCalendarControl(state, node, { level, days });
      }
    }
    level.text = clean(level.text, 400); // A month name comes early in the text.
    return level;
  }

  function addCalendarControl(state, node, { level, days }) {
    if (node.matches('select, input[type=number]') && !sensitive(node)) {
      const shown = node.selectedOptions ? node.selectedOptions[0]?.label ?? '' : node.value;
      level.text += ` ${shown}`;
      const choices = Array.from(node.options ?? [], (option) => clean(option.label));
      level.fields.push({ index: pickerItem(state, node), value: clean(shown), options: choices });
    } else if (node.matches(pickerControls) && !days.some((day) => node.contains(day))) {
      level.controls.push({ index: pickerItem(state, node), name: `${label(node)} ${node.className}` });
    }
  }

  function pickerPause(ms) {
    return new Promise((resolve) => { setTimeout(() => resolve(undefined), ms); });
  }

  // A short interval notices a popup soon after it is drawn without keeping the page busy.
  const pickerPollMs = 50;

  // Reads the open popup. With a patience it first waits for a view that differs from the last one.
  async function readPicker(state) {
    const end = performance.now() + operation.patience;
    let view = pickerView(state);
    if (operation.anywhere && canReadOpenPicker(state, view)) {
      // Plain list items stay out, because any page has many of them.
      state.known = new Set([...state.known].filter((item) => item.matches(`li:not(${pickerOptions})`)));
      view = pickerView(state);
    }
    while (JSON.stringify(view) === state.last && performance.now() < end) {
      await pickerPause(pickerPollMs);
      view = pickerView(state);
    }
    state.last = JSON.stringify(view);
    return view;
  }

  function canReadOpenPicker({ el }, { options, calendars }) {
    return !options.length && !calendars.length && pickerRoots(el).length === 1;
  }

  function pressPicked(state) {
    const item = state.items[operation.index];
    if (!item.isConnected || !visible(item)) return { error: 'The list or calendar changed while it was open. Take a fresh snapshot.' };
    const error = actionError(actionTarget(item));
    if (error) return { error };
    state.pressed = item;
    pressItem(item);
    return { pressed: true };
  }

  // Widgets listen to different parts of a press, so send all of them in the browser's order.
  function pressItem(el) {
    const { left, top, width, height } = el.getBoundingClientRect();
    const mouse = { bubbles: true, cancelable: true, composed: true, detail: 1, clientX: left + width / 2, clientY: top + height / 2 };
    const pointer = { ...mouse, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
    if (el.dispatchEvent(new MouseEvent('mousedown', { ...mouse, buttons: 1 }))) el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', pointer));
    el.dispatchEvent(new MouseEvent('mouseup', mouse));
    activateElement(el);
  }

  function pickerKey(el, key) {
    for (const type of ['keydown', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true, composed: true }));
    }
  }

  function pressPickerKey({ el }) {
    el.focus({ preventScroll: true });
    pickerKey(el, operation.key);
    return { pressed: true };
  }

  // Types into the control itself, or into the search field that its popup focused.
  function typePicked(state) {
    const { el, focus } = state;
    const active = deepActiveElement();
    const candidates = [el, ...el.querySelectorAll('input'), ...(active && active !== focus ? [active] : [])];
    const field = candidates.find((item) => writable(item) && visible(item) && !sensitive(item));
    if (!field) return { typed: false };
    state.typed ??= { field, text: field.isContentEditable ? field.textContent : field.value };
    field.focus({ preventScroll: true });
    setPickerText(field, operation.text);
    return { typed: true };
  }

  function setPickerText(field, text) {
    if (field.isContentEditable) {
      selectEditor(field, false);
      insertByCommand({ text }); // The command sends its own input event.
    } else {
      setNativeValue(field, text);
      field.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    }
    // Older widgets filter on keyup, and date fields read their text on change.
    pickerKey(field, 'Unidentified');
    if (operation.date) field.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Moves a long list by most of its height, because some lists keep only their visible options.
  function scrollPicked({ items }) {
    const area = findScrollableArea(items[operation.index], false);
    if (!area) return { moved: false };
    const before = area.scrollTop;
    if (operation.restart) area.scrollTop = 0;
    else area.scrollTop += area.clientHeight * 0.8; // Keep some options in view so none are skipped.
    // A background tab sends no scroll events, and the list draws its next options on one.
    if (document.hidden) area.dispatchEvent(new Event('scroll'));
    return { moved: area.scrollTop !== before };
  }

  // Sets the year or month field of a calendar.
  function setPicked({ items }) {
    const field = items[operation.index];
    if (field instanceof HTMLSelectElement) {
      field.selectedIndex = Array.from(field.options).findIndex((option) => clean(option.label) === operation.text);
    } else setFillText(field, operation.text);
    for (const type of ['input', 'change']) field.dispatchEvent(new Event(type, { bubbles: true }));
    pickerKey(field, 'Unidentified');
    return { set: true };
  }

  // Steps one part of a segmented date field with the arrow keys until it holds the value.
  async function stepPicked({ items }) {
    const el = items[operation.index];
    const reading = () => Number(el.getAttribute('aria-valuenow') || NaN);
    el.focus({ preventScroll: true });
    let distance = Infinity;
    while (reading() !== operation.value) {
      const before = el.getAttribute('aria-valuenow');
      if (!el.isConnected || !hasFocus(el)) return { set: false };
      pickerKey(el, reading() > operation.value ? 'ArrowDown' : 'ArrowUp');
      await undefined; // Most fields answer before the next task, which a background tab delays.
      // The field answers within a frame or two. Ten short waits are enough for a slow one.
      for (let wait = 0; wait < 10 && el.getAttribute('aria-valuenow') === before; wait++) await pickerPause(pickerPollMs / 5);
      const left = Math.abs(reading() - operation.value);
      if (!(left < distance)) return { set: false };
      distance = left;
    }
    return { set: true };
  }

  // Reports what the control shows after the choice.
  async function checkPicked(state) {
    const { el, pressed } = state;
    const chosen = () => pressed?.isConnected && Boolean(pressed.closest(pickerChosen));
    const end = performance.now() + operation.patience;
    while (performance.now() < end && fieldText(el) === state.text && !chosen()) await pickerPause(pickerPollMs);
    const open = pickerOpen(state);
    // Some widgets show the choice next to a search field, which itself becomes empty.
    const around = el.parentElement?.parentElement ?? el;
    // The text of a control that holds the whole list or calendar names every choice.
    const text = pressed && containsComposed(el, pressed) ? '' : fieldText(el);
    return { text, chosen: Boolean(chosen()), open, around: open ? '' : clean(labelText(around)) };
  }

  function pickerOpen(state) {
    const { options: choices, calendars } = pickerView(state);
    return choices.length + calendars.length > 0;
  }

  function endPicker(state) {
    delete globalThis.__ainsepPicker;
    if (!operation.cancel) return { ended: true };
    if (state.typed) setPickerText(state.typed.field, state.typed.text);
    // Escape could close a dialog around the control if its own popup is closed already.
    if (pickerOpen(state)) pickerKey(state.el, 'Escape');
    return { ended: true };
  }

  const pickerSteps = {
    read: readPicker, press: pressPicked, key: pressPickerKey, type: typePicked, scroll: scrollPicked,
    set: setPicked, step: stepPicked, check: checkPicked, end: endPicker,
  };

  function pick() {
    const state = globalThis.__ainsepPicker;
    return state ? pickerSteps[operation.step](state) : { error: 'The dropdown or calendar is no longer open.' };
  }

  function selectionReceipt(el, matches) {
    if (!el.isConnected) {
      return { dispatched: true, verified: false, observed: 'The page replaced this control. Take a fresh snapshot.' };
    }
    return {
      dispatched: true, verified: matches, selected: Array.from(el.options).filter((option) => option.selected).map((option) => clean(option.label)),
      observed: matches ? 'The requested options are selected.' : 'Selection changed after input.',
    };
  }

  function fileTransfer(Transfer = DataTransfer) {
    const data = new Transfer();
    const staged = globalThis[Symbol.for('ainsep-file-pieces')];
    for (const [index, file] of operation.files.entries()) {
      // A large file was staged on this document beforehand, in pieces that are each valid base64.
      const pieces = file.data === undefined ? staged[index] : [file.data];
      const parts = pieces.map((piece) => Uint8Array.from(atob(piece), (character) => character.charCodeAt(0)));
      data.items.add(new File(parts, file.name, { type: file.mimeType }));
    }
    delete globalThis[Symbol.for('ainsep-file-pieces')];
    return data;
  }

  // Firefox shows synthetic drag data only to the principal that added it. A transfer that this isolated script builds
  // looks empty to the page, so build it with the page's own constructor. Chrome has no such view and needs none.
  function pageDataTransfer() {
    return /** @type {any} */ (window).wrappedJSObject?.DataTransfer ?? DataTransfer;
  }

  // Follows the browser's drag order: a page accepts a drag by cancelling dragover, and only then gets a drop.
  async function dropFiles({ x, y }) {
    const point = { clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true, dataTransfer: fileTransfer(pageDataTransfer()) };
    const accepts = (target, type, relatedTarget = null) => !target.dispatchEvent(new DragEvent(type, { ...point, relatedTarget }));
    let target = openHit(document, x, y);
    accepts(target, 'dragenter');
    accepts(target, 'dragover');
    // Many pages answer dragenter by rendering an overlay that takes the drop. Give it time to appear.
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    const over = openHit(document, x, y);
    if (over && over !== target) {
      accepts(over, 'dragenter', target);
      accepts(target, 'dragleave', over);
      target = over;
    }
    if (!accepts(target, 'dragover')) {
      accepts(target, 'dragleave');
      return { dispatched: true, accepted: false,
        observed: 'Synthetic drag events were dispatched, but nothing accepted them, so no files were dropped. Choose another element or upload to a file input.' };
    }
    const accepted = accepts(target, 'drop');
    return { dispatched: true, accepted,
      observed: accepted ? 'The page accepted the drop. Inspect the page to see what it did with the files.'
        : 'The page allowed the drag but did not handle the drop. Inspect the page before retrying.' };
  }

  function uploadFiles(el) {
    const data = fileTransfer();
    el.files = data.files;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      dispatched: true,
      observed: el.files?.length === data.files.length ? 'The file input reflects the selected attachments.' : 'The page changed the file input after attachment.',
    };
  }

  function chooserUpload() {
    const el = chooserTarget();
    // The chooser belongs to another document, or to an input that the page never inserted.
    if (!el) return { unclaimed: true };
    // The adapter inserted this input only so that this operation could reach it.
    if (operation.detached) el.remove();
    const error = validateUpload(el);
    if (error) return { error };
    return uploadFiles(el);
  }

  function chooserTarget() {
    for (const { node } of walkTree(documentRoot, true)) {
      if (node.nodeType !== 1 || node.getAttribute(chooserAttribute) !== operation.chooserToken) continue;
      node.removeAttribute(chooserAttribute);
      return node;
    }
  }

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

  function treeStart() {
    const root = operation.ref ? globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el : documentRoot;
    if (!root?.isConnected) return { error: 'This reference is no longer available. Take a fresh snapshot.' };
    globalThis.__ainsepDocumentNodes ??= new Map();
    const read = { id: operation.snapshotId, entries: [], nodes: globalThis.__ainsepDocumentNodes,
      filter: operation.filter, maxDepth: operation.depth ?? Infinity };
    for (const [ref, entry] of read.nodes) if (entry.stable && !entry.el.isConnected) read.nodes.delete(ref);
    treeVisit(root, { depth: 0, named: false, flow: {}, text: false }, read);
    keepTreeRead(read);
    return read;
  }

  function keepTreeRead(read) {
    const reads = (globalThis.__ainsepTreeReads ??= new Map());
    reads.set(read.id, read);
    if (reads.size > maxTreeReads) reads.delete(reads.keys().next().value);
  }

  function treeResume({ id, offset }) {
    const read = globalThis.__ainsepTreeReads?.get(id);
    if (!read || read.nodes !== globalThis.__ainsepDocumentNodes || offset >= read.entries.length) {
      return { error: 'This page read expired. Read the page again without a cursor.' };
    }
    return read;
  }

  function treeBytes(node) {
    const json = JSON.stringify(node);
    return treeEncoder.encode(json).length + treeEncoder.encode(JSON.stringify(json)).length + treeNesting;
  }

  function treeStub(node) {
    return {
      role: node.role.slice(0, treeStubLimit),
      ...(node.name && { name: node.name.slice(0, treeStubLimit) }),
      continued: true,
    };
  }

  function treeAncestors(entries, offset, page) {
    let depth = entries[offset]?.depth ?? 0;
    // Reserve half the tree budget for fresh nodes so every continuation can advance.
    const remaining = page.bytes / 2;
    for (let index = offset - 1; index >= 0 && depth > 0; index--) {
      if (entries[index].depth >= depth) continue;
      depth = entries[index].depth;
      const node = treeStub(entries[index].node);
      const bytes = treeBytes(node);
      if (page.bytes - bytes < remaining) {
        page.truncated = true;
        break;
      }
      page.bytes -= bytes;
      page.list.unshift({ depth, node });
    }
  }

    function treeOutput(entry, ref, limit) {
    const node = ref ? { ref, ...entry.node } : { ...entry.node };
    let cut = entry.cut;
    for (const key of ['role', 'name', 'value', 'href']) {
      if (node[key]?.length > limit) {
        node[key] = node[key].slice(0, limit);
        cut = true;
      }
    }
    const box = operation.boxes && entry.el && treeElementBox(entry.el);
    if (box) node.box = box;
    return { node, cut };
  }

  function treeElementBox(el) {
    if (!visible(el)) return undefined;
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return undefined;
    // Keep subpixel layout values without long floating-point tails.
    const round = (value) => Math.round(value * 100) / 100;
    return { x: round(rect.left), y: round(rect.top), width: round(rect.width), height: round(rect.height) };
  }

  // A node waits for the next page. The first node of a page is cut until it fits, so every page advances.
  function treeFit(page, entry, ref) {
    for (let limit = treeTextLimit; ; limit = Math.floor(limit / 2)) {
      const output = treeOutput(entry, ref, Math.max(limit, treeStubLimit));
      const bytes = treeBytes(output.node);
      if (bytes <= page.bytes || limit <= treeStubLimit) return { ...output, bytes };
      if (page.added) return undefined;
    }
  }

  function treeRegister(page, { el, ref }) {
    page.refs.push(ref);
    stableRef(el, ref);
  }

  function treeAdd(page, entry) {
    const usable = Boolean(entry.actionable) && visible(entry.el);
    if (usable && page.refs.length >= treeMaxRefs) return false;
    const ref = usable && (existingRef(entry.el) ?? `${operation.snapshotId}:${page.refs.length + 1}`);
    const fitted = treeFit(page, entry, ref);
    if (!fitted) return false;
    const { node, cut, bytes } = fitted;
    page.bytes -= bytes;
    page.added++;
    page.truncated ||= cut;
    page.list.push({ depth: entry.depth, node });
    if (node.ref) treeRegister(page, { el: entry.el, ref: node.ref });
    return true;
  }

  function treeNest(list) {
    const root = { children: [] };
    const stack = [{ depth: -1, node: root }];
    for (const { depth, node } of list) {
      while (stack.at(-1).depth >= depth) stack.pop();
      (stack.at(-1).node.children ??= []).push(node);
      stack.push({ depth, node });
    }
    return root.children;
  }

  function treePage(read, offset) {
    const title = treeCompact(document.title).slice(0, treeTitleLimit);
    const page = { list: [], refs: [], added: 0, truncated: false, bytes: operation.budget - treeBytes(title) };
    treeAncestors(read.entries, offset, page);
    let next = offset;
    while (next < read.entries.length && treeAdd(page, read.entries[next])) next++;
    return {
      title, tree: treeNest(page.list), refs: page.refs, nodeCount: read.entries.length,
      ...(next < read.entries.length && { nextOffset: next }),
      ...(page.truncated && { truncated: true }),
    };
  }

  function openEngineTree() {
    const nodes = [document, ...readableNodes(document.documentElement)];
    const root = operation.ref && globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el;
    const index = root ? nodes.indexOf(root) : -1;
    if (operation.ref && index < 0) return { error: 'This reference is no longer available. Take a fresh snapshot.' };
    // Chrome's debugger joins by exact DOM identity through this extension-world property.
    document[operation.key] = nodes;
    return root ? { index } : {};
  }

  function engineTreeFacts() {
    const nodes = document[operation.key];
    const splitText = engineSplitText(nodes);
    return { facts: operation.entries.map(({ index, name, value }) => engineNodeFacts(nodes[index], { name, value, splitText })) };
  }

  function engineSplitText(nodes) {
    const parts = new Set();
    const side = { run: { parts: [] } };
    const context = { lines: new Map(), markText: (node) => parts.add(treeCompact(node.nodeValue)) };
    for (const node of nodes) {
      if (node.nodeType !== textNode || !readableText(node)) continue;
      // Use the same rendered text runs as screenshot masking to identify pieces of one secret.
      joinMaskText({ node, text: node.nodeValue.replace(/\s+/g, ' ') }, side, context);
    }
    maskSplitValues(side.run, context);
    return parts;
  }

  function engineNodeFacts(node, { name, value, splitText }) {
    if (node === document) return { name: verifiedEngineText(name, document.title, splitText) };
    if (!node?.isConnected) return {};
    if (node.nodeType === 1) return engineElementFacts(node, { name, value, splitText });
    const el = composedParent(node);
    if (insideSensitive(el)) return { manual: true };
    // The engine can include a control's value in another node's name. Verify both strings through the DOM reader.
    return { name: closestComposed(el, privateText) ? undefined : verifiedEngineText(name, node.nodeValue, splitText) };
  }

  function engineElementFacts(el, { name, value, splitText }) {
    if (insideSensitive(composedParent(el))) return { manual: true };
    const actionable = (el.matches(treeActionable) || svgLink(el)) && visible(el);
    // As in the DOM reader, a sensitive field keeps its label and reference. Its value and content are left out.
    if (sensitive(el)) {
      return { manual: true, actionable, name: verifiedEngineText(name, treeName(el, false).text, splitText) };
    }
    return {
      name: verifiedEngineText(name, treeName(el, true).text, splitText),
      value: verifiedEngineText(value, treeValue(el), splitText),
      href: linkHref(el),
      actionable,
    };
  }

  function verifiedEngineText(text, source, splitText) {
    if (text === undefined) return undefined;
    const masked = treeCompact(text);
    // A space between the halves of a split value compacts to nothing, which would mark every empty name as masked.
    if (!masked || masked !== treeCompact(source)) return undefined;
    return splitText.has(masked) ? '[masked]' : masked;
  }

  function startEngineTree() {
    const anchors = document[operation.key];
    globalThis.__ainsepDocumentNodes ??= new Map();
    const entries = operation.engineEntries.map(({ index, ...entry }) => {
      const node = anchors[index];
      return { ...entry, el: node?.nodeType === 1 ? node : undefined };
    });
    const read = { id: operation.snapshotId, entries, nodes: globalThis.__ainsepDocumentNodes };
    keepTreeRead(read);
    return read;
  }

  function closeEngineTree() {
    delete document[operation.key];
    return {};
  }

  function readTree() {
    const start = operation.engineEntries ? startEngineTree : treeStart;
    const read = operation.cursor ? treeResume(operation.cursor) : start();
    if (read.error) return read;
    return treePage(read, operation.cursor?.offset ?? 0);
  }

  // These elements show no text of their own, or only field values, media and other documents.
  const contentSkipped = `${treeSkipped}, ${treeLeaf}, input, select, [hidden=until-found]`;
  const contentMarks = { b: 'strong', strong: 'strong', i: 'em', em: 'em', s: 'del', del: 'del', code: 'code', kbd: 'code', samp: 'code' };
  // Table sections and columns only group the rows.
  const contentTransparent = new Set(['thead', 'tbody', 'tfoot', 'colgroup', 'col']);
  /** @type {Record<string, (element: any) => {tag: string} | undefined>} */
  const contentElements = {
    a: contentLink, img: contentImage,
    pre: (el) => ({ tag: 'pre', text: composedText(el), language: contentLanguage(el) }),
    br: () => ({ tag: 'br' }), hr: () => ({ tag: 'hr' }), li: () => ({ tag: 'li' }), blockquote: () => ({ tag: 'blockquote' }),
    ul: () => ({ tag: 'ul' }), menu: () => ({ tag: 'ul' }), ol: ({ start }) => ({ tag: 'ol', start }),
    table: (el) => ({ tag: 'table', layout: el.matches('[role=presentation], [role=none]') }),
    tr: () => ({ tag: 'row' }),
    td: ({ colSpan, rowSpan }) => ({ tag: 'cell', colSpan, rowSpan }),
    th: ({ colSpan, rowSpan }) => ({ tag: 'heading-cell', colSpan, rowSpan }),
  };

  // Reads the main content as a flat list of elements and text, which the controller writes as Markdown.
  function readContent() {
    if (document.contentType === 'application/pdf') return { pdf: true }; // The viewer keeps the text out of the page.
    const { source, root } = operation.embedded ? { source: 'body', root: documentRoot } : contentRoot();
    const tokens = [];
    if (!operation.embedded || !undisplayedFrame()) contentNode(root, { style: getComputedStyle(root), tokens });
    maskContentRuns(tokens);
    return { title: pageTextTitle(), source, tokens };
  }

  function canReadRenderedText(root) {
    for (const node of readableNodes(root)) {
      if (node.nodeType !== 1) continue;
      if (elementShadow(node) || node.matches('[inert], [aria-hidden="true"], textarea, select') || sensitive(node)) return false;
    }
    return true;
  }

  function composedText(root) {
    const html = /** @type {HTMLElement} */ (root);
    if (typeof html.innerText === 'string' && visible(root) && canReadRenderedText(root)) {
      return normalizePageText(html.innerText);
    }
    const read = { ...renderedLines(), readable: textReader(true) };
    for (const node of readableNodes(root)) collectRenderedNode(node, read);
    return normalizePageText(read.text());
  }

  function collectRenderedNode(node, { readable, lines, breakLine }) {
    if (node.nodeType === textNode) {
      if (readable(node)) lines.add(node, node.nodeValue);
      return;
    }
    if (node.nodeType !== 1 || !displayAllowed(node)) return;
    if (node.localName === 'br' && !insideSensitive(node)) breakLine();
    else lines.enter(node);
  }

  function renderedLines() {
    let text = '';
    let previous;
    let breaks = 0;
    const lines = textLines(({ flow, parts }) => {
      const part = renderedRun(flow, parts.join(''));
      if (!part) return;
      if (text) text += renderedSeparator(previous, flow, breaks);
      text += part;
      breaks = 0;
      previous = flow;
    });
    return {
      lines,
      breakLine() {
        lines.finish();
        breaks++;
      },
      text() {
        lines.finish();
        return text;
      },
    };
  }

  function renderedSeparator(previous, flow, breaks) {
    if (breaks) return '\n'.repeat(breaks);
    const cell = closestComposed(flow, 'td, th');
    const priorCell = closestComposed(previous, 'td, th');
    if (cell && priorCell && cell !== priorCell && cell.parentElement === priorCell.parentElement) return '\t';
    // Paragraphs have an extra rendered line break; other block boundaries use a single break.
    return flow?.localName === 'p' || previous?.localName === 'p' ? '\n\n' : '\n';
  }

  function renderedRun(flow, raw) {
    // These whitespace modes retain indentation and explicit newlines.
    const preservesWhitespace = flow && (closestComposed(flow, 'pre') || /^(?:pre|break-spaces)/.test(getComputedStyle(flow).whiteSpace));
    // CSS collapses ASCII whitespace in ordinary text. Nonbreaking spaces retain their visible spacing.
    return preservesWhitespace ? raw : raw.replace(/[ \t\n\r\f]+/gu, ' ').trim();
  }

  function normalizePageText(text) {
    return text.toWellFormed()
      // Drop controls that would occupy six bytes in the JSON reply. Keep line breaks and tabs.
      .replace(/[^\P{Cc}\t\n]/gu, '')
      .replace(textPattern, '[masked]');
  }

  function contentRoot() {
    const roots = composedMatches(document, 'main, [role="main"], article');
    let article;
    for (const root of roots) {
      if (!visible(root)) continue;
      const text = composedText(root);
      if (!text.trim()) continue;
      if (!root.matches('article') || root.matches('[role="main"]')) return { source: 'main', root, text };
      if (!article || text.length > article.text.length) article = { source: 'article', root, text };
    }
    return article ?? { source: 'body', root: documentRoot };
  }

  function plainPageText() {
    if (document.contentType === 'application/pdf') return { pdf: true };
    const { offset = 0, maxChars = 20_000 } = operation; // Match the existing paged plain-text reply.
    const { source, root, text = composedText(root) } = contentRoot();
    let end = Math.min(text.length, offset + maxChars);
    // Never divide the two UTF-16 code units of a supplementary character across replies.
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    const truncated = end < text.length;
    return {
      title: pageTextTitle(), source, text: text.slice(offset, end).toWellFormed(),
      offset, totalChars: text.length, truncated, ...(truncated && { nextOffset: end }),
    };
  }

  function pageTextTitle() {
    // Long titles are rare, and this leaves the rest of the reply for content.
    return document.title.slice(0, treeTitleLimit).toWellFormed();
  }

  function contentNode(node, { style, tokens }) {
    if (node.nodeType === 3) contentText(node, { style, tokens }); // 3 is a text node.
    else if (node.nodeType === 1 && pageNode(node) && !node.matches(contentSkipped)) contentElement(node, tokens);
  }

  function contentElement(el, tokens) {
    const style = getComputedStyle(el);
    if (!readableLevel(el, true)) return;
    const token = contentToken(el, style);
    if (['img', 'pre', 'br', 'hr'].includes(token?.tag)) {
      if (style.visibility === 'visible') tokens.push(token);
      return;
    }
    if (token) tokens.push(token);
    for (const child of contentChildren(el)) contentNode(child, { style, tokens });
    if (token) tokens.push({ end: token.tag, ...(token.block && { block: true }) });
  }

  function contentChildren(node) {
    // A closed section keeps only its summary on the page.
    if (node.localName === 'details' && !node.open) return node.querySelectorAll(':scope > summary');
    return composedChildren(node, elementShadow(node));
  }

  const markdownInline = new Set(['a', 'img', ...Object.values(contentMarks)]);

  function maskContentRuns(tokens) {
    let run = [];
    const flush = () => {
      maskMarkdownRun(tokens, run);
      run = [];
    };
    for (const [index, token] of tokens.entries()) {
      if (typeof token === 'string') run.push(index);
      else if (token.block || !markdownInline.has(token.tag ?? token.end)) flush();
    }
    flush();
  }

  function maskMarkdownRun(tokens, run) {
    const joined = run.map((index) => tokens[index]).join('');
    const spans = Array.from(joined.matchAll(textPattern), (match) => ({
      start: match.index, end: match.index + match[0].length,
    }));
    if (!spans.length) return;
    const cursor = { offset: 0, next: 0 };
    for (const index of run) tokens[index] = maskMarkdownPart(tokens[index], spans, cursor);
  }

  function maskMarkdownPart(text, spans, cursor) {
    const start = cursor.offset;
    const end = start + text.length;
    let written = '';
    let remaining = 0;
    for (let span = spans[cursor.next]; span && span.start < end; span = spans[cursor.next]) {
      const first = Math.max(remaining, span.start - start);
      written += text.slice(remaining, first);
      if (span.start >= start) written += '[masked]';
      remaining = span.end - start;
      if (span.end > end) break;
      cursor.next++;
    }
    cursor.offset = end;
    return written + text.slice(remaining);
  }

  function contentText({ nodeValue }, { style, tokens }) {
    if (style.visibility !== 'visible') return;
    // Styles such as pre-wrap keep the line breaks of the text, as in many chats.
    const keepsLines = /^(?:pre|break)/.test(style.whiteSpace);
    // Drop control characters other than tab and newline. JSON would expand each one to a six-byte escape.
    const text = nodeValue.toWellFormed().replace(/[^\P{Cc}\t\n]/gu, '');
    tokens.push(keepsLines ? text : text.replace(/\s+/g, ' '));
  }

  function contentToken(el, { display }) {
    if (contentTransparent.has(el.localName)) return undefined;
    const block = !/^(?:inline|contents|ruby)/.test(display); // Anything else starts a new line.
    const level = el.matches('h1, h2, h3, h4, h5, h6, [role=heading]') && headingLevel(el);
    if (level) return { tag: 'heading', level };
    const mark = contentMarks[el.localName];
    const token = mark ? { tag: mark } : contentElements[el.localName]?.(el);
    if (token) return block ? { ...token, block } : token;
    return block ? { tag: 'div' } : undefined;
  }

  function contentLink(el) {
    // Script links lead nowhere outside the page, so only their text remains.
    if (!/^(?:https?|mailto|tel):/.test(el.href)) return undefined;
    return { tag: 'a', href: el.href, name: clean(el.getAttribute('aria-label') || el.title) };
  }

  function contentImage(el) {
    const name = clean(el.alt);
    const src = el.currentSrc || el.src;
    // An image without a description is decoration. A data URL would repeat the whole file.
    return name ? { tag: 'img', name, src: /^https?:/.test(src) ? src : '' } : undefined;
  }

  function contentLanguage(el) {
    // Highlighters name the language in a class of the block or of the code inside it.
    const names = `${el.className} ${el.querySelector('code')?.className ?? ''}`;
    return /(?:^|\s)lang(?:uage)?-([\w+#-]+)/.exec(names)?.[1];
  }

  function authState() {
    // Match common dedicated auth URL segments without mistaking links to them for a visible challenge.
    const authPath = /(?:^|\/)(?:login|log-in|signin|sign-in|captcha|challenge|verify)(?:\/|$)/i;
    const challengeSelector = [
      'input[type=password]', 'input[autocomplete=one-time-code]',
      'iframe[src*=captcha i]', 'iframe[title*=captcha i]', '[class*=captcha i]',
    ].join(', ');
    const challenge = authPath.test(location.pathname) || Array.from(document.querySelectorAll(challengeSelector)).some(visible);
    // A visible sign-out control is positive evidence when the original login was missed during a redirect.
    const signOut = /^(?:log|sign)\s*out$/i;
    const signedIn = Array.from(document.querySelectorAll('a, button, [role=button]')).some(
      (control) => visible(control) && signOut.test(clean(control.getAttribute('aria-label') || control.textContent)),
    );
    return { challenge, signedIn };
  }

  const syntheticInputChecks = new Set([
    'focus-sensitive', 'key-focus', 'key-verify', 'typed-enter-check', 'coordinate-point',
    'pointer-inspect', 'pointer-point', 'picture-point',
  ]);
  const handlers = new Map([
    ['form-field', fillField],
    ['auth-state', authState],
    ['read-tree', readTree],
    ['engine-tree-open', openEngineTree],
    ['engine-tree-facts', engineTreeFacts],
    ['engine-tree-close', closeEngineTree],
    ['read-content', readContent],
    ['fetched-html', fetchedHtmlTokens],
    ['read-text', plainPageText],
    ['read-find', findText],
    ['rank-find', rankFind],
    ['pattern-find', patternFind],
    ['select-elements', selectElements],
    ['share-selection', selectedText],
    ['share-context-element', contextElement],
    ['share-pick-start', pagePicker],
    ['share-pick-stop', dismissPagePicker],
    ['wait-probe', findText],
    ['extract', extract],
    ['collect-start', collectStart],
    ['collect-step', collectStep],
    ['collect-stop', collectStop],
    ['verify-ref', verifyRef],
    ['verify-selector', verifySelector],
    ['read-ref', readRef],
    ['highlight-show', showHighlight],
    ['highlight-clear', updateHighlight],
    ['highlight-visibility', updateHighlight],
    ['deliver-ref', deliverElement],
    ['dismiss-scan', dismissScan],
    ['dismiss-gone', dismissalGone],
    ['focus-sensitive', focusSensitive],
    ['typed-enter-check', typedEnterTarget],
    ['typed-enter-page', typedEnterTarget],
    ['typed-enter-clear', clearTypedValue],
    ['coordinate-point', coordinatePoint],
    ['pointer-inspect', pointer],
    ['pointer-point', pointer],
    ['record-stop', stopRecording],
    ['record-start', startRecording],
    ['check', checkPage],
    ['picture-point', picturePoint],
    ['mask', mask],
    ['embedded-capture-selection', embeddedCaptureSelection],
    ['snapshot', snapshot],
    ['change-start', changeStart],
    ['change-report', changeReport],
    ['scroll-inspect', scroll],
    ['scroll', scroll],
    ['upload-chooser', chooserUpload],
    ['pick', pick],
  ]);
  // The checked Firefox inputs run a separate fixed function in this same isolated document world.
  if (syntheticInputChecks.has(operation.kind)) globalThis.__ainsepDescribeSyntheticTarget = syntheticTargetDescription;
  return (handlers.get(operation.kind) ?? act)();
}
