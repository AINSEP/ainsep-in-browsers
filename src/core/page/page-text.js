// Chrome and Firefox execute this fixed reader in the isolated world of the verified shared document. It reads
// innerText, which follows rendering: hidden content is skipped, input values are not part of it, and editable
// regions contribute their visible text.
export function readPageText({ origin, offset = 0, maxChars = 20_000 }) {
  function visible(element) {
    return (
      !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
      getComputedStyle(element).visibility === 'visible' &&
      [...element.getClientRects()].some(({ width, height }) => width > 0 && height > 0) &&
      element.innerText?.trim()
    );
  }

  function readableRoot() {
    const main = [...document.querySelectorAll('main, [role="main"]')].find(visible);
    if (main) return { source: 'main', text: /** @type {HTMLElement} */ (main).innerText };
    let longest = '';
    for (const article of document.querySelectorAll('article')) {
      if (visible(article) && article.innerText.length > longest.length) longest = article.innerText;
    }
    if (longest) return { source: 'article', text: longest };
    const body = /** @type {Element & {innerText?: string}} */ (document.body ?? document.documentElement);
    return { source: 'body', text: body.innerText };
  }

  // Elements outside HTML, such as an SVG document root, have no innerText.
  function normalize(text = '') {
    return (
      text
        // A lone surrogate would grow to a long escape in each JSON hop and could push the reply over the message cap.
        .toWellFormed()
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
  if (document.contentType === 'application/pdf') return { pdf: true }; // The viewer keeps the text out of the page.
  const { source, text: raw } = readableRoot();
  const text = normalize(raw);
  const end = chunkEnd(text);
  const truncated = end < text.length;
  return {
    // Long titles are rare; 300 characters keep the receipt small.
    title: document.title.slice(0, 300).toWellFormed(),
    source,
    text: text.slice(offset, end).toWellFormed(),
    offset,
    totalChars: text.length,
    truncated,
    ...(truncated && { nextOffset: end }),
  };
}
