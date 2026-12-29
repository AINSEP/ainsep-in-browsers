
  // These elements show no text of their own, or only field values, media and other documents.
  const contentSkipped = `${treeSkipped}, ${treeLeaf}, input, select, [hidden=until-found]`;
  const contentMarks = { b: 'strong', strong: 'strong', i: 'em', em: 'em', s: 'del', del: 'del', code: 'code', kbd: 'code', samp: 'code' };
  // Table sections and columns only group the rows.
  const contentTransparent = new Set(['thead', 'tbody', 'tfoot', 'colgroup', 'col']);
  /** @type {Record<string, (element: any) => {tag: string} | undefined>} */
  const contentElements = {
    a: contentLink, img: contentImage,
    pre: (el) => ({ tag: 'pre', text: composedText(el), language: contentLanguage(el) }),
    br: () => ({ tag: 'br' }), hr: () => ({ tag: 'hr' }), li: () => ({ tag: 'li' }), blockquote: () => ({ tag: 'blockquote' }),
    ul: () => ({ tag: 'ul' }), menu: () => ({ tag: 'ul' }), ol: ({ start }) => ({ tag: 'ol', start }),
    table: (el) => ({ tag: 'table', layout: el.matches('[role=presentation], [role=none]') }),
    tr: () => ({ tag: 'row' }),
    td: ({ colSpan, rowSpan }) => ({ tag: 'cell', colSpan, rowSpan }),
    th: ({ colSpan, rowSpan }) => ({ tag: 'heading-cell', colSpan, rowSpan }),
  };

  // Reads the main content as a flat list of elements and text, which the controller writes as Markdown.
  function readContent() {
    if (document.contentType === 'application/pdf') return { pdf: true }; // The viewer keeps the text out of the page.
    const { source, root } = operation.embedded ? { source: 'body', root: documentRoot } : contentRoot();
    const tokens = [];
    if (!operation.embedded || !undisplayedFrame()) contentNode(root, { style: getComputedStyle(root), tokens });
    maskContentRuns(tokens);
    return { title: pageTextTitle(), source, tokens };
  }

  function canReadRenderedText(root) {
    for (const node of readableNodes(root)) {
      if (node.nodeType !== 1) continue;
      if (elementShadow(node) || node.matches('[inert], [aria-hidden="true"], textarea, select') || sensitive(node)) return false;
    }
    return true;
  }

  function composedText(root) {
    const html = /** @type {HTMLElement} */ (root);
    if (typeof html.innerText === 'string' && visible(root) && canReadRenderedText(root)) {
      return normalizePageText(html.innerText);
    }
    const read = { ...renderedLines(), readable: textReader(true) };
    for (const node of readableNodes(root)) collectRenderedNode(node, read);
    return normalizePageText(read.text());
  }

  function collectRenderedNode(node, { readable, lines, breakLine }) {
    if (node.nodeType === textNode) {
      if (readable(node)) lines.add(node, node.nodeValue);
      return;
    }
    if (node.nodeType !== 1 || !displayAllowed(node)) return;
    if (node.localName === 'br' && !insideSensitive(node)) breakLine();
    else lines.enter(node);
  }

  function renderedLines() {
    let text = '';
    let previous;
    let breaks = 0;
    const lines = textLines(({ flow, parts }) => {
      const part = renderedRun(flow, parts.join(''));
      if (!part) return;
      if (text) text += renderedSeparator(previous, flow, breaks);
      text += part;
      breaks = 0;
      previous = flow;
    });
    return {
      lines,
      breakLine() {
        lines.finish();
        breaks++;
      },
      text() {
        lines.finish();
        return text;
      },
    };
  }

  function renderedSeparator(previous, flow, breaks) {
    if (breaks) return '\n'.repeat(breaks);
    const cell = closestComposed(flow, 'td, th');
    const priorCell = closestComposed(previous, 'td, th');
    if (cell && priorCell && cell !== priorCell && cell.parentElement === priorCell.parentElement) return '\t';
    // Paragraphs have an extra rendered line break; other block boundaries use a single break.
    return flow?.localName === 'p' || previous?.localName === 'p' ? '\n\n' : '\n';
  }

  function renderedRun(flow, raw) {
    // These whitespace modes retain indentation and explicit newlines.
    const preservesWhitespace = flow && (closestComposed(flow, 'pre') || /^(?:pre|break-spaces)/.test(getComputedStyle(flow).whiteSpace));
    // CSS collapses ASCII whitespace in ordinary text. Nonbreaking spaces retain their visible spacing.
    return preservesWhitespace ? raw : raw.replace(/[ \t\n\r\f]+/gu, ' ').trim();
  }

  function normalizePageText(text) {
    return text.toWellFormed()
      // Drop controls that would occupy six bytes in the JSON reply. Keep line breaks and tabs.
      .replace(/[^\P{Cc}\t\n]/gu, '')
      .replace(textPattern, '[masked]');
  }

  function contentRoot() {
    const roots = composedMatches(document, 'main, [role="main"], article');
    let article;
    for (const root of roots) {
      if (!visible(root)) continue;
      const text = composedText(root);
      if (!text.trim()) continue;
      if (!root.matches('article') || root.matches('[role="main"]')) return { source: 'main', root, text };
      if (!article || text.length > article.text.length) article = { source: 'article', root, text };
    }
    return article ?? { source: 'body', root: documentRoot };
  }

  function plainPageText() {
    if (document.contentType === 'application/pdf') return { pdf: true };
    const { offset = 0, maxChars = 20_000 } = operation; // Match the existing paged plain-text reply.
    const { source, root, text = composedText(root) } = contentRoot();
    let end = Math.min(text.length, offset + maxChars);
    // Never divide the two UTF-16 code units of a supplementary character across replies.
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    const truncated = end < text.length;
    return {
      title: pageTextTitle(), source, text: text.slice(offset, end).toWellFormed(),
      offset, totalChars: text.length, truncated, ...(truncated && { nextOffset: end }),
    };
  }

  function pageTextTitle() {
    // Long titles are rare, and this leaves the rest of the reply for content.
    return document.title.slice(0, treeTitleLimit).toWellFormed();
  }

  function contentNode(node, { style, tokens }) {
    if (node.nodeType === 3) contentText(node, { style, tokens }); // 3 is a text node.
    else if (node.nodeType === 1 && pageNode(node) && !node.matches(contentSkipped)) contentElement(node, tokens);
  }

  function contentElement(el, tokens) {
    const style = getComputedStyle(el);
    if (!readableLevel(el, true)) return;
    const token = contentToken(el, style);
    if (['img', 'pre', 'br', 'hr'].includes(token?.tag)) {
      if (style.visibility === 'visible') tokens.push(token);
      return;
    }
    if (token) tokens.push(token);
    for (const child of contentChildren(el)) contentNode(child, { style, tokens });
    if (token) tokens.push({ end: token.tag, ...(token.block && { block: true }) });
  }

  function contentChildren(node) {
    // A closed section keeps only its summary on the page.
    if (node.localName === 'details' && !node.open) return node.querySelectorAll(':scope > summary');
    return composedChildren(node, elementShadow(node));
  }

  const markdownInline = new Set(['a', 'img', ...Object.values(contentMarks)]);

  function maskContentRuns(tokens) {
    let run = [];
    const flush = () => {
      maskMarkdownRun(tokens, run);
      run = [];
    };
    for (const [index, token] of tokens.entries()) {
      if (typeof token === 'string') run.push(index);
      else if (token.block || !markdownInline.has(token.tag ?? token.end)) flush();
    }
    flush();
  }

  function maskMarkdownRun(tokens, run) {
    const joined = run.map((index) => tokens[index]).join('');
    const spans = Array.from(joined.matchAll(textPattern), (match) => ({
      start: match.index, end: match.index + match[0].length,
    }));
    if (!spans.length) return;
    const cursor = { offset: 0, next: 0 };
    for (const index of run) tokens[index] = maskMarkdownPart(tokens[index], spans, cursor);
  }

  function maskMarkdownPart(text, spans, cursor) {
    const start = cursor.offset;
    const end = start + text.length;
    let written = '';
    let remaining = 0;
    for (let span = spans[cursor.next]; span && span.start < end; span = spans[cursor.next]) {
      const first = Math.max(remaining, span.start - start);
      written += text.slice(remaining, first);
      if (span.start >= start) written += '[masked]';
      remaining = span.end - start;
      if (span.end > end) break;
      cursor.next++;
    }
    cursor.offset = end;
    return written + text.slice(remaining);
  }

  function contentText({ nodeValue }, { style, tokens }) {
    if (style.visibility !== 'visible') return;
    // Styles such as pre-wrap keep the line breaks of the text, as in many chats.
    const keepsLines = /^(?:pre|break)/.test(style.whiteSpace);
    // Drop control characters other than tab and newline. JSON would expand each one to a six-byte escape.
    const text = nodeValue.toWellFormed().replace(/[^\P{Cc}\t\n]/gu, '');
    tokens.push(keepsLines ? text : text.replace(/\s+/g, ' '));
  }

  function contentToken(el, { display }) {
    if (contentTransparent.has(el.localName)) return undefined;
    const block = !/^(?:inline|contents|ruby)/.test(display); // Anything else starts a new line.
    const level = el.matches('h1, h2, h3, h4, h5, h6, [role=heading]') && headingLevel(el);
    if (level) return { tag: 'heading', level };
    const mark = contentMarks[el.localName];
    const token = mark ? { tag: mark } : contentElements[el.localName]?.(el);
    if (token) return block ? { ...token, block } : token;
    return block ? { tag: 'div' } : undefined;
  }

  function contentLink(el) {
    // Script links lead nowhere outside the page, so only their text remains.
    if (!/^(?:https?|mailto|tel):/.test(el.href)) return undefined;
    return { tag: 'a', href: el.href, name: clean(el.getAttribute('aria-label') || el.title) };
  }

  function contentImage(el) {
    const name = clean(el.alt);
    const src = el.currentSrc || el.src;
    // An image without a description is decoration. A data URL would repeat the whole file.
    return name ? { tag: 'img', name, src: /^https?:/.test(src) ? src : '' } : undefined;
  }

  function contentLanguage(el) {
    // Highlighters name the language in a class of the block or of the code inside it.
    const names = `${el.className} ${el.querySelector('code')?.className ?? ''}`;
    return /(?:^|\s)lang(?:uage)?-([\w+#-]+)/.exec(names)?.[1];
  }
