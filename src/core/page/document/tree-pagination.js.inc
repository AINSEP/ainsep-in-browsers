
  function treeStart() {
    const root = operation.ref ? globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el : documentRoot;
    if (!root?.isConnected) return undefined;
    globalThis.__ainsepDocumentNodes ??= new Map();
    const read = { id: operation.snapshotId, entries: [], nodes: globalThis.__ainsepDocumentNodes,
      filter: operation.filter, maxDepth: operation.depth ?? Infinity };
    for (const [ref, entry] of read.nodes) if (entry.stable && !entry.el.isConnected) read.nodes.delete(ref);
    treeVisit(root, { depth: 0, named: false, flow: {}, text: false }, read);
    keepTreeRead(read);
    return read;
  }

  function keepTreeRead(read) {
    const reads = (globalThis.__ainsepTreeReads ??= new Map());
    reads.set(read.id, read);
    if (reads.size > maxTreeReads) reads.delete(reads.keys().next().value);
  }

  function treeResume({ id, offset }) {
    const read = globalThis.__ainsepTreeReads?.get(id);
    if (!read || read.nodes !== globalThis.__ainsepDocumentNodes || offset >= read.entries.length) {
      return { error: 'This page read expired. Read the page again without a cursor.' };
    }
    return read;
  }

  function treeBytes(node) {
    const json = JSON.stringify(node);
    return treeEncoder.encode(json).length + treeEncoder.encode(JSON.stringify(json)).length + treeNesting;
  }

  function treeStub(node) {
    return {
      role: node.role.slice(0, treeStubLimit),
      ...(node.name && { name: node.name.slice(0, treeStubLimit) }),
      continued: true,
    };
  }

  function treeAncestors(entries, offset, page) {
    let depth = entries[offset]?.depth ?? 0;
    // Reserve half the tree budget for fresh nodes so every continuation can advance.
    const remaining = page.bytes / 2;
    for (let index = offset - 1; index >= 0 && depth > 0; index--) {
      if (entries[index].depth >= depth) continue;
      depth = entries[index].depth;
      const node = treeStub(entries[index].node);
      const bytes = treeBytes(node);
      if (page.bytes - bytes < remaining) {
        page.truncated = true;
        break;
      }
      page.bytes -= bytes;
      page.list.unshift({ depth, node });
    }
  }

    function treeOutput(entry, ref, limit) {
    const node = ref ? { ref, ...entry.node } : { ...entry.node };
    let cut = entry.cut;
    for (const key of ['role', 'name', 'value', 'href']) {
      if (node[key]?.length > limit) {
        node[key] = node[key].slice(0, limit);
        cut = true;
      }
    }
    const box = operation.boxes && entry.el && treeElementBox(entry.el);
    if (box) node.box = box;
    return { node, cut };
  }

  function treeElementBox(el) {
    if (!visible(el)) return undefined;
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return undefined;
    // Keep subpixel layout values without long floating-point tails.
    const round = (value) => Math.round(value * 100) / 100;
    return { x: round(rect.left), y: round(rect.top), width: round(rect.width), height: round(rect.height) };
  }

  // A node waits for the next page. The first node of a page is cut until it fits, so every page advances.
  function treeFit(page, entry, ref) {
    for (let limit = treeTextLimit; ; limit = Math.floor(limit / 2)) {
      const output = treeOutput(entry, ref, Math.max(limit, treeStubLimit));
      const bytes = treeBytes(output.node);
      if (bytes <= page.bytes || limit <= treeStubLimit) return { ...output, bytes };
      if (page.added) return undefined;
    }
  }

  function treeRegister(page, { el, ref }) {
    page.refs.push(ref);
    stableRef(el, ref);
  }

  function treeAdd(page, entry) {
    const usable = Boolean(entry.actionable) && visible(entry.el);
    if (usable && page.refs.length >= treeMaxRefs) return false;
    const ref = usable && (existingRef(entry.el) ?? `${operation.snapshotId}:${page.refs.length + 1}`);
    const fitted = treeFit(page, entry, ref);
    if (!fitted) return false;
    const { node, cut, bytes } = fitted;
    page.bytes -= bytes;
    page.added++;
    page.truncated ||= cut;
    page.list.push({ depth: entry.depth, node });
    if (node.ref) treeRegister(page, { el: entry.el, ref: node.ref });
    return true;
  }

  function treeNest(list) {
    const root = { children: [] };
    const stack = [{ depth: -1, node: root }];
    for (const { depth, node } of list) {
      while (stack.at(-1).depth >= depth) stack.pop();
      (stack.at(-1).node.children ??= []).push(node);
      stack.push({ depth, node });
    }
    return root.children;
  }

  function treePage(read, offset) {
    const title = treeCompact(document.title).slice(0, treeTitleLimit);
    const page = { list: [], refs: [], added: 0, truncated: false, bytes: operation.budget - treeBytes(title) };
    treeAncestors(read.entries, offset, page);
    let next = offset;
    while (next < read.entries.length && treeAdd(page, read.entries[next])) next++;
    return {
      title, tree: treeNest(page.list), refs: page.refs, nodeCount: read.entries.length,
      ...(next < read.entries.length && { nextOffset: next }),
      ...(page.truncated && { truncated: true }),
    };
  }

  function readTree() {
    const start = operation.engineEntries ? startEngineTree : treeStart;
    const read = operation.cursor ? treeResume(operation.cursor) : start();
    if (!read) return missingTreeRoot();
    if (read.error) return read;
    return treePage(read, operation.cursor?.offset ?? operation.offset ?? 0);
  }

  function missingTreeRoot() {
    if (operation.incremental) return { expired: true };
    return { error: 'This reference is no longer available. Take a fresh snapshot.' };
  }
