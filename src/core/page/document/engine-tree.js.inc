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

