  const unsafeElements = 'script, style, noscript, template';

  // A browser drops everything that can run code from pasted markup. The editing command does not, so drop it here.
  // The editor parses the result again, and nested SVG, MathML and forms can come out differently the second time. So
  // repeat until another parse changes nothing, which shows that the editor gets exactly what was checked.
  function fetchedHtmlTokens() {
    const { markup, base } = operation;
    const { body } = pastedContent(markup, true);
    const root = body.querySelector('main, [role=main], article') ?? body;
    const tokens = [];
    const skip =
      'script, style, noscript, template, iframe, object, embed, input, textarea, select, [hidden], [inert], [aria-hidden=true]';
    function link(node) {
      const href = node.getAttribute('href');
      if (!href || !URL.canParse(href, base)) return undefined;
      const url = new URL(href, base);
      if (['http:', 'https:', 'mailto:'].includes(url.protocol) && !url.username && !url.password) {
        // Retain the link destination without response-provided query strings or fragments.
        url.search = '';
        url.hash = '';
        return { tag: 'a', href: url.href };
      }
    }
    function tokenFor(node) {
      // Only headings with a native HTML level receive Markdown heading syntax.
      if (/^h[1-6]$/i.test(node.localName)) return { tag: 'heading', level: Number(node.localName[1]) };
      if (node.localName === 'a') return link(node);
      if (node.localName === 'br') return { tag: 'br' };
      if (node.matches('p, main, div, section, article, li, tr')) return { tag: 'div', block: true };
    }
    function visit(node) {
      // Node types 3 and 1 identify text and element nodes.
      if (node.nodeType === 3) {
        // Source whitespace outside preformatted content renders as a single space.
        tokens.push(node.nodeValue.replace(/\s+/gu, ' '));
        return;
      }
      if (node.nodeType !== 1 || node.matches(skip)) return;
      const token = tokenFor(node);
      if (token) tokens.push(token);
      for (const child of node.childNodes) visit(child);
      if (token && token.tag !== 'br') tokens.push({ end: token.tag });
    }
    visit(root);
    maskContentRuns(tokens);
    return { tokens };
  }

  function pastedContent(markup, detached = false) {
    let html = markup;
    // Ordinary markup settles in two or three rounds.
    for (let round = 0; round < 10; round++) {
      const { body } = new DOMParser().parseFromString(html, 'text/html');
      for (const el of body.querySelectorAll('*')) dropCode(el);
      // Fetch readers consume the cleaned detached tree directly. Only paste needs a reparsing check.
      if (detached) return { body, html: body.innerHTML, text: body.textContent };
      if (body.innerHTML === html) return { html, text: body.textContent };
      html = body.innerHTML;
    }
    return undefined;
  }

  function dropCode(el) {
    if (el.matches(unsafeElements)) el.remove();
    for (const name of el.getAttributeNames()) if (runsCode(name, el.getAttribute(name))) el.removeAttribute(name);
  }

  function runsCode(name, value) {
    // A browser skips control characters and spaces when it reads the scheme of an address. Several attributes hold
    // addresses, and an SVG animation can write one later from its list of values, so check every value.
    const address = Array.from(value).filter((character) => character > ' ').join('').toLowerCase();
    const addresses = name === 'values' ? address.split(';') : [address];
    return name.startsWith('on') || name === 'srcdoc' || addresses.some((item) => item.startsWith('javascript:'));
  }
