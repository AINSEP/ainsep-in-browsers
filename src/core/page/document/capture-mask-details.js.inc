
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
