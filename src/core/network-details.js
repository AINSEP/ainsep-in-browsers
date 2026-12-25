import { maxLogReplyBytes } from './activity-log.js';
import { encodedSize } from './bounded-text.js';

// Match credential headers and common sensitive form names, regardless of case, spaces or separators.
const privateName =
  /authorization|cookie|password|passwd|passcode|secret|token|api.?key|private.?key|seed.?phrase|routing.?number|credit.?card|card.?number|cc[-_]\w|cvv|cvc|one.?time|security.?code|verification.?code|(?:^|[\s_-])(?:pin|otp|ssn)(?:$|[\s_-])/i;
const masked = '[redacted]';

export function redactHeaders(headers) {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, privateName.test(name) ? masked : value]),
  );
}

export function headerValue(headers, name) {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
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

export function redactBody(body, contentType) {
  if (body === undefined) return unavailableBody('not captured');
  if (encodedSize(body) > maxLogReplyBytes) return unavailableBody('exceeds diagnostic reply size');
  const mime = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (mime === 'application/json' || mime.endsWith('+json')) return redactJSON(body);
  if (mime === 'application/x-www-form-urlencoded') {
    return { format: 'form', body: redactFormFields(body) };
  }
  return unavailableBody('content type cannot be redacted');
}
