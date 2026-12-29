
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
