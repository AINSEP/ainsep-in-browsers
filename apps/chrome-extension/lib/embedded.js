export function frameChain(frames, documentId) {
  const byId = new Map(frames.filter((frame) => frame.documentLifecycle === 'active').map((frame) => [frame.frameId, frame]));
  const first = frames.find((frame) => frame.documentId === documentId);
  const result = [];
  for (let frame = first; frame && result.length < 10; frame = byId.get(frame.parentFrameId)) {
    if (frame !== byId.get(frame.frameId)) break;
    result.push(frame);
    if (frame.frameId === 0) return result;
    if (frame.parentDocumentId && byId.get(frame.parentFrameId)?.documentId !== frame.parentDocumentId) break;
  }
  return [];
}

// Chrome executes this fixed probe in the isolated world of each verified document.
// eslint-disable-next-line max-lines-per-function -- injected page function; it must stay self-contained.
export function frameGeometry({ kind, origin, index, point }) {
  if (location.origin !== origin) return { error: 'The frame changed sites.' };
  if (kind === 'parent-index') {
    if (window.parent === window) return { error: 'The embedded frame moved.' };
    for (let child = 0; child < Math.min(150, window.parent.length); child++) {
      if (window.parent.frames[child] === window) return { index: child };
    }
    return { error: 'The embedded frame could not be located in its parent.' };
  }

  const target = window.frames[index];
  if (!target) return { error: 'The embedded frame moved.' };
  let owner;
  let visited = 0;
  const roots = [document];
  while (roots.length && !owner && visited < 3000) {
    const walker = document.createTreeWalker(roots.pop(), NodeFilter.SHOW_ELEMENT);
    for (let element = walker.nextNode(); element && visited++ < 3000; element = walker.nextNode()) {
      if (element.matches('iframe, frame') && element.contentWindow === target) {
        owner = element;
        break;
      }
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  if (!owner) return { error: 'The embedded frame owner could not be verified.' };
  if (visualViewport.scale !== 1 || visualViewport.offsetLeft || visualViewport.offsetTop) {
    return { error: 'The embedded frame is in a zoomed viewport.' };
  }
  const parentElement = (element) => element.assignedSlot ?? element.parentElement ?? element.getRootNode().host;
  for (let element = owner; element; element = parentElement(element)) {
    const style = getComputedStyle(element);
    if (style.visibility !== 'visible' || style.opacity === '0' || style.transform !== 'none'
      || (style.rotate && style.rotate !== 'none') || (style.scale && style.scale !== 'none')
      || (style.translate && style.translate !== 'none') || (style.offsetPath && style.offsetPath !== 'none')
      || (style.zoom && !['1', 'normal'].includes(style.zoom))
      || element.matches('[inert], [hidden], [aria-hidden="true"]')) {
      return { error: 'The embedded frame is hidden or transformed.' };
    }
  }
  const r = owner.getBoundingClientRect();
  const style = getComputedStyle(owner);
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingTop = parseFloat(style.paddingTop) || 0;
  const contentWidth = owner.clientWidth - paddingLeft - (parseFloat(style.paddingRight) || 0);
  const contentHeight = owner.clientHeight - paddingTop - (parseFloat(style.paddingBottom) || 0);
  const x = r.left + owner.clientLeft + paddingLeft + point.x;
  const y = r.top + owner.clientTop + paddingTop + point.y;
  if (point.x < 0 || point.y < 0 || point.x >= contentWidth || point.y >= contentHeight
    || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { error: 'The embedded frame is outside the viewport.' };
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const next = hit.shadowRoot.elementFromPoint(x, y);
    if (!next || hit === next) break;
    hit = next;
  }
  if (hit !== owner || owner.contentWindow !== window.frames[index]) return { error: 'The embedded frame is covered or moved.' };
  return { x, y };
}
