import { artifactBytes } from '../file-export.js';
import { textPage } from '../bounded-text.js';
import { renderMarkdown } from '../markdown.js';
import { parseRedactedJSON, redactField, redactFormFields } from '../network-details.js';
import { safeUrl, webUrl } from '../urls.js';
import { confirmAction } from './approvals.js';
import { presentGenerated, storeGenerated } from './generated-files.js';
import { documentLifetime } from './native-tools.js';
import { documentScope, frameScope } from './scopes.js';

const encoder = new TextEncoder();
const siteToolsFeature = 'site-tools';
// Limit the inline catalog page to a readable number of entries. nextOffset continues the full catalog.
const sitePageSize = 25;
// The companion sends both text and structured MCP copies under its shared message bound.
const replyBytes = 64 * 1024;
// Match the card-like groups and recognizable credential strings excluded by the DOM readers.
const privateText = /\b(?:\d[ -]?){13,19}\b|\b(?:sk-[a-z0-9_-]{12,}|Bearer\s+[a-z0-9_.-]{12,})\b/giu;

function maskText(value) {
  return String(value).replace(privateText, '[masked]');
}

function redactedJSON(text) {
  return JSON.stringify(parseRedactedJSON(text), (_key, value) =>
    typeof value === 'string' ? maskText(value) : value,
  );
}

function jsonOrText(text, contentType = null) {
  try {
    return { format: 'json', text: redactedJSON(text) };
  } catch {
    if (contentType === null) return { format: 'text', text: maskText(text) };
    const lines = text.split('\n');
    const delimited = contentType.includes('ndjson') || contentType.includes('jsonl');
    return { format: 'text', text: delimited ? lines.map(redactJSONLine).join('\n') : inferredJSONLines(lines, text) };
  }
}

function inferredJSONLines(lines, text) {
  try {
    return lines.map((line) => (line.trim() ? redactedJSON(line) : line)).join('\n');
  } catch {
    return maskMalformedJSON(text);
  }
}

function redactJSONLine(line) {
  if (!line.trim()) return line;
  try {
    return redactedJSON(line);
  } catch {
    return maskMalformedJSON(line);
  }
}

