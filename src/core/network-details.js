// Match credential headers and common sensitive form names, regardless of case, spaces or separators.
const privateName =
  /authorization|cookie|password|passwd|passcode|secret|token|api.?key|private.?key|seed.?phrase|routing.?number|credit.?card|card.?number|cc[-_](?:num|exp|csc|cvv|cvc|type|name|given|additional|family)|cvv|cvc|one.?time|security.?code|verification.?code|(?:^|[\s_-])(?:pin|otp|ssn)(?:$|[\s_-])/i;
const masked = '[redacted]';

export function redactHeaders(headers, base = '') {
  const entries = Object.entries(headers).map(([name, value]) => ({ name, value }));
  return Object.fromEntries(redactHeaderEntries(entries, base).map(({ name, value }) => [name, value]));
}

export function headerValue(headers, name) {
  if (Array.isArray(headers)) return headers.find((header) => header.name.toLowerCase() === name)?.value;
  return Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
}

export function redactField(name, value) {
  return privateName.test(name) ? masked : value;
}

export function parseRedactedJSON(body) {
  return JSON.parse(body, redactField);
}

export function redactFormFields(body) {
  return [...new URLSearchParams(body)].map(([name, value]) => [name, String(redactField(name, value))]);
}

function redactJSON(body) {
  try {
    const parsed = parseRedactedJSON(body);
    return parsed && typeof parsed === 'object' ? { format: 'json', body: parsed } : unavailableBody('unstructured');
  } catch {
    return unavailableBody('invalid JSON');
  }
}

export function unavailableBody(reason) {
  return { unavailable: reason };
}

// The largest single body kept for a request. A longer reply is stored whole as a session artifact.
export const maxBodyBytes = 16 * 1024 * 1024;
// All the captured bodies of one tab share this much memory. The oldest are released first.
const maxRetainedBodyChars = 256 * 1024 * 1024;

export function createBodyStore(limit = maxRetainedBodyChars) {
  const held = [];
  let total = 0;
  return (details, side, size) => {
    held.push({ details, side, size });
    total += size;
    while (total > limit && held.length > 1) {
      const oldest = held.shift();
      total -= oldest.size;
      oldest.details[oldest.side] = unavailableBody('released to make room for newer bodies');
    }
  };
}

// Markup, scripts and prose. Their secrets can be found as text, unlike those of binary and tabular formats.
const textTypes =
  /^(?:text\/(?:html|plain|xml|css|markdown|javascript|ecmascript|event-stream)|application\/(?:xml|javascript|x-javascript|ecmascript|graphql|x-ndjson|jsonl)|.+\+xml)$/;
