const encoder = new TextEncoder();

// The UTF-8 size of a value once it is embedded in a JSON reply.
export function encodedSize(value) {
  return encoder.encode(JSON.stringify(value)).length;
}

export function clip(text, maxLength) {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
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
