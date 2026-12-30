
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
