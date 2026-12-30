
  // Walk the composed tree because lists built from web components keep their items in shadow roots.
  function scanRecords(root, selector) {
    const scan = { shown: [], hidden: 0, frames: 0 };
    for (const node of readableNodes(root)) {
      if (node.nodeType === 1) scanRecordElement(node, { item: node.matches(selector), scan });
    }
    return scan;
  }

  function scanRecordElement(el, { item, scan }) {
    if (el.matches(embeddedFrame) && recordShown(el)) scan.frames += 1;
    if (!item) return;
    if (recordShown(el)) scan.shown.push(el);
    else scan.hidden += 1;
  }

  // Rows laid out with display: contents show their cells but have no box of their own.
  function recordShown(el) {
    return visible(el) || (getComputedStyle(el).display === 'contents' && displayAllowed(el));
  }

  function regionOmissions({ hidden, frames }) {
    return Object.entries({ hidden, 'embedded-frame': frames })
      .filter(([, count]) => count)
      .map(([reason, count]) => ({ reason, count }));
  }

  // Group equal problems so one column that fails in every record takes one entry.
  function columnOmissions(records) {
    const groups = new Map();
    for (const [index, { problems }] of records.entries()) {
      for (const problem of problems) {
        const key = JSON.stringify(problem);
        const group = groups.get(key) ?? { ...problem, records: [] };
        group.records.push(index);
        groups.set(key, group);
      }
    }
    return [...groups.values()];
  }

  function readRecord(el, item, columns) {
    const values = {};
    const problems = [];
    for (const column of columns) {
      const { name, selector } = column;
      const found = selector ? composedMatches(el, selector) : [el];
      // Keep the order in which the page shows the elements, also across shadow roots.
      // A record inside this one is returned on its own, so its values do not belong here.
      const own = found.filter((node) => closestComposed(node, item) === el);
      const { value = null, ...problem } = readColumn(own, column);
      values[name] = value;
      if (problem.reason) problems.push({ column: name, ...problem });
    }
    return { values, problems };
  }

  /** @returns {{ value?: any, reason?: string, text?: string }} */
  function readColumn(found, column) {
    const { type = 'text' } = column;
    const [el, ...others] = found.filter(recordShown);
    if (!el) return found.length ? { reason: 'hidden' } : missingColumn(column);
    const { text, withheld } = recordContent(el);
    if (withheld) return { value: type === 'text' ? recordText(text) : undefined, reason: 'sensitive' };
    return typedValue({ el, text }, column, others.length > 0);
  }

  function typedValue({ el, text }, column, several) {
    const { type = 'text' } = column;
    const value = recordTypes[type]({ el, text });
    // Return a short sample of the text that did not convert so the caller can interpret it.
    if (value === undefined) return text ? { reason: 'type', text: text.slice(0, 160) } : missingColumn(column);
    if (several) return { value, reason: 'first-of-several' };
    return { value, reason: type === 'text' && value.length < text.length ? 'truncated' : undefined };
  }

  function missingColumn({ optional }) {
    return optional ? {} : { reason: 'missing' };
  }

  // One long value must not use the space for all other records.
  function recordText(text) {
    return text.slice(0, treeTextLimit) || undefined;
  }

  const recordTypes = {
    text: ({ text }) => recordText(text),
    number: ({ text }) => recordNumber(text),
    boolean: ({ el, text }) => controlChecked(el) ?? recordBoolean(text),
    date: ({ el, text }) => recordDate(el.getAttribute('datetime') ?? text),
    link: ({ el }) => linkHref(closestComposed(el, 'a[href], area[href]')),
  };

  function recordNumber(text) {
    // Allow a currency symbol or three-letter code, a sign, comma thousands groups, a decimal point and a percent sign.
    const parts = /^(?:[A-Z]{3}\s*)?([-+\u2212]?)\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(?:%|[A-Z]{3})?$/.exec(text.replace(/\p{Sc}/gu, '').trim());
    if (!parts) return undefined;
    const [, sign, whole, fraction = ''] = parts;
    // A point before exactly three digits can separate thousands, as in 1.234, so report the text instead of guessing.
    if (/^[1-9]\d{0,2}$/.test(whole) && fraction.length === 4) return undefined;
    const value = Number(whole.replaceAll(',', '') + fraction);
    return sign && sign !== '+' ? -value : value;
  }

  function recordBoolean(text) {
    if (/^(?:true|yes)$/i.test(text)) return true; // Accept only whole words so a sentence is not a value.
    if (/^(?:false|no)$/i.test(text)) return false; // Any other text is reported instead of guessed.
    return undefined;
  }

  function recordDate(text) {
    // Accept an ISO date with an optional time and zone. Other formats can swap the day and month.
    const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[-+]\d{2}:?\d{2})?)?$/.exec(text.trim());
    return iso && !Number.isNaN(Date.parse(iso[1])) ? iso[0] : undefined;
  }

  function recordContent(el) {
    if (insideSensitive(el)) return { text: '', withheld: true };
    if (el.isContentEditable || el.matches('input, textarea, select, progress, meter')) return recordReading(treeValue(el));
    const { texts, hidden } = recordLines(el);
    // Read all lines together so a private number that continues on another line is masked as a whole.
    const { text, withheld } = recordReading(texts.join(' '));
    // Icons and rating widgets carry their meaning in an accessible name.
    return { text: text || treeCompact(treeName(el, false).text), withheld: withheld || hidden };
  }

  function recordLines(root) {
    const texts = [];
    const lines = textLines(({ parts }) => texts.push(parts.join('')));
    let hidden = false;
    for (const node of readableNodes(root)) {
      if (node.nodeType === 1) {
        scanElement(node, lines);
        hidden ||= sensitive(node) && displayAllowed(node);
      } else if (node.nodeType === textNode && readableText(node)) lines.add(node, node.nodeValue); // Text nodes have node type 3.
    }
    lines.finish();
    return { texts, hidden };
  }

  function recordReading(raw) {
    const text = treeCompact(raw);
    return { text, withheld: text.includes('[masked]') };
  }

  function extractionField(encoder, budget, start = 0) {
    let consumed = 0;
    let seen = 0;
    const field = { parts: [], left: 0, cut: 0, add, omissions };
    function add(part, cut = false) {
      if (seen++ < start) return true;
      const bytes = encoder.encode(JSON.stringify(part)).length + 1;
      // The first part is always taken, so a continued read advances. After one part waits, the rest wait in order.
      if (field.left || (field.parts.length && consumed + bytes > budget)) {
        field.left += 1;
        return false;
      }
      consumed += bytes;
      field.parts.push(part);
      field.cut += Number(cut);
      return true;
    }
    function omissions() {
      return [
        ...(field.cut ? [{ reason: 'truncated', count: field.cut }] : []),
        ...(field.left ? [{ reason: 'limit', count: field.left, next: start + field.parts.length }] : []),
      ];
    }
    return field;
  }

  function extractText(root, field, matches) {
    const lines = textLines(({ parts }) => extractTextParts(parts, field, matches));
    for (const node of readableNodes(root)) {
      if (node.nodeType === 1) scanElement(node, lines);
      else if (node.nodeType === textNode && readableText(node)) lines.add(node, node.nodeValue);
    }
    lines.finish();
  }

  // Long text is returned in parts so a later read can continue it. Cut between words where possible,
  // because the parts are joined with a space.
  const extractedChunk = /[\s\S]{1,4000}(?!\S)|[\s\S]{1,4000}/g;
  const textNode = 3; // A text node carries rendered text in nodeValue rather than child elements.

  function extractTextParts(parts, field, matches) {
    const combined = treeCompact(parts.join(''));
    const eligible = combined.includes('[masked]') ? [combined] : parts;
    for (const part of eligible) {
      const text = clean(part, Infinity);
      if (text && matches(text)) {
        for (const chunk of text.match(extractedChunk)) field.add(chunk.trim());
      }
    }
  }

  function extractElements(root, kind, context) {
    for (const node of readableNodes(root)) {
      if (node.nodeType === 1 && extractElement(node, kind, context) === 'stop') break;
    }
  }

  function extractElement(node, kind, context) {
    if (kind === 'headings' && node.matches('h1, h2, h3, h4, h5, h6, [role=heading]')) return extractHeading(node, context);
    if (kind === 'links' && node.matches('a[href], area[href]')) return extractLink(node, context);
    if (kind === 'table' && node.localName === 'table') return extractTable(node, context);
  }

  // Extraction reads names and cells in full.
  const fullLabel = { maxChars: Infinity };

  function fullName(node, fallback) {
    const named = node.getAttribute('aria-label') || labelReferences(node).map((el) => readLabel(el, fullLabel)).join(' ');
    return extractedPart(named || (fallback ? readLabel(fallback, fullLabel) : ''));
  }

  // One string stops at the length where a tree read cuts one node. A scoped text read returns the rest.
  function extractedPart(raw) {
    const text = clean(raw, Infinity);
    return { text: text.slice(0, treeTextLimit), cut: text.length > treeTextLimit };
  }

  function extractHeading(node, { field, matches }) {
    if (!visible(node) || sensitive(node)) return;
    const { text, cut } = fullName(node, node);
    const level = headingLevel(node);
    if (text && matches(text)) field.add({ text, ...(level && { level }) }, cut);
  }

  function headingLevel(node) {
    const level = Number(node.getAttribute('aria-level') ?? node.localName.slice(1));
    return level >= 1 && level <= 6 && Number.isInteger(level) ? level : undefined;
  }

  function safeExtractedPath(url) {
    return url.origin === location.origin && !url.username && !url.password && ['http:', 'https:'].includes(url.protocol)
      && !url.pathname.startsWith('//') && clean(url.pathname, Infinity) === url.pathname;
  }

  function extractLink(node, { field, matches }) {
    if (!visible(node) || sensitive(node) || !URL.canParse(linkHref(node), location.href)) return;
    const url = new URL(linkHref(node), location.href);
    const { text, cut } = extractedPart(label(node, Infinity, true));
    if (safeExtractedPath(url) && matches(text)) field.add({ text, path: url.pathname }, cut);
  }

  function extractTable(node, { field, matches }) {
    if (!visible(node) || sensitive(node) || !matches(fullName(node, node.caption).text)) return;
    extractRows(node, field);
    return 'stop';
  }

  function extractRows(node, field) {
    for (const row of Array.prototype.slice.call(node.rows).filter((candidate) => visible(candidate))) {
      const cells = Array.prototype.slice.call(row.cells).filter((cell) => visible(cell))
        .map((cell) => extractedPart(sensitive(cell) ? '' : readLabel(cell, fullLabel)));
      field.add(cells.map(({ text }) => text), cells.some(({ cut }) => cut));
    }
  }
