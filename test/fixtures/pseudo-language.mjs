// Preserve variables and expand every literal run to about 135% of the source length.
function expand(text) {
  return text.replace(/\{[A-Za-z][A-Za-z0-9]*\}|[^{}]+/g, (part) => {
    if (part.startsWith('{')) return part;
    const padding = Math.round(part.length * 0.35);
    return (
      part.replace(/[aeiou]/gi, (letter) => ({ a: 'á', e: 'ë', i: 'ï', o: 'ô', u: 'ü' })[letter.toLowerCase()]) +
      'à'.repeat(padding)
    );
  });
}

export function pseudoCatalogue(english) {
  return Object.fromEntries(
    Object.entries(english).map(([key, entry]) => [
      key,
      typeof entry === 'string'
        ? expand(entry)
        : Object.fromEntries(Object.entries(entry).map(([form, text]) => [form, expand(text)])),
    ]),
  );
}
