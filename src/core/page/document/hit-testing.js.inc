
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
