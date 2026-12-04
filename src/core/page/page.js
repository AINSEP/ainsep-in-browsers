// Chrome serializes this function and executes it in the extension's isolated world.
export function operateOnDocument(operation) {
  if (location.origin !== operation.origin) return { error: 'The page changed to a different site.' };

  const textPattern = /\b(?:\d[ -]?){13,19}\b|\b(?:sk-[a-z0-9_-]{12,}|Bearer\s+[a-z0-9_.-]{12,})\b/gi;
  const fieldPattern = /(?:password|passcode|one.time.code|verification.code|security.code|card.number|cc-\w|cvv|cvc|credit.card|api.key|access.token|private.key|seed.phrase|routing.number|secret|(?:^|[\s_-])(?:pin|otp|ssn)(?:$|[\s_-]))/i;
  const privateText = 'script, style, noscript, input, textarea, select, [contenteditable]';
  const documentRoot = document.body ?? document.documentElement;

  function clean(text, limit = 160) {
    return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit + 80)
      .replace(textPattern, '[masked]')
      .slice(0, limit);
  }

  function shadowRoot(el) {
    return el.shadowRoot ?? (el instanceof HTMLElement ? globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) : null);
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
    const stack = [{ nodes: [root].values(), privateScope: false }];
    while (stack.length) {
      const level = stack.at(-1);
      const next = level.nodes.next();
      if (next.done) {
        stack.pop();
        continue;
      }
      const node = next.value;
      if (!node) continue;
      const shadow = node.nodeType === 1 ? shadowRoot(node) : null;
      const closed = shadow?.mode === 'closed';
      yield { node, privateScope: level.privateScope, closed };
      if (closed && !includeClosed) continue;
      const assigned = node.localName === 'slot' ? node.assignedNodes?.() : null;
      const children = assigned?.length ? assigned : (shadow ?? node).childNodes;
      if (children?.length) stack.push({ nodes: children.values(), privateScope: level.privateScope || closed });
    }
  }

  function displayAllowed(el) {
    if (!el.isConnected || getComputedStyle(el).visibility !== 'visible') return false;
    for (let ancestor = el; ancestor; ancestor = composedParent(ancestor)) {
      const style = getComputedStyle(ancestor);
      if (ancestor.matches('[hidden], [inert], [aria-hidden="true"]') || style.opacity === '0' || style.display === 'none') return false;
    }
    return true;
  }

  function visible(el) {
    return displayAllowed(el) && [...el.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0);
  }

  function basicSensitive(el) {
    return el.matches('input[type=password], input[type=file], input[type=hidden]')
      || fieldPattern.test([el.getAttribute('autocomplete'), el.getAttribute('name'), el.id, el.getAttribute('aria-label'),
        el.getAttribute('placeholder')].join(' '));
  }

  function labelReferences(el) {
    const ids = el.getAttribute('aria-labelledby')?.trim();
    if (!ids) return [];
    const root = el.getRootNode?.() ?? document;
    return ids.split(/\s+/).slice(0, 12)
      .map((id) => root.getElementById(id)).filter(Boolean);
  }

  function labelText(el, allowHidden = false) {
    let value = '';
    let visited = 0;
    for (const { node } of walkTree(el)) {
      if (++visited > 500 || value.length >= 240) break;
      if (node.nodeType !== 3) continue;
      const parent = composedParent(node);
      if (!parent || closestComposed(parent, privateText) || (!allowHidden && !displayAllowed(parent))) continue;
      value += ' ' + (node.nodeValue ?? '').slice(0, 320);
    }
    return value.trim();
  }

  function sensitive(el) {
    return basicSensitive(el) || [...labelReferences(el), ...Array.from(el.labels ?? [])]
      .some((reference) => fieldPattern.test(labelText(reference, true)));
  }

  function role(el) {
    return el.getAttribute('role')?.trim().split(/\s+/)[0] || ({
      A: 'link', BUTTON: 'button', SELECT: el.multiple || el.size > 1 ? 'listbox' : 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button',
      INPUT: ({ button: 'button', submit: 'button', checkbox: 'checkbox', radio: 'radio', reset: 'button', file: 'file input' })[el.type] ?? 'textbox',
    })[el.tagName] || (el.isContentEditable ? 'textbox' : 'control');
  }

  function label(el) {
    return clean(labelReferences(el).map((reference) => labelText(reference, true)).filter(Boolean).join(' ')
      || el.getAttribute('aria-label')
      || Array.from(el.labels ?? [], (reference) => labelText(reference)).filter(Boolean).join(' ')
      || el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder')
      || (el.isContentEditable || el instanceof HTMLSelectElement ? '' : labelText(el))
      || (el instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(el.type) ? el.value : '')
      || el.getAttribute('name') || role(el));
  }

  function options(el) {
    return el instanceof HTMLSelectElement
      ? Array.from(el.options).filter((option) => !option.disabled && !option.closest('optgroup[disabled]'))
      : [];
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

  function description(el) {
    const target = closestComposed(el, 'a, area');
    const form = el.form ?? el.closest('form');
    const submits = (el instanceof HTMLButtonElement || el instanceof HTMLInputElement)
      && ['submit', 'image'].includes(el.type);
    const destination = target?.href || (submits ? (el.getAttribute('formaction') ? el.formAction : form?.action) : '') || '';
    return {
      role: role(el),
      label: label(el),
      disabled: el.matches(':disabled') || Boolean(closestComposed(el, '[aria-disabled="true"]')),
      sensitive: sensitive(el),
      credentialForm: Boolean(submits && form?.querySelector('input[type=password], [autocomplete="one-time-code"], [autocomplete^="cc-"]')),
      destination,
      checked: checkboxState(el) ?? (el instanceof HTMLInputElement && el.type === 'radio' ? el.checked : undefined),
      expanded: el.getAttribute('aria-expanded'),
      multiple: Boolean(el.multiple),
      choices: el instanceof HTMLSelectElement ? options(el).map((option) => [clean(option.label), option.value]) : undefined,
    };
  }

  function needsManualAction(label) {
    // Zero-width characters could otherwise split a phrase that still reads as one.
    label = String(label ?? '').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
    return /\b(pay now|buy now|place order|send money|(?:confirm|make|submit) (?:a )?payment|(?:confirm|complete) (?:purchase|checkout)|grant access|authorize app)\b/i.test(label);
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
    if (node instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(node.type)) {
      if (captionDisplayed(node) && [...node.getClientRects()].some(hasArea)) return node.value;
    }
    if (node.nodeType !== 3) return '';
    const parent = composedParent(node);
    if (!parent || closestComposed(parent, privateText) || !captionDisplayed(parent)) return '';
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].some(hasArea) ? node.nodeValue : '';
  }

  function manualCaption(el) {
    const parts = [];
    let length = 0;
    let visited = 0;
    for (const { node } of walkTree(el, true)) {
      if (++visited > 500 || length >= 240) break;
      // Collapse whitespace first so indentation or padding cannot use up the text budget.
      const part = captionPart(node).replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/\s+/g, ' ').slice(0, 240);
      if (!part.trim()) continue;
      parts.push(part);
      length += part.length + 1;
    }
    // Text runs can split either words or their separators.
    return needsManualAction(clean(parts.join(' '), 240)) || needsManualAction(clean(parts.join(''), 240));
  }

  function actionTarget(el, info = description(el)) {
    return { ...info, manualAction: needsManualAction(info.label) || manualCaption(el) };
  }

  function actionError(info, allowFileInput = false) {
    if (info.disabled) return 'The element is disabled.';
    if ((info.sensitive && !allowFileInput) || info.credentialForm) return 'Complete this sensitive action manually.';
    if (info.destination) {
      const destination = new URL(info.destination, location.href);
      if (destination.origin !== location.origin || !['http:', 'https:'].includes(destination.protocol)) {
        return 'Share the destination site separately or open it yourself.';
      }
    }
    if (info.manualAction) return 'Complete this action manually.';
  }

  function readableText(node) {
    const el = composedParent(node);
    if (!el || !displayAllowed(el) || closestComposed(el, privateText)) return false;
    for (let ancestor = el; ancestor; ancestor = composedParent(ancestor)) {
      if (sensitive(ancestor)) return false;
    }
    if ([...el.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0)) return true;
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0);
  }

  function excerpt() {
    let result = '';
    let visited = 0;
    let textNodes = 0;
    for (const { node } of walkTree(documentRoot)) {
      if (++visited > 8000 || result.length >= 2400) break;
      if (node.nodeType !== 3) continue;
      if (++textNodes > 1000) break;
      if (!readableText(node)) continue;
      const value = clean(node.nodeValue, 280);
      if (value) result += (result ? ' ' : '') + value;
    }
    return clean(result, 2400);
  }

  function textMatches(query, limit) {
    const matches = [];
    const seen = new Set();
    const term = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const scanLength = 1800;
    let omitted = false;
    const append = (value, ref) => {
      const index = value.search(term);
      if (index < 0) return;
      const start = Math.max(0, index - 40);
      const excerpt = value.slice(start, start + 240).trim();
      if (seen.has(excerpt)) return;
      seen.add(excerpt);
      matches.push({ text: excerpt, ...(ref ? { ref } : {}) });
    };

    for (const [ref, { el, signature }] of globalThis.__ainsepDocumentNodes ?? []) {
      if (!visible(el) || sensitive(el) || signature !== JSON.stringify(description(el))) continue;
      append(label(el), ref);
      if (matches.length === limit) return { matches, omitted: true };
    }

    let visited = 0;
    let textNodes = 0;
    for (const { node } of walkTree(documentRoot)) {
      if (++visited > 12_000) return { matches, omitted: true };
      if (node.nodeType !== 3) continue;
      if (++textNodes > 1800) return { matches, omitted: true };
      if (!readableText(node)) continue;
      const raw = node.nodeValue;
      omitted ||= raw.length > scanLength;
      append(clean(raw.slice(0, scanLength + 80), scanLength));
      if (matches.length === limit) return { matches, omitted: true };
    }
    return { matches, omitted };
  }

  function isPointerBoundary(el, includeOpen = true) {
    const root = shadowRoot(el);
    return el.matches('iframe, frame, fencedframe, object, embed, portal, img[usemap]')
      || Boolean(root && (includeOpen || root.mode === 'closed'));
  }

  function openHit(doc, x, y) {
    let hit = doc.elementFromPoint(x, y);
    for (let depth = 0; hit?.shadowRoot && depth < 80; depth++) {
      const nested = hit.shadowRoot.elementFromPoint(x, y);
      if (!nested || hit === nested || !containsComposed(hit, nested)) break;
      hit = nested;
    }
    return hit;
  }

  function hasFocus(el) {
    return (el.getRootNode?.() ?? document).activeElement === el && !shadowRoot(el)?.activeElement;
  }

  function approvedKeyTarget(el, signature) {
    if (!hasFocus(el) || !el.isConnected) return false;
    const info = description(el);
    return signature === JSON.stringify(info) && !actionTarget(el, info).manualAction;
  }

  function hitPoint(el, { clickGesture = false, frameLocal = false, native = false, forAct = false } = {}) {
    const bounds = el.getBoundingClientRect();
    const left = Math.max(0, bounds.left);
    const top = Math.max(0, bounds.top);
    const right = Math.min(innerWidth, bounds.right);
    const bottom = Math.min(innerHeight, bounds.bottom);
    if (right <= left || bottom <= top) return null;
    let x = (left + right) / 2;
    let y = (top + bottom) / 2;
    let target = el;
    let owner = window;
    while (true) {
      const viewport = owner.visualViewport;
      if (native && viewport && (viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop)) return null;
      const hit = openHit(owner.document, x, y);
      if (!hit || !containsComposed(target, hit)) return null;
      if (native && !forAct && target === el && isPointerBoundary(hit)) {
        return { error: 'The pointer would enter a frame or control without a verified target.' };
      }
      if (native && !forAct && target === el) {
        for (let descendant = hit; descendant && descendant !== el; descendant = composedParent(descendant)) {
          if (sensitive(descendant)) return { error: 'The pointer would enter a sensitive control.' };
        }
      }
      if (clickGesture && target === el) {
        const interactive = closestComposed(hit, [
          'a, area, button, input, textarea, select, option, summary, label, video[controls], audio[controls]',
          '[contenteditable]:not([contenteditable=false]), [role=button], [role=link], [role=checkbox], [role=radio]',
          '[role=menuitem], [role=menuitemcheckbox], [role=switch], [role=listbox], [role=option], [role=tab], [role=textbox]',
        ].join(', '));
        if ((interactive && interactive !== el) || (el instanceof HTMLLabelElement && el.control)) {
          return { error: 'The pointer would activate a different control. Select that control from the snapshot.' };
        }
      }
      if (frameLocal || owner === owner.top) return { x, y };
      target = owner.frameElement;
      if (!target) return null;
      // Frame rectangles only map to viewport coordinates when their ancestors preserve scale and orientation.
      for (let ancestor = target; native && ancestor; ancestor = composedParent(ancestor)) {
        const style = owner.parent.getComputedStyle(ancestor);
        if (style.transform !== 'none' || (style.rotate && style.rotate !== 'none')
          || (style.scale && style.scale !== 'none') || (style.zoom && !['1', 'normal'].includes(style.zoom))) return null;
      }
      const frame = target.getBoundingClientRect();
      x += frame.left + target.clientLeft;
      y += frame.top + target.clientTop;
      owner = owner.parent;
    }
  }

  if (operation.kind === 'read-find' || operation.kind === 'wait-probe') {
    if (operation.kind === 'wait-probe' && operation.ref) {
      const reference = globalThis.__ainsepDocumentNodes?.get(operation.ref);
      if (!reference) return { error: 'This reference is no longer available. Take a fresh snapshot.' };
      const matched = visible(reference.el);
      if (matched && reference.signature !== JSON.stringify(description(reference.el))) {
        return { error: 'The target changed. Take a fresh snapshot.' };
      }
      return { matched, omitted: false };
    }

    const query = String(operation.query ?? '').trim().replace(/\s+/g, ' ');
    if (!query || query.length > 180) return { error: 'Provide a short literal search term.' };
    const result = textMatches(query, operation.kind === 'wait-probe' ? 1 : 10);
    if (operation.kind === 'wait-probe') return { matched: result.matches.length > 0, omitted: !result.matches.length && result.omitted };
    return { title: clean(document.title), ...result };
  }

  if (operation.kind === 'extract') {
    let root = documentRoot;
    if (operation.ref) {
      const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
      if (!entry?.el || !visible(entry.el) || entry.signature !== JSON.stringify(description(entry.el))) {
        return { error: 'The extraction target changed. Take a fresh snapshot.' };
      }
      root = entry.el;
      if (sensitive(root) || closestComposed(root, privateText)) return { error: 'This element requires manual inspection.' };
    }

    const encoder = new TextEncoder();
    const fieldBudget = Math.floor(3800 / operation.fields.length);
    const matches = (value, match) => !match || value.toLocaleLowerCase().includes(match);
    const results = [];
    const omitted = [];
    for (const { name, kind, match } of operation.fields) {
      const query = match?.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
      let limited = false;
      let consumed = 0;
      const parts = [];
      function add(part) {
        const bytes = encoder.encode(JSON.stringify(part)).length + 1;
        if (consumed + bytes > fieldBudget) {
          limited = true;
          return false;
        }
        consumed += bytes;
        parts.push(part);
        return true;
      }

      if (kind === 'title') {
        results.push([name, clean(document.title, 160)]);
        continue;
      }

      let visited = 0;
      for (const { node } of walkTree(root)) {
        if (++visited > 7200) {
          limited = true;
          break;
        }
        if (kind === 'text') {
          if (node.nodeType !== 3 || !readableText(node)) continue;
          const text = clean(node.nodeValue, 400);
          if (text && matches(text, query) && !add(text)) break;
          if (node.nodeValue.length > 400) limited = true;
          continue;
        }
        if (node.nodeType !== 1) continue;
        if (kind === 'headings' && (node.matches('h1, h2, h3, h4, h5, h6, [role=heading]'))) {
          if (!visible(node) || sensitive(node)) continue;
          const text = clean(node.getAttribute('aria-label') || labelReferences(node).map((el) => labelText(el)).join(' ') || labelText(node), 160);
          const level = Number(node.getAttribute('aria-level') ?? node.localName.slice(1));
          if (text && matches(text, query) && !add({ text, ...(level >= 1 && level <= 6 && Number.isInteger(level) && { level }) })) break;
        }
        if (kind === 'links' && node.matches('a[href], area[href]')) {
          if (!visible(node) || sensitive(node) || !URL.canParse(node.href, location.href)) continue;
          const url = new URL(node.href, location.href);
          const text = label(node);
          if (url.origin !== location.origin || url.username || url.password || !['http:', 'https:'].includes(url.protocol)
            || url.pathname.startsWith('//') || clean(url.pathname, 200) !== url.pathname || !matches(text, query)) continue;
          if (!add({ text, path: url.pathname })) break;
        }
        if (kind === 'table' && node.localName === 'table') {
          if (!visible(node) || sensitive(node)) continue;
          const label = clean(node.getAttribute('aria-label') || labelReferences(node).map((el) => labelText(el)).join(' ')
            || (node.caption && labelText(node.caption)), 160);
          if (!matches(label, query)) continue;
          const rows = Array.prototype.slice.call(node.rows, 0, 80).filter((row) => visible(row));
          if (rows.length > 8 || node.rows.length > 80) limited = true;
          for (const row of rows.slice(0, 8)) {
            const cells = Array.prototype.slice.call(row.cells, 0, 80).filter((cell) => visible(cell));
            if (cells.length > 8 || row.cells.length > 80) limited = true;
            if (!add(cells.slice(0, 8).map((cell) => sensitive(cell) ? '' : clean(labelText(cell), 120)))) break;
          }
          break;
        }

        if (parts.length >= 12) {
          limited = true;
          break;
        }
      }
      if (limited) omitted.push(name);
      results.push([name, kind === 'text' ? parts.join(' ') : parts]);
    }
    return { fields: Object.fromEntries(results), omitted };
  }

  if (operation.kind === 'verify-ref') {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!entry?.el) return { error: 'This reference is no longer available. Take a fresh snapshot.' };
    const { el } = entry;
    const shown = visible(el);
    if (operation.condition === 'visible' || operation.condition === 'hidden') {
      return { matched: shown === (operation.condition === 'visible') };
    }
    if (!shown) return { matched: false };
    const info = description(el);
    // The requested state can change since the snapshot, so verify identity without requiring that state to match.
    const { disabled, checked, expanded, ...identity } = info;
    const { disabled: wasDisabled, checked: wasChecked, expanded: wasExpanded, ...previous } = JSON.parse(entry.signature);
    if (JSON.stringify(identity) !== JSON.stringify(previous)) return { error: 'The element changed. Take a fresh snapshot.' };
    if (operation.condition === 'enabled' || operation.condition === 'disabled') {
      return { matched: disabled === (operation.condition === 'disabled') };
    }
    if (operation.condition === 'checked' || operation.condition === 'unchecked') {
      if (typeof checked !== 'boolean' && checked !== 'mixed') return { error: 'This control does not report a checked state.' };
      return { matched: checked === (operation.condition === 'checked') };
    }
    if (info.sensitive || info.credentialForm || el.matches('input[type=password], input[type=file], input[type=hidden]')) {
      return { error: 'Sensitive field values require manual verification.' };
    }
    if (el.isContentEditable) return { matched: el.textContent === operation.value };
    if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && ['text', 'search', 'email', 'url', 'tel', 'number'].includes(el.type))) {
      return { matched: el.value === operation.value };
    }
    return { error: 'Choose an editable text field to verify its value.' };
  }

  if (operation.kind === 'page-metrics') {
    const navigation = performance.getEntriesByType('navigation')[0];
    const metric = (value) => Number.isFinite(value) && value > 0 ? Math.min(3_600_000, Math.round(value)) : undefined;
    const resourceTypes = { script: 0, stylesheet: 0, image: 0, request: 0, frame: 0, other: 0 };
    const group = { script: 'script', css: 'stylesheet', link: 'stylesheet', img: 'image', image: 'image',
      fetch: 'request', xmlhttprequest: 'request', iframe: 'frame', frame: 'frame' };
    const resources = performance.getEntriesByType('resource');
    for (const entry of resources.slice(0, 500)) {
      resourceTypes[Object.hasOwn(group, entry.initiatorType) ? group[entry.initiatorType] : 'other']++;
    }
    return {
      readyState: document.readyState,
      viewport: { width: Math.round(visualViewport?.width ?? innerWidth), height: Math.round(visualViewport?.height ?? innerHeight) },
      ...(navigation && { timingMs: { responseStart: metric(navigation.responseStart),
        domInteractive: metric(navigation.domInteractive), domContentLoaded: metric(navigation.domContentLoadedEventEnd),
        load: metric(navigation.loadEventEnd) } }),
      resourceTypes, sampledResources: Math.min(resources.length, 500), sampleLimited: resources.length > 500,
    };
  }

  if (operation.kind === 'read-ref') {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!entry?.el || !visible(entry.el)) return { error: 'The element is no longer visible. Take a fresh snapshot.' };
    const { el } = entry;
    const info = description(el);
    if (entry.signature !== JSON.stringify(info)) return { error: 'The element changed. Take a fresh snapshot.' };
    const manual = info.sensitive || info.credentialForm;
    const data = { tag: el.tagName.toLowerCase(), role: info.role,
      label: manual ? 'Sensitive field' : info.label, disabled: info.disabled, manual };
    if (manual) return data;

    const bool = (value, fallback) => value === 'true' ? true : value === 'false' ? false : fallback;
    const selected = bool(el.getAttribute('aria-selected'), el instanceof HTMLOptionElement ? el.selected : undefined);
    const required = bool(el.getAttribute('aria-required'), el.required);
    const readOnly = bool(el.getAttribute('aria-readonly'), el.readOnly);
    const link = closestComposed(el, 'a[href], area[href]');
    let href;
    if (link && URL.canParse(link.href, location.href)) {
      const target = new URL(link.href, location.href);
      if (target.origin === location.origin && ['http:', 'https:'].includes(target.protocol)
        && !target.pathname.startsWith('//') && clean(target.pathname, 240) === target.pathname) href = target.pathname;
    }
    return {
      ...data, href, selected, required, readOnly,
      checked: info.checked,
      expanded: bool(info.expanded),
      inputType: el instanceof HTMLInputElement ? el.type : undefined,
    };
  }

  if (operation.kind === 'pointer-inspect' || operation.kind === 'pointer-point') {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!entry?.el || !visible(entry.el)) return { error: 'The pointer target is no longer available. Take a fresh snapshot.' };
    const info = description(entry.el);
    const signature = JSON.stringify(info);
    if (entry.signature !== signature || (operation.kind === 'pointer-point' && operation.signature !== signature)) {
      return { error: 'The pointer target changed. Take a fresh snapshot.' };
    }
    const forAct = operation.forAct === true;
    const clickGesture = !forAct && ['click', 'double', 'right'].includes(operation.action);
    const error = clickGesture || forAct ? actionError(actionTarget(entry.el, info), forAct && operation.action === 'upload' && entry.el.type === 'file')
      : (info.disabled || info.sensitive || info.credentialForm ? 'This pointer target requires manual interaction.' : undefined);
    if (error) return { error };
    if (!forAct && isPointerBoundary(entry.el, false)) return { error: 'Select a specific control instead of its frame or container.' };
    if (operation.kind === 'pointer-inspect') return { label: info.label, role: info.role, signature };
    if (operation.reveal) entry.el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const point = hitPoint(entry.el, { clickGesture, frameLocal: operation.frameLocal === true, native: true, forAct });
    return point ?? { error: 'The pointer target is covered, out of view, or in a transformed frame.' };
  }

  if (operation.kind === 'record-stop') {
    if (globalThis.__ainsepRecorder?.id === operation.recordingId) {
      globalThis.__ainsepRecorder.abort.abort();
      delete globalThis.__ainsepRecorder;
    }
    return { stopped: true };
  }

  if (operation.kind === 'record-start') {
    globalThis.__ainsepRecorder?.abort.abort();
    const abort = new AbortController();
    const id = operation.recordingId;
    globalThis.__ainsepRecorder = { abort, id };
    const events = { signal: abort.signal, capture: true };
    const selector = 'a[href], button, input, textarea, select, summary, [contenteditable=true], [role=button], [role=link], [role=checkbox], [role=radio], [role=menuitem], [role=tab], [role=textbox]';
    const report = (el, action, option) => {
      if (!visible(el) || shadowRoot(el)?.mode === 'closed') return;
      const info = actionTarget(el);
      if ((info.sensitive && el.type !== 'file') || info.credentialForm || info.manualAction) return;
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
    let visited = 0;
    for (const { node } of walkTree(documentRoot)) {
      if (++visited > 20_000) break;
      if (node.shadowRoot) observeChanges(node.shadowRoot);
    }
    document.addEventListener('focusin', (event) => {
      if (!event.isTrusted) return;
      for (const item of event.composedPath()) {
        if (item instanceof ShadowRoot && item.mode === 'open') observeChanges(item);
      }
    }, events);
    return { recording: true };
  }

  if (operation.kind === 'check') {
    const phrase = operation.phrase.toLocaleLowerCase();
    const title = clean(document.title);
    const body = (document.body?.innerText ?? '').slice(0, 80_000).toLocaleLowerCase();
    return { title, matched: title.toLocaleLowerCase().includes(phrase) || body.includes(phrase) || textMatches(phrase, 1).matches.length > 0 };
  }

  if (operation.kind === 'picture-point') {
    const picture = globalThis.__ainsepPicture;
    const viewport = visualViewport;
    const { x, y } = operation.point;
    if (picture?.id !== operation.pictureId || picture.changed || picture.observer.takeRecords().length
      || document.visibilityState !== 'visible' || viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop
      || !picture.geometry || picture.geometry.some((value, index) => value !== [viewport.width, viewport.height, viewport.pageLeft, viewport.pageTop][index])) {
      if (picture?.id === operation.pictureId) picture.invalidate();
      return { error: 'The screenshot or viewport changed. Take a new screenshot.' };
    }
    if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) return { error: 'The point is outside the viewport.' };

    // An expanded CSS margin also covers the rounded edges of the rendered screenshot masks.
    const pad = 10 + 5 * Math.max(1, viewport.width / 900, viewport.height / 900);
    const end = operation.otherPoint ?? operation.point;
    function intersects([left, top, width, height]) {
      let enter = 0;
      let exit = 1;
      for (const [start, finish, min, max] of [[x, end.x, left - pad, left + width + pad],
        [y, end.y, top - pad, top + height + pad]]) {
        const delta = finish - start;
        if (!delta) {
          if (start < min || start > max) return false;
          continue;
        }
        const first = (min - start) / delta;
        const second = (max - start) / delta;
        enter = Math.max(enter, Math.min(first, second));
        exit = Math.min(exit, Math.max(first, second));
      }
      return enter <= exit;
    }
    if (picture.rects.some(intersects)) return { error: 'The pointer would enter a masked part of the screenshot.' };

    const hit = openHit(document, x, y);
    if (!hit || !visible(hit)) return { error: 'The screenshot point has no visible target.' };
    let target;
    for (let el = hit; el; el = composedParent(el)) {
      if (isPointerBoundary(el, false) || el.matches('canvas, video, input, textarea, select, [contenteditable], [role=textbox]')
        || (el instanceof HTMLLabelElement && el.control) || sensitive(el)) {
        return { error: 'The screenshot point requires manual interaction.' };
      }
      if (el.matches('a, area, button, summary, [role], [draggable=true]')) {
        const info = actionTarget(el);
        const error = actionError(info);
        if (error) return { error };
        target ??= info;
      }
    }
    const info = target ?? actionTarget(hit);
    const error = actionError(info);
    if (error) return { error };
    const signature = JSON.stringify(info);
    const existing = picture.points.get(operation.slot);
    if (existing && (existing.hit !== hit || existing.signature !== signature)) {
      return { error: 'The visible target changed. Take a new screenshot.' };
    }
    if (!existing) picture.points.set(operation.slot, { hit, signature });
    return { x, y, label: info.label, role: info.role };
  }

  if (operation.kind === 'mask') {
    const viewport = visualViewport;
    const maskSelector = 'input, textarea, select, [contenteditable], iframe, frame, fencedframe, object, embed, portal, canvas, video';
    const fullPage = operation.fullPage;
    const previous = globalThis.__ainsepFullPageCapture;
    if (fullPage?.phase === 'position') return { x: scrollX, y: scrollY };
    if (fullPage?.phase === 'cancel') {
      if (previous?.id === fullPage.id) previous.close();
      return { cancelled: true };
    }
    const changed = 'The page shifted during full-page capture. Try a viewport screenshot.';
    const starting = fullPage?.phase === 'start';
    const finishing = fullPage?.phase === 'finish';
    if (starting) previous?.close();
    if (finishing && (previous?.id !== fullPage.id || previous.changed || previous.observer.takeRecords().length)) {
      return { error: changed };
    }
    const scroller = fullPage && document.scrollingElement;
    const documentSize = scroller && { width: scroller.scrollWidth, height: scroller.scrollHeight };
    const x = viewport.pageLeft;
    const y = viewport.pageTop;
    if (fullPage && (!documentSize || document.visibilityState !== 'visible' || viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop
      || innerWidth !== viewport.width || innerHeight !== viewport.height || x !== scrollX || y !== scrollY)) {
      return { error: 'Full-page capture requires a visible, unzoomed document without layout-affecting scrollbars.' };
    }
    if (fullPage && (document.fonts.status !== 'loaded' || document.getAnimations().some((animation) => animation.pending || animation.playState === 'running'))) {
      return { error: 'Full-page capture requires a stable document without running animations or loading fonts.' };
    }
    const geometry = [];
    const watchedMasks = [];
    const roots = [];
    const boxCoordinates = (boxes) => Array.from(boxes, ({ left, top, right, bottom }) => [left, top, right, bottom]);
    const width = documentSize?.width ?? viewport.width;
    const height = documentSize?.height ?? viewport.height;
    const shiftX = fullPage ? scrollX : -viewport.offsetLeft;
    const shiftY = fullPage ? scrollY : -viewport.offsetTop;
    let selection;
    let elementGeometry;
    let target;
    if (operation.elementRef) {
      const entry = globalThis.__ainsepDocumentNodes?.get(operation.elementRef);
      if (!entry?.el || !visible(entry.el)) return { error: 'The screenshot element is no longer visible. Take a fresh snapshot.' };
      const info = description(entry.el);
      if (entry.signature !== JSON.stringify(info)) return { error: 'The screenshot element changed. Take a fresh snapshot.' };
      if (info.sensitive || info.credentialForm || closestComposed(entry.el, maskSelector)) {
        return { error: 'Choose a visible element outside a masked region.' };
      }
      const { left, top, right, bottom } = entry.el.getBoundingClientRect();
      const x = Math.max(0, Math.floor(left - viewport.offsetLeft));
      const y = Math.max(0, Math.floor(top - viewport.offsetTop));
      const width = Math.min(viewport.width, Math.ceil(right - viewport.offsetLeft)) - x;
      const height = Math.min(viewport.height, Math.ceil(bottom - viewport.offsetTop)) - y;
      if (width <= 0 || height <= 0) return { error: 'Scroll the screenshot element into view before capturing it.' };
      selection = { x, y, width, height };
      elementGeometry = [left, top, right, bottom];
      target = { role: info.role, label: info.label };
    }
    const rects = [];
    let picture;
    if (operation.pictureId) {
      picture = globalThis.__ainsepPicture;
      if (picture?.id !== operation.pictureId) {
        picture?.invalidate();
        const state = { id: operation.pictureId, points: new Map(), roots: new WeakSet(), changed: false };
        state.invalidate = () => {
          state.changed = true;
          state.observer.disconnect();
          state.points.clear();
          window.removeEventListener('scroll', state.invalidate, true);
          clearTimeout(state.timer);
        };
        state.observer = new MutationObserver(state.invalidate);
        state.timer = setTimeout(state.invalidate, 125_000);
        picture = state;
        globalThis.__ainsepPicture = state;
        state.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        // Scrolling any visible container can move the pixels without a DOM mutation.
        window.addEventListener('scroll', state.invalidate, { capture: true, passive: true });
      }
    }
    const containsRect = (outer, inner) => outer[0] <= inner[0] && outer[1] <= inner[1]
      && outer[0] + outer[2] >= inner[0] + inner[2] && outer[1] + outer[3] >= inner[1] + inner[3];
    function addRect(rect) {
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
    }

    function collectMasks(read, boxes = read()) {
      if (starting) watchedMasks.push({ read, coordinates: JSON.stringify(boxCoordinates(boxes)) });
      for (const rect of boxes) addRect(rect);
    }

    const textRange = document.createRange();
    let visited = 0;
    let textNodes = 0;
    let layoutBoxes = 0;
    for (const { node, privateScope, closed } of walkTree(fullPage ? document.documentElement : documentRoot, true)) {
      if (++visited > 20_000) return { error: 'This page is too large to prepare a masked preview.' };
      if (node.nodeType === 1) {
        const shadow = (picture || starting) && shadowRoot(node);
        if (shadow && starting) roots.push(shadow);
        if (shadow && picture && !picture.changed && !picture.roots.has(shadow)) {
          picture.roots.add(shadow);
          picture.observer.observe(shadow, { subtree: true, childList: true, attributes: true, characterData: true });
        }
        let boxes;
        if (fullPage) {
          const style = getComputedStyle(node);
          if (['fixed', 'sticky'].includes(style.position) || style.contentVisibility === 'auto') {
            return { error: 'Full-page capture requires a stable document without fixed, sticky or deferred content.' };
          }
          for (const pseudo of ['::before', '::after']) {
            const generated = getComputedStyle(node, pseudo);
            if (generated.content !== 'none' && generated.content !== 'normal' && ['fixed', 'sticky'].includes(generated.position)) {
              return { error: 'Full-page capture requires a stable document without fixed, sticky or deferred content.' };
            }
          }
          boxes = node.getClientRects();
          layoutBoxes += boxes.length;
          if (layoutBoxes > 50_000) return { error: 'This page is too large to prepare a masked preview.' };
          geometry.push(boxCoordinates(boxes));
        }
        const opaque = !globalThis.chrome?.dom?.openOrClosedShadowRoot && node.localName?.includes('-') && !node.shadowRoot;
        if (closed || privateScope || opaque || node.matches(maskSelector) || sensitive(node)) {
          collectMasks(() => node.getClientRects(), boxes);
        }
      }
      if (node.nodeType === 3) {
        if (++textNodes > 3000) return { error: 'This page is too large to prepare a masked preview.' };
        if (privateScope || node.nodeValue.search(textPattern) >= 0) {
          collectMasks(() => {
            textRange.selectNodeContents(node);
            return textRange.getClientRects();
          });
        }
      }
      if (rects.length > 128) return { error: 'Too many visible regions to mask reliably.' };
    }
    if (starting) {
      const listeners = new AbortController();
      const state = { id: fullPage.id, geometry: JSON.stringify(geometry), changed: false };
      const invalidate = () => { state.changed = true; };
      state.observer = new MutationObserver(invalidate);
      const options = { subtree: true, childList: true, attributes: true, characterData: true };
      state.observer.observe(document, options);
      for (const root of roots) state.observer.observe(root, options);
      const events = { signal: listeners.signal, capture: true, passive: true };
      for (const name of ['scroll', 'load', 'error', 'animationstart', 'transitionrun', 'visibilitychange']) {
        window.addEventListener(name, invalidate, events);
      }
      document.fonts.addEventListener('loading', invalidate, events);
      // Chromium briefly resizes the layout viewport during a beyond-viewport capture.
      const verifyMasks = () => {
        if (state.changed) return;
        if (scrollX !== x || scrollY !== y || watchedMasks.some(({ read, coordinates }) => JSON.stringify(boxCoordinates(read())) !== coordinates)) {
          invalidate();
        }
      };
      window.addEventListener('resize', verifyMasks, events);
      viewport.addEventListener('resize', verifyMasks, events);
      const timer = setTimeout(() => state.close(), 25_000);
      state.close = () => {
        clearTimeout(timer);
        state.observer.disconnect();
        listeners.abort();
        delete globalThis.__ainsepFullPageCapture;
      };
      globalThis.__ainsepFullPageCapture = state;
    }
    if (finishing) {
      previous.close();
      if (previous.geometry !== JSON.stringify(geometry)) return { error: changed };
    }
    let pointer;
    if (picture) {
      if (picture.observer.takeRecords().length) picture.invalidate();
      picture.geometry = [viewport.width, viewport.height, viewport.pageLeft, viewport.pageTop];
      picture.rects = rects;
      pointer = { ready: !picture.changed && document.visibilityState === 'visible'
        && viewport.scale === 1 && !viewport.offsetLeft && !viewport.offsetTop };
    }
    return { rects, width: viewport.width, height: viewport.height, x, y,
      ...(documentSize && { documentSize, pixelRatio: devicePixelRatio }),
      ...(pointer && { picture: pointer }),
      ...(selection && { selection, elementGeometry, target }) };
  }

  if (operation.kind === 'snapshot') {
    const nodes = new Map();
    const elements = [];
    const selector = 'a[href], button, input:not([type=hidden]), textarea, select, summary, [contenteditable=true], [contenteditable=""], [contenteditable=plaintext-only], [draggable=true], [aria-label], [aria-labelledby], [role~="button"], [role~="link"], [role~="checkbox"], [role~="radio"], [role~="menuitem"], [role~="menuitemcheckbox"], [role~="switch"], [role~="listbox"], [role~="option"], [role~="tab"], [role~="textbox"], [role~="searchbox"], [role~="combobox"], [role~="slider"], [role~="spinbutton"]';
    let visited = 0;
    let omitted = false;
    for (const { node: el } of walkTree(documentRoot)) {
      if (++visited > 20_000) { omitted = true; break; }
      if (!(el instanceof HTMLElement) || !el.matches(selector) || !visible(el)) continue;
      if (elements.length >= operation.maxElements) { omitted = true; break; }
      const info = description(el);
      const ref = `${operation.snapshotId}:${elements.length + 1}`;
      nodes.set(ref, { el, signature: JSON.stringify(info) });
      elements.push({
        ref, role: info.role, label: info.sensitive && el.type !== 'file' ? 'Sensitive field' : info.label,
        disabled: info.disabled, manual: info.sensitive && el.type !== 'file',
        ...(!info.sensitive && info.choices ? { options: info.choices.slice(0, 12).map(([label]) => label) } : {}),
        ...(!info.sensitive && info.checked !== undefined ? { checked: info.checked } : {}),
      });
    }
    globalThis.__ainsepDocumentNodes = nodes;
    return {
      title: clean(document.title), elements,
      omitted,
      ...(operation.includeText ? { text: excerpt() } : {}),
    };
  }

  if (operation.kind === 'scroll-inspect' || operation.kind === 'scroll') {
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (operation.ref && (!entry?.el || !visible(entry.el) || entry.signature !== JSON.stringify(description(entry.el)))) {
      return { error: 'The scroll target changed. Take a fresh snapshot.' };
    }
    const label = entry ? `near “${description(entry.el).label}”` : 'the page';
    if (operation.kind === 'scroll-inspect') return { label };
    if (label !== operation.label) return { error: 'The scroll target changed while approval was pending.' };
    const horizontal = operation.direction === 'left' || operation.direction === 'right';
    const amount = operation.pixels * (operation.direction === 'up' || operation.direction === 'left' ? -1 : 1);
    let area = entry?.el;
    while (area) {
      const style = getComputedStyle(area);
      const overflow = horizontal ? style.overflowX : style.overflowY;
      const sized = horizontal ? area.scrollWidth > area.clientWidth : area.scrollHeight > area.clientHeight;
      if (sized && ['auto', 'scroll', 'overlay'].includes(overflow)) break;
      area = composedParent(area);
    }
    area ??= document.scrollingElement;
    if (!area) return { error: 'This document has no scrollable area.' };
    const x = area.scrollLeft;
    const y = area.scrollTop;
    area.scrollBy({ left: horizontal ? amount : 0, top: horizontal ? 0 : amount, behavior: 'instant' });
    return { dispatched: true, deltaX: area.scrollLeft - x, deltaY: area.scrollTop - y };
  }

  if (operation.kind === 'history-inspect' || operation.kind === 'history') {
    const nav = window.navigation;
    if (!nav?.currentEntry) return { error: 'Chrome history is unavailable on this page.' };
    const direction = operation.direction;
    function destination() {
      const current = nav.currentEntry;
      if (!current || location.origin !== operation.origin) return null;
      const candidate = direction === 'reload' ? current : nav.entries()[current.index + (direction === 'back' ? -1 : 1)];
      return candidate?.url && new URL(candidate.url).origin === operation.origin
        ? { key: candidate.key, url: candidate.url, currentKey: current.key, currentUrl: location.href } : null;
    }
    function matchesEntry(first, second) {
      return first && second && first.key === second.key && first.url === second.url
        && first.currentKey === second.currentKey && first.currentUrl === second.currentUrl;
    }
    const entry = destination();
    if (!entry) return { error: 'There is no accessible history entry on this site in that direction.' };
    if (operation.kind === 'history-inspect') return entry;
    if (!matchesEntry(entry, operation.entry)) {
      return { error: 'Browser history changed while approval was pending.' };
    }
    // Reply before Chrome replaces this document and closes the script result channel.
    setTimeout(() => {
      if (!matchesEntry(destination(), entry)) return;
      let result;
      try { result = direction === 'reload' ? nav.reload() : nav.traverseTo(entry.key); } catch { return; }
      result.committed.catch(() => {});
      result.finished.catch(() => {});
    }, 50);
    return { dispatched: 'queued', observed: 'History navigation is queued. Verify the page after it loads.' };
  }

  const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
  const el = entry?.el;
  if (!el || !visible(el)) return { error: 'The element is no longer visible. Take a fresh snapshot.' };
  const current = description(el);
  const error = actionError(actionTarget(el, current), operation.action === 'upload' && el.type === 'file');
  if (error) return { error };
  const editable = el.isContentEditable || (el instanceof HTMLTextAreaElement && !el.readOnly)
    || (el instanceof HTMLInputElement && !el.readOnly && ['text', 'search', 'email', 'url', 'tel', 'number'].includes(el.type));
  if (operation.action === 'type' && !editable) return { error: 'This element is not a writable text field.' };
  if (operation.action === 'check' && (checkboxState(el) === undefined || typeof operation.checked !== 'boolean')) {
    return { error: 'Choose a checkbox or switch with an observable checked state.' };
  }
  const choices = operation.action === 'select' ? options(el).filter((option) => clean(option.label) === operation.label) : [];
  if (operation.action === 'select' && (choices.length !== 1 || el.multiple)) {
    return { error: 'Choose a unique option from a single-choice dropdown.' };
  }
  if (operation.action === 'upload' && (!(el instanceof HTMLInputElement) || el.type !== 'file'
    || !operation.files?.length || (operation.files.length > 1 && !el.multiple))) {
    return { error: 'Choose a file input that accepts this number of files.' };
  }
  if (operation.action === 'upload' && el.accept.trim()) {
    const rules = el.accept.toLowerCase().split(',').map((value) => value.trim()).filter(Boolean);
    if (rules.length && operation.files.some(({ name, mimeType }) => !rules.some((rule) => {
      if (rule.startsWith('.')) return name.toLowerCase().endsWith(rule);
      const type = mimeType.toLowerCase();
      return rule.endsWith('/*') ? type.startsWith(rule.slice(0, -1)) : type === rule;
    }))) return { error: 'The form does not accept one of the selected file types.' };
  }
  if (operation.action === 'press' && operation.native) {
    if (window !== window.top || document.visibilityState !== 'visible') return { error: 'Native keys need a visible, main-page control.' };
    const key = operation.key;
    const textInput = editable || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    if (['Backspace', 'Delete'].includes(key) && !editable) return { error: 'Choose a writable text field for text deletion.' };
    if (key === 'Enter' && textInput) {
      const form = el.form ?? closestComposed(el, 'form');
      if (form) {
        const fields = [...form.elements];
        if (fields.length > 160 || fields.some((field) => (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && sensitive(field))) {
          return { error: 'Submit this form manually.' };
        }
        const submit = fields.find((field) => ['submit', 'image'].includes(field.type));
        if (submit) {
          const error = actionError(actionTarget(submit));
          if (error) return { error };
        } else if (form.action && new URL(form.action, location.href).origin !== location.origin) {
          return { error: 'Submit this form manually.' };
        }
      }
    }
    if (operation.kind === 'key-focus' || operation.kind === 'key-verify') {
      if (operation.signature !== JSON.stringify(current)) return { error: 'The key target changed. Take a fresh snapshot.' };
      if (operation.kind === 'key-focus') {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        if (!hitPoint(el, { native: true, forAct: true })) return { error: 'The key target is covered or out of view.' };
        el.focus({ preventScroll: true });
      }
      if (!approvedKeyTarget(el, operation.signature)) {
        return { error: 'Focus moved or the element changed before keyboard input.' };
      }
      return { focused: true };
    }
  }
  if (operation.kind === 'inspect') {
    const signature = JSON.stringify(current);
    if (signature !== entry.signature) return { error: 'The target changed after the snapshot. Take a fresh snapshot.' };
    return { label: current.label, role: current.role, signature };
  }
  if (operation.signature !== JSON.stringify(current)) return { error: 'The target changed while approval was pending. Take a fresh snapshot.' };

  const approvedPoint = operation.requireLocalPoint;
  if (!approvedPoint) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const point = hitPoint(el, { frameLocal: Boolean(approvedPoint), native: Boolean(approvedPoint), forAct: true });
  if (!point || point.error) return point ?? { error: 'The element is covered or out of view.' };
  if (approvedPoint && (!Number.isFinite(approvedPoint.x) || !Number.isFinite(approvedPoint.y)
    || Math.hypot(point.x - approvedPoint.x, point.y - approvedPoint.y) > 1)) {
    return { error: 'The embedded control moved after its position was verified.' };
  }

  const before = `${location.href}\n${document.title}\n${excerpt()}`;
  if (operation.action === 'press') {
    const keyName = operation.key;
    const key = keyName === 'Space' ? ' ' : keyName;
    el.focus({ preventScroll: true });
    if (!approvedKeyTarget(el, operation.signature)) {
      return { error: 'Focus moved or the element changed before keyboard input.' };
    }
    const keyboard = (type) => new KeyboardEvent(type, { key, code: keyName, bubbles: true, cancelable: true, composed: true });
    const href = location.href;
    const down = el.dispatchEvent(keyboard('keydown'));
    const up = el.isConnected && hasFocus(el) && el.dispatchEvent(keyboard('keyup'));
    const button = el.matches('button, summary, input[type=button], input[type=submit], input[type=reset], input[type=image]');
    const activate = keyName === 'Enter' ? button || el.matches('a[href]')
      : keyName === 'Space' && (button || el.matches('input[type=checkbox], input[type=radio]'));
    if (down && up && activate && location.href === href && approvedKeyTarget(el, operation.signature)) el.click();
    return {
      dispatched: true,
      observed: before === `${location.href}\n${document.title}\n${excerpt()}` && operation.signature === JSON.stringify(description(el))
        ? 'Keyboard events were delivered. No immediate page change was observed.' : 'Page text, title, URL or control state changed.',
    };
  }
  if (operation.action === 'type') {
    el.focus();
    if (!hasFocus(el) || !el.isConnected || operation.signature !== JSON.stringify(description(el))) {
      return { error: 'Focus moved or the field changed before input.' };
    }
    if (el.isContentEditable) {
      el.textContent = operation.text;
    } else {
      const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, operation.text);
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: operation.text }));
    const verified = (el.isContentEditable ? el.textContent : el.value) === operation.text;
    return { dispatched: true, verified, observed: verified
      ? 'The field reflects the requested value.' : 'No matching field value was observed.' };
  }

  if (operation.action === 'check') {
    const initial = checkboxState(el);
    if (initial === operation.checked) {
      return { dispatched: false, checked: initial, observed: 'The control already has the requested state.' };
    }
    el.click();
    const checked = el.isConnected ? checkboxState(el) : undefined;
    return {
      dispatched: true,
      checked: checked ?? null,
      observed: checked === operation.checked
        ? 'The control reports the requested state.' : 'The click ran. Check the page before trying another change.',
    };
  }
  if (operation.action === 'select') {
    el.selectedIndex = choices[0].index;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const verified = el.selectedOptions[0] === choices[0];
    return { dispatched: true, verified, observed: verified ? 'The requested option is selected.' : 'Selection changed after input.' };
  }
  if (operation.action === 'upload') {
    const data = new DataTransfer();
    for (const file of operation.files) {
      const bytes = Uint8Array.from(atob(file.data), (character) => character.charCodeAt(0));
      data.items.add(new File([bytes], file.name, { type: file.mimeType }));
    }
    el.files = data.files;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      dispatched: true,
      observed: el.files?.length === data.files.length ? 'The file input reflects the selected attachments.' : 'The page changed the file input after attachment.',
    };
  }

  el.click();
  return {
    dispatched: true,
    observed: before === `${location.href}\n${document.title}\n${excerpt()}` && operation.signature === JSON.stringify(description(el))
      ? 'No immediate page change was observed.' : 'Page text, title, URL or control state changed.',
  };
}
