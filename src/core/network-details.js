import { maxLogReplyBytes } from './activity-log.js';
import { encodedSize } from './bounded-text.js';

// Match credential headers and common sensitive form names, regardless of case, spaces or separators.
const privateName =
  /authorization|cookie|password|passwd|passcode|secret|token|api.?key|private.?key|seed.?phrase|routing.?number|credit.?card|card.?number|cc[-_]\w|cvv|cvc|one.?time|security.?code|verification.?code|(?:^|[\s_-])(?:pin|otp|ssn)(?:$|[\s_-])/i;
const masked = '[redacted]';

export function redactHeaders(headers, base = '') {
  const entries = Object.entries(headers).map(([name, value]) => ({ name, value }));
  return Object.fromEntries(redactHeaderEntries(entries, base).map(({ name, value }) => [name, value]));
}

export function headerValue(headers, name) {
  if (Array.isArray(headers)) return headers.find((header) => header.name.toLowerCase() === name)?.value;
  return Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
}

function redactJSON(body) {
  try {
    const parsed = JSON.parse(body, redactValue);
    return parsed && typeof parsed === 'object' ? { format: 'json', body: parsed } : unavailableBody('unstructured');
  } catch {
    return unavailableBody('invalid JSON');
  }
}

export function unavailableBody(reason) {
  return { unavailable: reason };
}

export function redactBody(body, contentType) {
  if (body === undefined) return unavailableBody('not captured');
  if (encodedSize(body) > maxLogReplyBytes) return unavailableBody('exceeds diagnostic reply size');
  const mime = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (mime === 'application/json' || mime.endsWith('+json')) return redactJSON(body);
  if (mime === 'application/x-www-form-urlencoded') {
    const entries = [...new URLSearchParams(body)].map(([name, value]) => [
      name,
      privateName.test(name) ? masked : value,
    ]);
    return { format: 'form', body: entries };
  }
  return unavailableBody('content type cannot be redacted');
}

export function redactValue(name, value) {
  return privateName.test(name) ? masked : value;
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
    url.search = new URLSearchParams(pairs.map(([name, entry]) => [name, redactValue(name, entry)])).toString();
  }
  return url.href;
}

export function redactHeaderEntries(headers, base = undefined) {
  return headers.map(({ name, value }) => {
    const key = name.toLowerCase();
    if (typeof value !== 'string') return { name, value: '' };
    if (['location', 'referer', 'content-location'].includes(key)) {
      // Extra header events can arrive before the browser identifies the base URL.
      if (!base && !URL.canParse(value)) return { name, value: safeRelativeLocation(value) };
      return { name, value: redactUrl(value, base) };
    }
    return { name, value: redactValue(name, value) };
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
// Console objects and error messages often contain key-value pairs in JSON or compact text form.
const namedText = /(["']?[\w-]+["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}{\]]+)/gu;

export function redactText(text) {
  return String(text)
    .replace(privateText, masked)
    .replace(namedText, (match, label) => {
      const key = label.trim().slice(0, -1).trim();
      if (!privateName.test(key)) return match;
      return label + JSON.stringify(masked);
    });
}

export function redactProjection(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactProjection);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, redactProjection(redactValue(name, item))]),
  );
}