// A body that is one long unbroken run of letters and digits is a bare token, as token endpoints return.
const bareToken = /^\s*(?=[^\s\d]*\d)(?=[^\sa-z]*[a-z])[\w+/=.~-]{16,}\s*$/i;
// Three base64url parts beginning with an encoded JSON object form a signed session token.
const webToken = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;
// One start tag with its attributes, then its text and CDATA up to the next tag. Quoted values may hold ">".
const markupTag =
  /<([\w.:-]+)((?:\s+[^\s<>"'=/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s<>"']+))?)*)(\s*\/?>)((?:[^<]|<!\[CDATA\[[\s\S]*?\]\]>)*)/g;
// The attributes that say what a tag holds, and the attributes that hold it.
const namingAttribute = /(?:^|\s)(?:name|id|type|autocomplete|property|itemprop)\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/gi;
const holdingAttribute = /(\s(?:value|content)\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/gi;

// Mask what a password field, a token meta tag or a private XML element holds. Text redaction cannot tell.
// A replace callback: the match, then its name, attributes, closing bracket and text.
function redactTag(match, ...[name, attributes, close, text]) {
  const names = [name, ...[...attributes.matchAll(namingAttribute)].map((found) => found[1])];
  if (!names.some((value) => privateName.test(value.replace(/^["']|["']$/g, '')))) return match;
  const safe = attributes.replace(holdingAttribute, `$1"${masked}"`);
  return `<${name}${safe}${close}${text.trim() ? masked : text}`;
}

// A start tag that opens content, so not one that closes itself.
const openingTag = /<([\w.:-]+)(?:\s[^<>]*)?(?<!\/)>/g;

// A private element hides everything inside it. Without this, a secret held by its child elements would be shown.
function redactNested(body) {
  let shown = '';
  let cursor = 0;
  for (const { 0: tag, 1: name, index } of body.matchAll(openingTag)) {
    const start = index + tag.length;
    if (index < cursor || !privateName.test(name)) continue;
    const end = body.indexOf(`</${name}`, start);
    if (end < 0 || !body.slice(start, end).includes('<')) continue;
    shown += body.slice(cursor, start) + masked;
    cursor = end;
  }
  return shown + body.slice(cursor);
}

function redactTextBody(body) {
  if (bareToken.test(body)) return { format: 'text', body: masked };
  const markup = redactNested(body).replace(markupTag, redactTag);
  return { format: 'text', body: redactText(markup).replace(webToken, masked) };
}

export function redactBody(body, contentType) {
  if (body === undefined) return unavailableBody('not captured');
  if (body.length > maxBodyBytes) return unavailableBody('exceeds the largest retained body');
  const mime = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (mime === 'application/json' || mime.endsWith('+json')) return redactJSON(body);
  if (mime === 'application/x-www-form-urlencoded') {
    return { format: 'form', body: redactFormFields(body) };
  }
  if (textTypes.test(mime)) return redactTextBody(body);
  return unavailableBody('content type cannot be redacted');
}

export function redactUrl(value, base) {
  let url;
  try {
    url = new URL(value, base || undefined);
  } catch {
    return '';
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return url.protocol;
  url.username = '';
  url.password = '';
  url.hash = '';
  // Re-encode only after a redaction so ordinary displayed URLs preserve their original escaping.
  const pairs = [...url.searchParams];
  if (pairs.some(([name]) => privateName.test(name))) {
    url.search = new URLSearchParams(pairs.map(([name, entry]) => [name, redactField(name, entry)])).toString();
  }
  return url.href;
}

export function redactHeaderEntries(headers, base = undefined) {
  return headers.map(({ name, value }) => {
    const key = name.toLowerCase();
    if (typeof value !== 'string') return { name, value: '' };
    if (key === ':path') return { name, value: value === '*' ? value : safeRelativeLocation(value) };
    if (['location', 'referer', 'content-location'].includes(key)) {
      // Extra header events can arrive before the browser identifies the base URL.
      if (!base && !URL.canParse(value)) return { name, value: safeRelativeLocation(value) };
      return { name, value: redactUrl(value, base) };
    }
    return { name, value: redactField(name, value) };
  });
}

function safeRelativeLocation(value) {
  const placeholder = 'https://relative.invalid';
  const safe = redactUrl(value, placeholder);
  if (!safe.startsWith(placeholder + '/')) return safe;
  const path = safe.slice(placeholder.length);
  return value.startsWith('/') ? path : path.slice(1);
}

// Use the page reader’s token and payment-number patterns for plain diagnostic text.
const privateText = /\b(?:\d[ -]?){13,19}\b|\b(?:sk-[a-z0-9_-]{12,}|Bearer\s+[a-z0-9_.-]{12,})\b/gi;
// Match quoted or unquoted field names and nested values. Start at a token boundary so long words are scanned once.
const namedText = /(?<![\w-])(["']?[\w-]+["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[[{]|[^\s,;}{\]]+)/gu;
// Authorization credentials contain spaces, and cookies can contain multiple values on one header line.
const credentialLine = /(?<![\w-])(["']?(?:(?:proxy-)?authorization|(?:set-)?cookie)["']?[ \t]*[:=][ \t]*)[^\r\n]+/gi;
// Accept URL path parentheses and IPv6 hosts, stopping between a Markdown label and its destination.
const textUrl = /(?:https?|wss?):\/\/(?:(?!\]\()[^\s<>"'`])+/gi;
const wrapperEnds = { '(': ')', '[': ']', '{': '}' };

function containerEnd(text, start) {
  let depth = 0;
  let quote;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = undefined;
    } else if (`"'`.includes(char)) quote = char;
    else if ('{['.includes(char)) depth++;
    else if ('}]'.includes(char) && --depth === 0) return index + 1;
  }
  return text.length;
}

function redactTextUrl(candidate, index, text) {
  const end = wrapperEnds[text[index - 1]];
  const suffix = end && candidate.endsWith(end) ? end : '';
  const url = suffix ? candidate.slice(0, -1) : candidate;
  return (redactUrl(url) || url) + suffix;
}

function namedMasks(text) {
  const edits = [];
  for (const { 0: match, 1: label, 2: value, index } of text.matchAll(namedText)) {
    if (!privateName.test(label.trim().slice(0, -1).trim())) continue;
    const end = value === '{' || value === '[' ? containerEnd(text, index + label.length) : index + match.length;
    edits.push({ start: index, end, value: label + JSON.stringify(masked) });
  }
  return edits;
}

function redactUnstructured(text) {
  const cleaned = text.replace(credentialLine, `$1${masked}`);
  const urls = [...cleaned.matchAll(textUrl)].map(({ 0: url, index }) => ({
    start: index,
    end: index + url.length,
    value: redactTextUrl(url, index, cleaned),
  }));
  let cursor = 0;
  let output = '';
  for (const { start, end, value } of [...urls, ...namedMasks(cleaned)].sort((a, b) => a.start - b.start)) {
    if (start >= cursor) output += cleaned.slice(cursor, start) + value;
    cursor = Math.max(cursor, end);
  }
  return (output + cleaned.slice(cursor)).replace(privateText, masked);
}

export function redactText(text) {
  const value = String(text);
  const initial = value.trimStart()[0];
  if (initial === '{' || initial === '[') {
    try {
      const parsed = JSON.parse(value);
      const projected = JSON.stringify(redactProjection(parsed));
      return projected === JSON.stringify(parsed) ? value : projected;
    } catch {
      // A logged JSON object can be followed by another argument or an unstructured message.
    }
  }
  return redactUnstructured(value);
}

export function redactProjection(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactProjection);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, redactProjection(redactField(name, item))]),
  );
}
