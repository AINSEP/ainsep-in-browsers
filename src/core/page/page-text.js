// Chrome and Firefox execute this fixed reader in the isolated world of the verified shared document. It reads
// innerText, which follows rendering: hidden content is skipped and form field values, including passwords, are
// never part of it.
export function readPageText({ origin, offset = 0, maxChars = 20_000 }) {
  function visible(element) {
    return element.getClientRects().length > 0;
  }

  function longestArticle() {
    let best;
    for (const article of document.querySelectorAll('article')) {
      if (!visible(article)) continue;
      const text = article.innerText;
      if (!best || text.length > best.text.length) best = { element: article, text };
    }
    return best;
  }

  function readableRoot() {
    const main = [...document.querySelectorAll('main, [role="main"]')].find(visible);
    if (main) return { source: 'main', text: main.innerText };
    const article = longestArticle();
    if (article) return { source: 'article', text: article.text };
    return { source: 'body', text: (document.body ?? document.documentElement).innerText };
  }

  // Elements outside HTML, such as an SVG document root, have no innerText.
  function normalize(text = '') {
    return (
      text
        // Drop control characters other than tab and newline. JSON would expand each one to a six-byte escape.
        .replace(/[^\P{Cc}\t\n]/gu, '')
        // Remove spaces that trail a line, then keep at most one blank line between paragraphs.
        .replace(/[ \t]+\n/gu, '\n')
        .replace(/\n{3,}/gu, '\n\n')
        .trim()
    );
  }

  function chunkEnd(text) {
    const end = Math.min(text.length, offset + maxChars);
    // A chunk never ends between the two halves of a surrogate pair, so emoji survive pagination.
    return end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]) ? end - 1 : end;
  }

  if (location.origin !== origin) return { error: 'The page changed to a different site.' };
  const { source, text: raw } = readableRoot();
  const text = normalize(raw);
  const end = chunkEnd(text);
  const truncated = end < text.length;
  return {
    // Long titles are rare; 300 characters keep the receipt small.
    title: document.title.slice(0, 300),
    source,
    text: text.slice(offset, end),
    offset,
    totalChars: text.length,
    truncated,
    ...(truncated && { nextOffset: end }),
  };
}
