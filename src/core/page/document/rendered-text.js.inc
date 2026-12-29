
  function readableText(node) {
    const el = composedParent(node);
    if (!el || !displayAllowed(el) || closestComposed(el, privateText)) return false;
    return !insideSensitive(el) && textHasBox(node, el);
  }

  function textHasBox(node, el) {
    if ([...el.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0)) return true;
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0);
  }

  // A snapshot asks for more than the default, so the walk and the text of each node grow with it.
  function excerpt(limit = 2400, nodeChars = 280) {
    const scale = Math.ceil(limit / 2400);
    let result = '';
    let visited = 0;
    let textNodes = 0;
    for (const node of readableNodes(documentRoot)) {
      // Bound the work on pages with sparse text as well as the bytes returned in a snapshot.
      if (++visited > 200_000 * scale || result.length >= limit) break;
      if (node.nodeType !== 3) continue;
      if (++textNodes > 50_000 * scale) break;
      if (!readableText(node)) continue;
      const value = clean(node.nodeValue, nodeChars);
      result = appendExcerpt(result, value);
    }
    return clean(result, limit);
  }

  function appendExcerpt(result, value) {
    if (!value) return result;
    return result + (result ? ' ' : '') + value;
  }

  function textMatches(query, limit, root = documentRoot) {
    const matches = [];
    const seen = new Set();
    const term = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const full = () => matches.length === limit;
    const append = (value, ref) => {
      const index = value.search(term);
      if (index < 0) return false;
      const start = Math.max(0, index - 40);
      const excerpt = value.slice(start, start + 240).trim();
      if (seen.has(excerpt) || full()) return true;
      seen.add(excerpt);
      matches.push({ text: excerpt, ...(ref ? { ref } : {}) });
      return true;
    };

    const scan = { append, full, root };
    const omitted = scanRefMatches(append, full, root) || scanTextMatches(scan);
    return { matches, omitted };
  }

  function scanRefMatches(append, full, root) {
    for (const [ref, { el, signature }] of globalThis.__ainsepDocumentNodes ?? []) {
      if (!visible(el) || sensitive(el) || signature !== JSON.stringify(description(el))) continue;
      if (root !== documentRoot && !containsComposed(root, el)) continue;
      append(label(el, labelPreviewChars, true), ref);
      if (full()) return true;
    }
    return false;
  }

  // Ruby, tables and controls keep their own text. Other inline boxes continue the text around them.
  function continuesLine(el) {
    // Matches inline, inline-block, inline-flex and inline-grid, and slots or wrappers without a box of their own.
    return /^(?:inline(?!-table)|contents)/.test(getComputedStyle(el).display)
      && !el.matches('button, summary, select, option, textarea');
  }

  function textFlow(node) {
    let el = composedParent(node);
    while (el && continuesLine(el)) el = composedParent(el);
    return el;
  }

  // Collects the pieces of each line of text, however many inline elements split it, and reports each finished line.
  function textLines(report) {
    let line;
    function finish() {
      const done = line;
      line = undefined;
      if (done) report(done);
    }
    return {
      finish,
      add(node, text) {
        const flow = textFlow(node);
        if (line?.flow !== flow) finish();
        line ??= { flow, node, parts: [] };
        line.parts.push(text);
      },
      // An empty block still separates the text before and after it. An element without boxes is not rendered.
      enter(el) {
        if (line && !continuesLine(el) && el.getClientRects().length) finish();
      },
      space() {
        line?.parts.push(' ');
      },
    };
  }

  function scanTextMatches({ append, full, root }) {
    const lines = textLines(({ parts }) => {
      // Joined numbers, such as a row of page links, can read as one private number, so try each piece first.
      // Join without a space because "#<b>1</b>" reads as "#1".
      const combined = treeCompact(parts.join(''));
      if (combined.includes('[masked]')) {
        append(combined);
        return;
      }
      const found = parts.filter((part) => append(treeCompact(part)));
      if (!found.length && parts.length > 1) append(combined);
    });
    for (const node of readableNodes(root)) {
      if (node.nodeType === 3) scanTextNode(node, lines); // Text nodes have node type 3.
      else if (node.nodeType === 1) scanElement(node, lines);
      if (full()) return true;
    }
    lines.finish();
    return full();
  }

  function scanTextNode(node, lines) {
    if (readableText(node)) lines.add(node, node.nodeValue);
  }

  function scanElement(el, lines) {
    if (el.localName === 'br') lines.space();
    else lines.enter(el);
  }
