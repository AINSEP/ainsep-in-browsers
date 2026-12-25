// These fixed functions run in the verified document's main world.
export function pageRequestControl({ id, phase, group }) {
  const requests = (globalThis[Symbol.for('ainsep-page-requests')] ??= new Map());
  if (phase === 'forget-tools') {
    globalThis[Symbol.for('ainsep-webmcp-registrations')]?.delete(group);
    return { cleared: true };
  }
  if (phase === 'arm') {
    requests.set(id, { controller: new AbortController() });
    return { ready: true };
  }
  const request = requests.get(id);
  requests.delete(id);
  request?.controller.abort();
  return { cleared: true };
}

export async function fetchDocumentRequest({ id, url, format, byteLimit }) {
  const request = globalThis[Symbol.for('ainsep-page-requests')]?.get(id);
  if (!request) return { error: 'The document operation ended before dispatch.' };
  const { signal } = request.controller;
  const response = await fetch(url, { method: 'GET', credentials: 'include', signal });
  const contentType = response.headers.get('content-type') ?? '';
  const metadata = { url: response.url, status: response.status, ok: response.ok, contentType };
  const reader = response.body?.getReader();
  const chunks = [];
  let bytes = 0;
  if (reader) {
    try {
      for (;;) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > byteLimit) throw new Error('The response exceeds the existing file export size.');
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  const blob = new Blob(chunks);
  if (contentType.includes('html')) {
    request.html = await blob.text();
    return { ...metadata, html: true, format: format === 'markdown' ? 'markdown' : 'text' };
  }
  const text =
    !contentType || contentType.startsWith('text/') || contentType.includes('json') || contentType.includes('xml');
  if (text) {
    const detected = format === 'auto' ? (contentType.includes('json') ? 'json' : 'text') : format;
    return { ...metadata, format: detected, text: await blob.text() };
  }
  let binary = '';
  for (const byte of new Uint8Array(await blob.arrayBuffer())) binary += String.fromCharCode(byte);
  return { ...metadata, format: 'binary', data: btoa(binary) };
}

export function fetchedHtmlTokens({ id, base }) {
  const request = globalThis[Symbol.for('ainsep-page-requests')]?.get(id);
  if (!request?.html && request?.html !== '') return { error: 'The page response is no longer available.' };
  const parsed = new DOMParser().parseFromString(request.html, 'text/html');
  const root = parsed.querySelector('main, [role=main], article') ?? parsed.body;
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
  return { tokens };
}

export async function listDocumentTools({ id, offset, ids, group }) {
  const context = document.modelContext;
  const legacy = typeof context?.executeTool === 'function';
  const direct = typeof globalThis.Tool?.prototype?.execute === 'function';
  if (typeof context?.getTools !== 'function' || !(legacy || direct)) {
    return { available: false, reason: 'The browser does not expose WebMCP tool discovery on this page.' };
  }
  const pending = globalThis[Symbol.for('ainsep-page-requests')]?.get(id);
  if (!pending) return { error: 'The document operation ended before dispatch.' };
  const registered = await context.getTools();
  pending.controller.signal.throwIfAborted();
  const groups = (globalThis[Symbol.for('ainsep-webmcp-registrations')] ??= new Map());
  if (!groups.has(group)) groups.set(group, new Map());
  const stored = groups.get(group);
  const tools = registered.slice(offset, offset + ids.length).map((tool, index) => {
    const toolId = ids[index];
    stored.set(toolId, tool);
    return { toolId, name: tool.name, description: tool.description, inputSchema: tool.inputSchema ?? undefined };
  });
  const nextOffset = offset + tools.length;
  return { available: true, tools, ...(nextOffset < registered.length && { nextOffset }) };
}

export async function callDocumentTool({ id, group, toolId, args }) {
  const pending = globalThis[Symbol.for('ainsep-page-requests')]?.get(id);
  if (!pending) return { error: 'The document operation ended before dispatch.' };
  const context = document.modelContext;
  const tool = globalThis[Symbol.for('ainsep-webmcp-registrations')]?.get(group)?.get(toolId);
  if (!context || !tool) return { error: 'List the site’s WebMCP tools again before calling this registration.' };
  const { signal } = pending.controller;
  try {
    // Native Tool objects retain registration identity when a name is removed and registered again.
    if (typeof tool.execute === 'function') {
      const result = await tool.execute(args, { signal });
      return { name: tool.name, completed: true, resultJson: JSON.stringify(result) ?? 'null' };
    }
    const value = await context.executeTool(tool, args, { signal });
    const resultJson = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    return { name: tool.name, completed: true, resultJson };
  } catch (error) {
    return { name: tool.name, completed: false, error: String(error?.message ?? error) };
  }
}
