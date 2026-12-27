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

export async function fetchDocumentRequest({ id, url, format }) {
  const request = globalThis[Symbol.for('ainsep-page-requests')]?.get(id);
  if (!request) return { error: 'The document operation ended before dispatch.' };
  const { signal } = request.controller;
  async function readBody(reader) {
    const chunks = [];
    try {
      for (;;) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    return chunks;
  }
  function bodyKind(contentType) {
    if (contentType === 'text/html' || contentType === 'application/xhtml+xml') return 'html';
    // Structured and textual media types can be decoded as content. Other media types use the binary file path.
    const form = contentType === 'application/x-www-form-urlencoded';
    const text = /^(?:text\/|.*(?:json|xml))/u.test(contentType);
    return !contentType || form || text ? 'text' : 'binary';
  }
  function textFormat(contentType) {
    if (format !== 'auto') return format;
    return contentType.includes('json') ? 'json' : 'text';
  }
  async function base64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    // Encode in blocks so a large body does not overflow the argument limit.
    for (let index = 0; index < bytes.length; index += 8192)
      binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
    return btoa(binary);
  }
  // One script result holds at most 64 MiB, so a larger body waits here and returns in pieces.
  function hold(result, key, value) {
    if (value.length <= 16 * 1024 * 1024) return { ...result, [key]: value };
    request.body = value;
    return { ...result, held: key, heldLength: value.length };
  }
  const response = await fetch(url, { method: 'GET', credentials: 'include', signal });
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const metadata = { url: response.url, status: response.status, ok: response.ok, contentType };
  const blob = new Blob(response.body ? await readBody(response.body.getReader()) : []);
  const kind = bodyKind(contentType);
  if (kind === 'binary') return hold({ ...metadata, format: 'binary' }, 'data', await base64(blob));
  if (kind === 'text') return hold({ ...metadata, format: textFormat(contentType) }, 'text', await blob.text());
  return hold({ ...metadata, format: format === 'markdown' ? 'markdown' : 'text' }, 'markup', await blob.text());
}

export function readDocumentBody({ id, offset }) {
  const body = globalThis[Symbol.for('ainsep-page-requests')]?.get(id)?.body;
  if (body === undefined) return { error: 'The document operation ended before its body was read.' };
  // A body is returned in 16 MiB pieces so that one transfer between the page and the extension stays small.
  let end = offset + 16 * 1024 * 1024;
  // A split surrogate pair would not survive the transfer, so keep both halves in one piece.
  const last = body.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end++;
  return { piece: body.slice(offset, end) };
}

export async function listDocumentTools({ id, offset, ids, group }) {
  const context = /** @type {Document & {modelContext?: { getTools: Function, executeTool?: Function }}} */ (document)
    .modelContext;
  function hasConsumer() {
    const legacy = typeof context?.executeTool === 'function';
    const direct = typeof globalThis.Tool?.prototype?.execute === 'function';
    return typeof context?.getTools === 'function' && (legacy || direct);
  }
  if (!hasConsumer()) {
    return { available: false, reason: 'The browser does not expose WebMCP tool discovery on this page.' };
  }
  const pending = globalThis[Symbol.for('ainsep-page-requests')]?.get(id);
  if (!pending) return { error: 'The document operation ended before dispatch.' };
  // Chrome exposes other same-origin registrations. Stable builds call the owning window `window`; newer builds use `source`.
  const visible = await context.getTools();
  const registered = visible.filter((tool) => {
    const owner = 'source' in tool ? tool.source : tool.window;
    return Boolean(owner && owner === globalThis.window);
  });
  pending.controller.signal.throwIfAborted();
  const groups = (globalThis[Symbol.for('ainsep-webmcp-registrations')] ??= new Map());
  if (!groups.has(group)) groups.set(group, new Map());
  const stored = groups.get(group);
  const tools = registered.slice(offset, offset + ids.length).map((tool, index) => {
    const toolId = ids[index];
    stored.set(toolId, tool);
    const { name, description, title, inputSchema, annotations } = tool;
    return { toolId, name, description, title, inputSchema: inputSchema ?? undefined, annotations };
  });
  const nextOffset = offset + tools.length;
  return { available: true, tools, ...(nextOffset < registered.length && { nextOffset }) };
}

export async function callDocumentTool({ id, group, toolId, args }) {
  const pending = globalThis[Symbol.for('ainsep-page-requests')]?.get(id);
  if (!pending) return { error: 'The document operation ended before dispatch.' };
  const context = /** @type {Document & {modelContext?: { executeTool?: Function }}} */ (document).modelContext;
  const tool = globalThis[Symbol.for('ainsep-webmcp-registrations')]?.get(group)?.get(toolId);
  if (!context || !tool) return { error: 'List the site’s WebMCP tools again before calling this registration.' };
  const { signal } = pending.controller;
  async function execute(consumer, registration) {
    if (typeof registration.execute === 'function') {
      const result = await registration.execute(args, { signal });
      return JSON.stringify(result) ?? 'null';
    }
    const value = await consumer.executeTool(registration, args, { signal });
    return typeof value === 'string' ? value : JSON.stringify(value ?? null);
  }
  try {
    // Native Tool objects retain registration identity when a name is removed and registered again.
    const resultJson = await execute(context, tool);

    return { name: tool.name, completed: true, resultJson };
  } catch (error) {
    return { name: tool.name, completed: false, executionError: String(error?.message ?? error) };
  }
}
