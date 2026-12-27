const encoder = new TextEncoder();

// The UTF-8 size of a value once it is embedded in a JSON reply.
export function encodedSize(value) {
  return encoder.encode(JSON.stringify(value)).length;
}

export function clip(text, maxLength) {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

// The most inline data one reply carries. The companion repeats a result as structured content and as a JSON
// string in one 1 MiB message. Escaping can double that string, so three copies of this still fit.
export const maxInlineBytes = 256 * 1024;
// Long enough for most documents in one reply, and short enough to leave an agent room to work.
const defaultPageChars = 64_000;

// One page of a long text, with the offset that continues it.
export function textPage(text, { offset = 0, maxChars = defaultPageChars }) {
  // A code unit is at least one encoded byte, so a longer slice could never fit the reply bound.
  const slice = text.slice(offset, offset + Math.min(maxChars, maxInlineBytes));
  // JSON escaping can expand control characters and quotes, so bound the encoded slice, not its length.
  const fitted = fitEncoded(slice, maxInlineBytes);
  const end = offset + fitted.text.length;
  return { offset, text: fitted.text, ...(end < text.length && { nextOffset: end }) };
}

// Shorten text until its JSON encoding fits, so escapes and multibyte characters cannot exceed the bound.
export function fitEncoded(text, maxBytes) {
  // JSON needs two quote bytes even when there is no text to retain.
  if (maxBytes < encodedSize('')) return { text: '', truncated: true };
  let size = encodedSize(text);
  if (size <= maxBytes) return { text, truncated: false };
  let end = text.length;
  while (size > maxBytes) {
    end = Math.min(end - 1, Math.floor((end * maxBytes) / size));
    // A code point above the BMP uses two UTF-16 units. Cut before the pair if the endpoint falls inside it.
    if (text.codePointAt(end - 1) > 0xffff) end--;
    size = encodedSize(text.slice(0, end));
  }
  return { text: text.slice(0, end), truncated: true };
}