// A body which opens an object or array is read as JSON. Anything else is ordinary text.
const jsonStart = /^\s*[[{]/u;
// One JSON token per match: space, punctuation or a scalar. A cut-off string, escape, number or literal counts only
// at the end of the text. The last branch catches any other character. No repetition is ambiguous, so it stays linear.
const jsonToken =
  /([ \t\r\n]+)|[{}[\]:,]|"[^"\\\p{Cc}]*(?:\\(?:["/\\bfnrt]|u[\da-fA-F]{4})[^"\\\p{Cc}]*)*(?:"|(?:\\(?:u[\da-fA-F]{0,3})?)?$)|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?:(?:\.|[eE][+-]?)$)?|true|false|null|(?:-|tr?u?|fa?l?s?|nu?l?)$|([\s\S])/gu;
// An escaped private name must be recognized too.
const unicodeEscape = /\\u([\da-fA-F]{4})/gu;
// Quotes and punctuation around a name become spaces, so short names such as "pin" stand alone.
const nonNameRun = /[^\p{L}\p{N}_-]+/gu;
const jsonPunctuation = '{}[]:,';
const closers = { '{': '}', '[': ']' };
// The guard some servers put before JSON to stop it running as a script.
const scriptGuard = ")]}'";

// Plain data has no two adjacent values and no stray colon. A private value ends where its member does.
function fitsPlainShape({ previous, privacy }, token) {
  const punctuation = jsonPunctuation.includes(token);
  if (privacy === 'value') return !',:}]'.includes(token);
  if (privacy === 'end') return ',}]'.includes(token);
  if (token === ':') return previous.startsWith('"');
  return punctuation || jsonPunctuation.includes(previous);
}

// Follows the brackets of a private container so that all of it stays hidden.
function skipHidden(state, token) {
  if (closers[token]) state.hidden.push(closers[token]);
  else if (token === '}' || token === ']') {
    if (state.hidden.pop() !== token) return null;
    if (!state.hidden.length) state.privacy = 'end';
  }
  state.previous = token;
  return '';
}

// Returns what to show for one token, or null when the shape cannot be followed.
function readToken(state, token) {
  if (!fitsPlainShape(state, token)) return null;
  if (state.hidden.length) return skipHidden(state, token);
  const { previous, privacy } = state;
  state.previous = token;
  if (privacy === 'value') {
    if (closers[token]) state.hidden.push(closers[token]);
    state.privacy = closers[token] ? '' : 'end';
    return '"[redacted]"';
  }
  state.privacy = token === ':' && redactField(JSON.parse(previous), '') !== '' ? 'value' : '';
  return token;
}

function maskJSONTokens(body) {
  const state = { previous: '', privacy: '', hidden: [] };
  let output = '';
  for (const [token, space, other] of body.matchAll(jsonToken)) {
    if (space) {
      output += state.hidden.length ? '' : token;
      continue;
    }
    const shown = other ? null : readToken(state, token);
    if (shown === null) return null;
    output += shown;
  }
  return output;
}

function mayNamePrivate(text) {
  // A \u escape holds its character code in hexadecimal, base 16.
  const words = text
    .replace(unicodeEscape, (_escape, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(nonNameRun, ' ');
  return redactField(words, '') !== '';
}

// Show JSON, cut off or in several documents, with its private values masked. Hide a body which cannot be followed
// only when it names something private.
function maskMalformedJSON(text) {
  const guard = text.startsWith(scriptGuard) ? scriptGuard : '';
  const body = text.slice(guard.length);
  if (!jsonStart.test(body)) return maskText(text);
  const masked = maskJSONTokens(body);
  if (masked !== null) return maskText(guard + masked);
  return mayNamePrivate(text) ? '[redacted]' : maskText(text);
}

function plainTokens(tokens) {
  return (
    tokens
      .map((token) => (typeof token === 'string' ? token : 'end' in token || token.tag === 'br' ? '\n' : ''))
      // Formatting boundaries can touch. Keep a single line break between blocks.
      .join('')
      .replace(/\s*\n+\s*/gu, '\n')
      .trim()
  );
}

// Requests with these methods only read.
const readingMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
// Address words that name a payment. A request which can change something there, and any DELETE, waits for the
// person's approval.
const paymentAddress =
  /(?:^|[/?&=_.-])(?:pay|payments?|checkout|purchases?|charges?|payouts?|place[-_]?order)(?=$|[/?&=_.-])/i;

async function confirmRequest(context, owner, { tabId, method, destination, signal }) {
  const pays = !readingMethods.has(method) && paymentAddress.test(destination.pathname + destination.search);
  if (method !== 'DELETE' && !pays) return;
  const description = `${method} ${safeUrl(destination.href)}`;
  await confirmAction(context, {
    owner,
    tabId,
    origin: destination.origin,
    description,
    signal,
    clientMayApprove: !pays,
  });
}

export async function fetchPage(context, owner, { input, signal }) {
  const { tabId, url, format = 'auto', headers = [], body } = input;
  const method = (input.method ?? 'GET').toUpperCase();
  const main = await documentScope(context, owner, tabId);
  const destination = URL.canParse(url, main.href) && webUrl(new URL(url, main.href).href);
  if (!destination) throw new Error('Fetch requires a URL the browser allows.');
  const active = documentLifetime(main, signal);
  await confirmRequest(context, owner, { tabId, method, destination, signal: active });
  const result = await context.browser.pageOperation(
    { ...main, signal: active },
    {
      action: 'fetch',
      id: context.newId(),
      url: destination.href,
      format,
      method,
      headers,
      // Script arguments cannot hold an undefined value.
      ...(body !== undefined && { body }),
    },
  );
  return presentFetch(context, owner, { input, result, destination });
}

function presentFetch(context, owner, { input, result, destination }) {
  const { tabId, offset, maxChars = 20_000 } = input; // Match the default page-text window.
  const { status, ok, contentType, format } = result;
  const base = {
    tabId,
    status,
    ok,
    contentType,
    url: safeUrl(result.url || destination.href),
    untrustedPageContent: true,
  };
  const stem = `page-fetch-${context.now()}`;
  if (format === 'binary') {
    const file = storeGenerated(context, owner, {
      filename: stem + '.bin',
      mimeType: contentType || 'application/octet-stream',
      chunks: [artifactBytes({ data: result.data })],
      tabId,
    });
    return { ...base, format, file };
  }
  const body = fetchText(result);
  const page = textPage(body.text, { offset, maxChars });
  const truncated = page.nextOffset !== undefined;
  const file =
    truncated &&
    storeGenerated(context, owner, {
      filename: stem + (body.format === 'json' ? '.json' : '.txt'),
      tabId,
      mimeType: body.format === 'json' ? 'application/json' : 'text/plain',
      chunks: [encoder.encode(body.text)],
    });
  return { ...base, ...page, format: body.format, totalChars: body.text.length, truncated, ...(file && { file }) };
}

function fetchText({ tokens, format, text, contentType }) {
  if (contentType === 'application/x-www-form-urlencoded') return formText(text, format);
  if (!tokens && (format === 'json' || contentType.includes('json'))) {
    const scrubbed = jsonOrText(text, contentType);
    return format === 'json' ? scrubbed : { ...scrubbed, format };
  }
  const rendered = tokens ? (format === 'markdown' ? renderMarkdown(tokens) : plainTokens(tokens)) : text;
  return { format, text: maskText(rendered) };
}

function formText(text, format) {
  const entries = redactFormFields(text).map(([name, value]) => [name, maskText(value)]);
  return {
    format,
    text: format === 'json' ? JSON.stringify(entries) : new URLSearchParams(entries).toString(),
  };
}

async function siteSession(context, main, signal) {
  return main.features.start(siteToolsFeature, {
    signal,
    lifetime: main.pageSignal,
    async create() {
      const group = context.newId();
      const documents = new Map();
      const tools = new Map();
      const forget = (scope) => context.devtools.siteTools(scope, { phase: 'forget-tools', group });
      return {
        value: { group, documents, tools },
        dispose: () => Promise.allSettled([...documents.values()].map(forget)),
      };
    },
  });
}

async function checkedSiteScope(context, owner, { main, frameId }) {
  return frameId ? frameScope(context, owner, { tabId: main.tabId, target: { frameId }, preparedScope: main }) : main;
}

function toolMetadata(value) {
  try {
    const data = typeof value === 'string' ? JSON.parse(value) : value;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
    // JSON Schema property names are part of the callable contract. Mask recognizable secrets in its strings.
    return JSON.parse(JSON.stringify(data, (_key, field) => (typeof field === 'string' ? maskText(field) : field)));
  } catch {
    return undefined;
  }
}

function sanitizedTool({ toolId, name, description, title, inputSchema, annotations }, frameId) {
  const schema = toolMetadata(inputSchema);
  const hints = toolMetadata(annotations);
  return {
    toolId,
    frameId,
    name: maskText(name),
    description: maskText(description),
    ...(title && { title: maskText(title) }),
    ...(schema && { inputSchema: schema }),
    ...(hints && { annotations: hints }),
  };
}

async function listSiteTools(context, owner, { input, main, session, signal }) {
  const { frameId = 0, offset = 0, tabId } = input;
  const scope = await checkedSiteScope(context, owner, { main, frameId });
  const ids = Array.from({ length: sitePageSize }, () => context.newId());
  session.documents.set(scope.documentId, scope);
  const result = await context.devtools.siteTools(
    { ...scope, signal },
    {
      action: 'list',
      id: context.newId(),
      group: session.group,
      ids,
      offset,
    },
  );
  const tools = result.tools?.map((tool) => {
    session.tools.set(tool.toolId, { documentId: scope.documentId, frameId });
    return sanitizedTool(tool, frameId);
  });
  const reply = { tabId, ...result, ...(tools && { tools }), untrustedPageContent: true };
  return presentGenerated(context, owner, {
    result: reply,
    filename: 'webmcp-tools',
    maxBytes: replyBytes,
    summary: { tabId, available: result.available, nextOffset: result.nextOffset },
  });
}

async function invokeSiteTool(context, owner, { input, main, session, signal }) {
  const slot = session.tools.get(input.toolId);
  if (!slot) throw new Error('Use a toolId from WebMCP discovery in this shared document.');
  const scope = await checkedSiteScope(context, owner, { main, frameId: slot.frameId });
  if (scope.documentId !== slot.documentId) throw new Error('The document changed. List its site tools again.');
  const result = await context.devtools.siteTools(
    { ...scope, signal },
    {
      action: 'call',
      id: context.newId(),
      group: session.group,
      toolId: input.toolId,
      args: input.arguments ?? {},
    },
  );
  const { name, completed, resultJson, executionError } = result;
  const redacted = resultJson === undefined ? undefined : jsonOrText(resultJson);
  const value = redacted?.format === 'json' ? JSON.parse(redacted.text) : redacted?.text;
  const reply = {
    tabId: main.tabId,
    name: maskText(name),
    completed,
    result: value,
    ...(executionError && { error: maskText(executionError) }),
    untrustedPageContent: true,
  };
  return presentGenerated(context, owner, {
    result: reply,
    filename: 'webmcp-result',
    maxBytes: replyBytes,
    summary: {
      tabId: main.tabId,
      name: reply.name,
      completed,
    },
  });
}

export async function siteTools(context, owner, { input, signal }) {
  if (!context.devtools?.siteTools) throw new Error('WebMCP discovery is unavailable in this browser.');
  const main = await documentScope(context, owner, input.tabId);
  const active = documentLifetime(main, signal);
  const session = await siteSession(context, main, active);
  const run = input.action === 'list' ? listSiteTools : invokeSiteTool;
  return run(context, owner, { input, main, session, signal: active });
}
