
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
