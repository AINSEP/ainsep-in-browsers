
  function extract() {
    const { root, error } = extractionRoot();
    return error ? { error } : extractFields(root);
  }

  /** @returns {{ root?: Element, error?: string }} */
  function extractionRoot() {
    if (!operation.ref) return { root: documentRoot };
    const entry = globalThis.__ainsepDocumentNodes?.get(operation.ref);
    if (!entry?.el || !visible(entry.el) || entry.signature !== JSON.stringify(description(entry.el))) {
      return { error: 'The extraction target changed. Take a fresh snapshot.' };
    }
    const root = entry.el;
    if (sensitive(root) || closestComposed(root, privateText)) return { error: 'This element requires manual inspection.' };
    return { root };
  }

  function extractFields(root) {
    const lists = operation.fields.filter(({ kind }) => kind === 'records').length;
    const budgets = {
      // The reply carries a result twice, so keep both copies of all fields well inside the message limit.
      records: Math.floor(48_000 / lists),
      // Share a second budget across all other requested fields.
      other: Math.floor(32_000 / (operation.fields.length - lists)),
    };
    const results = [];
    const omitted = [];
    const omissions = {};
    for (const request of operation.fields) {
      const { name } = request;
      const read = extractRequest(root, request, budgets);
      if (read.error) return { error: `${name}: ${read.error}` };
      if (read.limited) omitted.push(name);
      if (read.omissions) omissions[name] = read.omissions;
      results.push([name, read.value]);
    }
    const reported = lists || Object.keys(omissions).length;
    return { fields: Object.fromEntries(results), omitted, ...(reported && { omissions }) };
  }

  /** @returns {{ value?: any, limited?: boolean, omissions?: object[], error?: string }} */
  function extractRequest(root, request, budgets) {
    const { kind } = request;
    // Snapshots cut the title to the same length.
    if (kind === 'title') return { value: clean(document.title, 160) };
    const matches = phraseMatcher(request);
    const encoder = new TextEncoder();
    // Records skip to their start position before they are read.
    if (kind === 'records') return extractRecords(root, request, extractionField(encoder, budgets.records));
    const field = extractionField(encoder, budgets.other, request.start);
    if (kind === 'text') extractText(root, field, matches);
    else extractElements(root, kind, { field, matches });
    const omissions = field.omissions();
    return {
      value: kind === 'text' ? field.parts.join(' ') : field.parts,
      limited: omissions.length > 0,
      ...(omissions.length && { omissions }),
    };
  }

  function phraseMatcher({ match }) {
    // Compare text the way it reads, with each whitespace run as one space.
    const query = match?.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    return (value) => !query || value.toLocaleLowerCase().includes(query);
  }

  /** @returns {{ value?: any, limited?: boolean, omissions?: object[], error?: string }} */
  function extractRecords(root, request, field) {
    const { item, columns, start = 0 } = request;
    const { scan, items, error } = recordItems(root, request);
    if (error) return { error };
    for (const el of items.slice(start)) {
      if (!field.add(readRecord(el, item, columns))) break;
    }
    const left = Math.max(items.length - start - field.parts.length, 0);
    const omissions = [
      ...regionOmissions(scan),
      ...columnOmissions(field.parts),
      ...(left ? [{ reason: 'limit', count: left, next: start + field.parts.length }] : []),
    ];
    return { value: field.parts.map(({ values }) => values), limited: left > 0, omissions };
  }

  /** @returns {{ section?: Element, scan?: any, items?: Element[], error?: string }} */
  function recordItems(root, request) {
    const { item, within, columns, match } = request;
    if (![item, within, ...columns.map(({ selector }) => selector)].every(validSelector)) return { error: 'Invalid CSS selector.' };
    const sections = within ? scanRecords(root, within).shown : [root];
    if (sections.length !== 1) {
      return { error: `The within selector matched ${sections.length} visible elements. Choose one section.` };
    }
    const [section] = sections;
    const scan = scanRecords(section, item);
    const matches = phraseMatcher(request);
    const items = match ? scan.shown.filter((el) => matches(recordContent(el).text)) : scan.shown;
    return { section, scan, items };
  }

  // A list can load more rows as it scrolls, or keep only the visible ones on the page. Read it one step at a time.
  // The controller asks for each step, so a stopped task ends the scrolling at once.
  async function collectStart() {
    const { root, error } = extractionRoot();
    if (error) return { error };
    const list = recordItems(root, operation.field);
    if (list.error) return { error: list.error };
    const area = listArea(list);
    if (!area) return { error: 'This document has no scrollable area.' };
    globalThis.__ainsepCollection = {
      root, area, top: area.scrollTop, scan: list.scan, counts: new Map(), problems: [], empty: 0,
    };
    if (area.scrollTop) await scrollList(area, -area.scrollTop);
    return { ready: true };
  }

  /** @param {{ section?: Element, scan?: { shown: Element[] } }} list */
  function listArea({ section, scan }) {
    const area = findScrollableArea(scan.shown[0] ?? section, false);
    // The viewport takes over the body's scrolling, unless the root element has its own.
    const viewport = !area || (area === document.body && getComputedStyle(document.documentElement).overflowY === 'visible');
    return viewport ? document.scrollingElement : area;
  }

  /** @returns {Promise<{ records?: object[], more?: boolean, moved?: boolean, hidden?: boolean, error?: string }>} */
  async function collectStep() {
    const state = globalThis.__ainsepCollection;
    if (!state) return { error: 'The list is no longer being read. Start again.' };
    const list = recordItems(state.root, operation.field);
    if (list.error) return { error: list.error };
    state.scan = list.scan;
    // An app can replace the whole list while it loads.
    if (!state.area.isConnected) state.area = listArea(list);
    const { records, more, awaited } = unseenRecords(list.items, state);
    if (awaited) await pageChanged(1000, () => true); // The same patience as at the end of the list.
    const moved = !more && await scrollList(state.area, state.area.clientHeight * listOverlap);
    return { records, more, moved, hidden: document.hidden };
  }

  // Overlap neighboring steps so that a list that keeps only its visible rows never skips one.
  const listOverlap = 0.8;

  function unseenRecords(items, state) {
    const { item, columns } = operation.field;
    const onPage = new Map();
    const records = [];
    let size = 0;
    let empty = 0;
    for (const el of items) {
      const { values, problems } = readRecord(el, item, columns);
      const key = JSON.stringify(values);
      if (Object.values(values).every((value) => value === null)) empty += 1;
      else if (!countedBefore(key, onPage, state.counts)) {
        size += key.length;
        // Keep one reply between the page and the extension at a moderate size, with at least one record.
        if (records.length && size > 48_000) return { records, more: true };
        state.counts.set(key, onPage.get(key));
        state.problems.push({ problems });
        records.push(values);
      }
    }
    const awaited = awaitedRows(empty, state);
    return { records, more: awaited, awaited };
  }

  // Rows leave and return as a list scrolls. Equal records are separate only if the page shows them together.
  function countedBefore(key, onPage, counts) {
    const count = (onPage.get(key) ?? 0) + 1;
    onPage.set(key, count);
    return count <= (counts.get(key) ?? 0);
  }

  // Placeholder rows fill in a moment later, while a header row stays empty. Wait once for each new group.
  function awaitedRows(empty, state) {
    const added = empty > state.empty;
    state.empty = empty;
    return added;
  }

  async function scrollList(area, top) {
    const { scrollTop, scrollHeight } = area;
    area.scrollBy({ top, behavior: 'instant' });
    // Browsers send no scroll events in a background tab, and many lists need them to show their next rows.
    if (document.hidden) (area === document.scrollingElement ? document : area).dispatchEvent(new Event('scroll'));
    const moved = area.scrollTop !== scrollTop;
    // At the end, more rows can take a while to arrive. Between steps, the page needs only a moment to draw.
    await pageChanged(moved ? 60 : 1000, () => moved || area.scrollHeight > scrollHeight);
    return moved || area.scrollHeight > scrollHeight;
  }

  // Waits up to the given time for a change that counts, and then until the page is still.
  function pageChanged(patience, counts) {
    return new Promise((/** @type {(value?: any) => void} */ resolve) => {
      const finish = () => {
        observer.disconnect();
        clearTimeout(timer);
        clearTimeout(last);
        resolve();
      };
      const observer = new MutationObserver(() => {
        if (!counts()) return;
        clearTimeout(timer);
        timer = setTimeout(finish, 60); // Long enough for a list that draws its rows in several parts.
      });
      observer.observe(document, { childList: true, subtree: true, characterData: true });
      let timer = setTimeout(finish, patience);
      const last = setTimeout(finish, patience + 300); // An animated page never becomes still.
    });
  }

  function collectStop() {
    const state = globalThis.__ainsepCollection;
    if (!state) return { omissions: [] };
    delete globalThis.__ainsepCollection;
    state.area.scrollTo({ top: state.top, behavior: 'instant' });
    const { scan, empty, problems } = state;
    return { omissions: [...regionOmissions(scan), ...(empty ? [{ reason: 'empty', count: empty }] : []), ...columnOmissions(problems)] };
  }

  function validSelector(selector) {
    try {
      if (selector) document.createDocumentFragment().querySelector(selector);
      return true;
    } catch {
      return false;
    }
  }
