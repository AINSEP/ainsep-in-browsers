
  function findText() {
    if (operation.kind === 'wait-probe' && operation.ref) return waitForRef();
    if (operation.embedded && undisplayedFrame()) return { matched: false, omitted: false };
    const query = String(operation.query ?? '').trim().replace(/\s+/g, ' ');
    if (!query) return { error: 'Provide a literal search term.' };
    const result = textMatches(query, operation.kind === 'wait-probe' ? 1 : 10);
    if (operation.kind === 'wait-probe') return { matched: result.matches.length > 0, omitted: !result.matches.length && result.omitted };
    return { title: clean(document.title), ...result };
  }

  // Text in a collapsed or hidden frame is not on the page. Only a same-origin frame can read its owner's style.
  function undisplayedFrame() {
    if (!window.innerWidth || !window.innerHeight) return true;
    /** @type {Window} */
    let view = window;
    for (; view.frameElement; view = view.parent) {
      if (!visible(view.frameElement)) return true;
    }
    return false;
  }

  const searchSynonyms = [
    ['sign in', 'log in', 'login', 'logon'],
    ['sign up', 'register', 'create account'],
    ['checkout', 'check out', 'purchase', 'buy'],
    ['search', 'look up', 'find'],
    ['delete', 'remove', 'discard'],
    ['add', 'new', 'create'],
    ['email', 'e mail', 'mail'],
    ['textbox', 'field', 'input', 'text box'],
    ['combobox', 'dropdown', 'drop down', 'selector'],
    ['checkbox', 'check box', 'tick box'],
  ];
  const searchFiller = new Set(['the', 'a', 'an', 'to', 'for', 'in', 'on', 'with', 'of', 'and', 'please', 'click']);
  // One more than a reply holds, so the caller can tell that another reply follows.
  const searchResults = 51;
  // Show a little text before the hit so a pattern match reads in context.
  const patternLeadChars = 40;
  // Keep each pattern excerpt and its context short so a reply full of matches stays readable.
  const patternExcerptChars = 240;
  const patternContextChars = 240;
  // Three named ancestors plus a nearby heading identify where a match lives.
  const patternContextParts = 3;

  function searchWords(value) {
    // Use Unicode letters and numbers so punctuation and word boundaries work across scripts.
    return clean(value).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  }

  function searchPhrase(value) {
    let phrase = ' ' + searchWords(value).join(' ') + ' ';
    for (const [canonical, ...aliases] of searchSynonyms) {
      for (const alias of aliases) phrase = phrase.replaceAll(' ' + alias + ' ', ' ' + canonical + ' ');
    }
    return phrase.trim();
  }

  function nearbyText(el) {
    const section = closestComposed(el, 'fieldset, section, article, form, [role=group], li, tr');
    const heading = section?.querySelector('legend, h1, h2, h3, h4, h5, h6, th');
    const near = el.previousElementSibling === heading ? null : el.previousElementSibling;
    const parts = [section?.getAttribute('aria-label'), heading && labelText(heading), near && labelText(near)];
    return clean(parts.filter(Boolean).join(' '));
  }

  function searchScore(terms, phrase, facets) {
    let score = 0;
    for (const term of terms) {
      const weight = Math.max(...facets.map(({ words, weight }) => words.has(term) ? weight : 0));
      if (!weight) return 0;
      score += weight;
    }
    // Exact short names outrank matches assembled from a role and nearby text.
    return score + (facets[0].phrase === phrase ? 10 : 0);
  }

  function rankedCandidate(el, query) {
    if (!matchesControl(el, treeActionable) || !visible(el) || sensitive(el)) return undefined;
    const role = treeRole(el);
    const name = clean(treeName(el, treeContentRoles.has(role)).text);
    const context = nearbyText(el);
    // Names and associated labels are stronger evidence than placeholder, role or surrounding copy.
    const facets = [[name, 6], [label(el), 6], [el.getAttribute('placeholder'), 4], [role, 4], [context, 2]]
      .map(([value, weight]) => {
        const phrase = searchPhrase(value);
        return { phrase, words: new Set(phrase.split(' ')), weight: Number(weight) };
      });
    const score = searchScore(query.terms, query.phrase, facets);
    return score ? { el, score, role, name, context } : undefined;
  }

  function rankFind() {
    const root = operation.ref ? globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el : documentRoot;
    if (!root?.isConnected) return { error: 'The search reference is no longer available.' };
    // An imperative opener describes the search action, except when the query is just that word.
    const query = operation.query.replace(/^(?:find|locate|show me)\s+/iu, '');
    const phrase = searchPhrase(query);
    const terms = [...new Set(phrase.split(' ').filter((word) => word && !searchFiller.has(word)))];
    const matches = [];
    for (const node of readableNodes(root)) {
      if (!terms.length) break;
      const match = rankedCandidate(node, { phrase, terms });
      if (match) matches.push(match);
    }
    matches.sort((a, b) => b.score - a.score);
    const limit = operation.limit ?? searchResults;
    const refAt = searchRefs();
    const ranked = matches.slice(0, limit).map(({ el, ...candidate }, index) => ({
      ...candidate,
      ref: stableRef(el, refAt(index)),
      text: candidate.name,
      label: candidate.name,
    }));
    const literal = textMatches(query.trim(), Infinity, root);
    const names = new Set(ranked.map(({ text }) => text));
    const text = literal.matches.filter((match) => !names.has(match.text)).map(({ text }) => ({ text, score: 0 }));
    return { title: clean(document.title), matches: [...ranked, ...text].slice(0, limit), omitted: literal.omitted };
  }

  // A reference ends in at most three digits, so a long result list takes a new prefix after every 999 matches.
  function searchRefs() {
    const ids = [operation.snapshotId ?? searchReferenceId()];
    return (index) => `${(ids[Math.floor(index / 999)] ??= searchReferenceId())}:${(index % 999) + 1}`;
  }

  function patternFind() {
    const root = operation.ref ? globalThis.__ainsepDocumentNodes?.get(operation.ref)?.el : documentRoot;
    if (!root?.isConnected) return { error: 'The search reference is no longer available.' };
    let term;
    try {
      // Match literal search with Unicode-aware, case-insensitive matching.
      term = new RegExp(operation.pattern, 'iu');
    } catch {
      // The protocol validates first, but a direct page call must still fail safely.
      return { error: 'Invalid search pattern.' };
    }
    const refAt = searchRefs();
    return {
      title: clean(document.title),
      omitted: false,
      matches: patternMatches(term, root).map(({ el, ...match }, index) => ({
        ...match,
        ...(el && { ref: stableRef(el, refAt(index)) }),
      })),
    };
  }

  function patternMatches(term, root) {
    const scan = { term, found: [], named: [], lines: textLines((line) => patternLine(line, scan)) };
    const limit = operation.limit ?? searchResults;
    for (const node of readableNodes(root)) {
      if (scan.found.length >= limit) break;
      if (node.nodeType === 3) patternText(node, scan); // Text nodes have node type 3.
      else if (node.nodeType === 1) patternElement(node, scan);
    }
    scan.lines.finish();
    return scan.found.slice(0, limit);
  }

  function patternText(node, scan) {
    if (readableText(node)) scan.lines.add(node, node.nodeValue);
  }

  function patternLine({ node, parts }, scan) {
    // Compact the whole line so a private number split across inline elements is masked as a whole.
    const text = treeCompact(parts.join(''));
    const excerpt = text && matchExcerpt(text, scan.term);
    // A matching heading, link or button already reports the text it is named by.
    const reported = scan.named.some(({ el, name }) => name.includes(text) && containsComposed(el, node));
    if (!excerpt || reported) return;
    const parent = composedParent(node);
    scan.found.push({ text: excerpt, context: patternContext(parent, parent) });
  }

  function patternElement(el, scan) {
    if (el.localName === 'br') scan.lines.finish();
    else scan.lines.enter(el);
    const role = treeRole(el);
    const name = treeCompact(treeName(el, treeContentRoles.has(role)).text);
    if (!name || !scan.term.test(name)) return;
    const parent = composedParent(el);
    if (!displayAllowed(el) || sensitive(el) || closestComposed(parent, privateText)) return;
    scan.named.push({ el, name });
    const shown = name.slice(0, patternExcerptChars);
    const actionable = (el.matches(treeActionable) || svgLink(el)) && visible(el);
    scan.found.push({ role, name: shown, label: shown, context: patternContext(el, parent), ...(actionable && { el }) });
  }

  function matchExcerpt(value, term) {
    const index = value.search(term);
    if (index < 0) return undefined;
    const start = Math.max(0, index - patternLeadChars);
    return value.slice(start, start + patternExcerptChars).trim();
  }

  function patternContext(el, nearest) {
    const parts = [];
    for (let ancestor = nearest; ancestor?.nodeType === 1; ancestor = composedParent(ancestor)) {
      const role = treeRole(ancestor);
      if (!treeQuiet.has(role)) {
        const name = treeCompact(treeName(ancestor, treeContentRoles.has(role)).text);
        if (name) parts.unshift(`${role} ${name}`);
      }
      if (parts.length === patternContextParts) break;
    }
    const nearby = nearbyText(el);
    if (nearby) parts.push(nearby);
    return clean(parts.join(' > '), patternContextChars);
  }
