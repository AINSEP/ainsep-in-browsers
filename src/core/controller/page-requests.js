import { artifactBytes, maxFileBytes } from '../file-export.js';
import { textPage } from '../bounded-text.js';
import { renderMarkdown } from '../markdown.js';
import { parseRedactedJSON, redactField, redactFormFields } from '../network-details.js';
import { safeUrl, webUrl } from '../urls.js';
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

// One JSON token per match: space, punctuation or a scalar. The last branch catches any other character. The string
// branch has no ambiguous repetition, and the first bad character ends the reading, so long input stays linear.
const jsonToken =
  /([ \t\r\n]+)|[{}[\]:,]|"[^"\\\p{Cc}]*(?:\\(?:["/\\bfnrt]|u[\da-fA-F]{4})[^"\\\p{Cc}]*)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|([\s\S])/gu;
const jsonPunctuation = '{}[]:,';
// The guard some servers put before JSON to stop it running as a script.
const scriptGuard = ")]}'";

// Plain data has no two adjacent values and no stray colon. A private name takes one scalar with a clear end.
function fitsPlainShape({ previous, privacy }, token) {
  const punctuation = jsonPunctuation.includes(token);
  if (privacy === 'value') return !punctuation;
  if (privacy === 'end') return ',}]'.includes(token);
  if (token === ':') return previous.startsWith('"');
  return punctuation || jsonPunctuation.includes(previous);
}

function nextPrivacy({ previous, privacy }, token) {
  if (privacy === 'value') return 'end';
  return token === ':' && redactField(JSON.parse(previous), '') !== '' ? 'value' : '';
}

// Show truncated or multi-document JSON with its private values masked. Hide anything else whole.
function maskMalformedJSON(text) {
  const guard = text.startsWith(scriptGuard) ? scriptGuard : '';
  const state = { previous: '', privacy: '' };
  let output = guard;
  for (const [token, space, other] of text.slice(guard.length).matchAll(jsonToken)) {
    if (space) {
      output += token;
      continue;
    }
    if (other || !fitsPlainShape(state, token)) return '[redacted]';
    output += state.privacy === 'value' ? '"[redacted]"' : token;
    state.privacy = nextPrivacy(state, token);
    state.previous = token;
  }
  return maskText(output);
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

export async function fetchPage(context, owner, { input, signal }) {
  const { tabId, url, format = 'auto' } = input;
  const main = await documentScope(context, owner, tabId);
  const destination = URL.canParse(url, main.href) && webUrl(new URL(url, main.href).href);
  if (!destination) throw new Error('Fetch requires an HTTP(S) URL.');
  const result = await context.browser.pageOperation(
    { ...main, signal: documentLifetime(main, signal) },
    {
      action: 'fetch',
      id: context.newId(),
      url: destination.href,
      format,
      byteLimit: maxFileBytes,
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
