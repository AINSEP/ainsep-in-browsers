// Chrome executes this fixed probe in the isolated world of each verified document.
export function frameGeometry({ kind, origin, index, point }) {
  function parentIndex() {
    if (window.parent === window) return { error: 'The embedded frame moved.' };
    for (let child = 0; child < Math.min(150, window.parent.length); child++) {
      if (window.parent.frames[child] === window) return { index: child };
    }
    return { error: 'The embedded frame could not be located in its parent.' };
  }

  /** @returns {HTMLIFrameElement | HTMLFrameElement | undefined} */
  function findOwner(target) {
    let visited = 0;
    /** @type {(Document | ShadowRoot)[]} */
    const roots = [document];
    while (roots.length && visited < 3000) {
      // SHOW_ELEMENT yields only elements, even though the DOM type permits other nodes.
      const walker = /** @type {{nextNode(): Element | null}} */ (
        /** @type {unknown} */ (document.createTreeWalker(roots.pop(), NodeFilter.SHOW_ELEMENT))
      );
      for (let element = walker.nextNode(); element && visited++ < 3000; element = walker.nextNode()) {
        if (ownsFrame(element, target)) return /** @type {HTMLIFrameElement | HTMLFrameElement} */ (element);
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
  }

  function ownsFrame(element, target) {
    return element.matches('iframe, frame') && element.contentWindow === target;
  }

  function zoomedViewport() {
    return visualViewport.scale !== 1 || visualViewport.offsetLeft || visualViewport.offsetTop;
  }

  function hiddenOrTransformed(element) {
    const style = getComputedStyle(element);
    return (
      style.visibility !== 'visible' ||
      style.opacity === '0' ||
      style.transform !== 'none' ||
      hasOtherTransform(style) ||
      (style.zoom && !['1', 'normal'].includes(style.zoom)) ||
      element.matches('[inert], [hidden], [aria-hidden="true"]')
    );
  }

  function hasOtherTransform(style) {
    return (
      (style.rotate && style.rotate !== 'none') ||
      (style.scale && style.scale !== 'none') ||
      (style.translate && style.translate !== 'none') ||
      (style.offsetPath && style.offsetPath !== 'none')
    );
  }

  function frameMetrics(owner) {
    const rect = owner.getBoundingClientRect();
    const style = getComputedStyle(owner);
    const paddingLeft = parseFloat(style.paddingLeft) || 0;
    const paddingTop = parseFloat(style.paddingTop) || 0;
    return {
      x: rect.left + owner.clientLeft + paddingLeft,
      y: rect.top + owner.clientTop + paddingTop,
      contentWidth: owner.clientWidth - paddingLeft - (parseFloat(style.paddingRight) || 0),
      contentHeight: owner.clientHeight - paddingTop - (parseFloat(style.paddingBottom) || 0),
    };
  }

  function positionInViewport(owner) {
    const metrics = frameMetrics(owner);
    const x = metrics.x + point.x;
    const y = metrics.y + point.y;
    if (outsideViewport({ x, y }, metrics)) {
      return { error: 'The embedded frame is outside the viewport.' };
    }
    return { x, y };
  }

  function outsideViewport({ x, y }, { contentWidth, contentHeight }) {
    return (
      point.x < 0 ||
      point.y < 0 ||
      point.x >= contentWidth ||
      point.y >= contentHeight ||
      x < 0 ||
      y < 0 ||
      x >= innerWidth ||
      y >= innerHeight
    );
  }

  function hitAt({ x, y }) {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const next = hit.shadowRoot.elementFromPoint(x, y);
      if (!next || hit === next) break;
      hit = next;
    }
    return hit;
  }

  function concealed(owner) {
    const parentElement = (element) => element.assignedSlot ?? element.parentElement ?? element.getRootNode().host;
    for (let element = owner; element; element = parentElement(element)) {
      if (hiddenOrTransformed(element)) return true;
    }
    return false;
  }

  // The document ID identifies a blank frame, whose origin is "null" until its page writes it with document.open.
  function changedSites() {
    return origin !== 'null' && location.origin !== origin;
  }

  if (changedSites()) return { error: 'The frame changed sites.' };
  if (kind === 'parent-index') return parentIndex();

  const target = window.frames[index];
  if (!target) return { error: 'The embedded frame moved.' };
  const owner = findOwner(target);
  if (!owner) return { error: 'The embedded frame owner could not be verified.' };
  if (zoomedViewport()) return { error: 'The embedded frame is in a zoomed viewport.' };
  if (concealed(owner)) return { error: 'The embedded frame is hidden or transformed.' };
  // A tree box needs the frame's content origin even when the frame is scrolled partly outside the viewport.
  if (kind === 'owner-origin') {
    const { x, y } = frameMetrics(owner);
    return { x, y };
  }
  const position = positionInViewport(owner);
  if (position.error) return position;
  if (
    hitAt(/** @type {{ x: number, y: number }} */ (position)) !== owner ||
    owner.contentWindow !== window.frames[index]
  )
    return { error: 'The embedded frame is covered or moved.' };
  return position;
}
