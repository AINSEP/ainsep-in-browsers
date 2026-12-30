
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
