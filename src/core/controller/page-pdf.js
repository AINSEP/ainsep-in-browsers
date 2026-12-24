import { textPage } from '../bounded-text.js';
import { byteString } from '../pdf/streams.js';
import { readPdfText } from '../pdf/text.js';

// The same page size as the plain text reader.
const defaultChars = 20_000;
// A long PDF takes several calls. Keep the last one, so that each call does not fetch and read the file again.
const lastRead = new WeakMap();

/**
 * Reads the text of a PDF that the browser shows in its viewer. The viewer has no page to read, so this fetches the file.
 * Returns undefined if the address does not return a PDF.
 */
export async function pdfPage({ browser }, scope, { offset, maxChars = defaultChars, signal }) {
  let read = lastRead.get(browser);
  if (read?.documentId !== scope.documentId) {
    const source = await fetchPdf(browser, scope.href, signal);
    if (!source) return undefined;
    read = { documentId: scope.documentId, ...(await pdfContent(source, scope.href)) };
    lastRead.set(browser, read);
  }
  const { title, text, pages } = read;
  const page = textPage(text, { offset, maxChars });
  const truncated = page.nextOffset !== undefined;
  return { title, source: 'pdf', pages, ...page, totalChars: text.length, truncated };
}

async function fetchPdf(browser, href, signal) {
  try {
    const source = byteString(await browser.readFile(href, signal));
    return source.slice(0, 1024).includes('%PDF-') ? source : undefined; // Viewers accept other bytes before this mark.
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

async function pdfContent(source, href) {
  const { title, pages } = await readPdfText(source);
  if (!pages.some(Boolean)) throw new Error('This PDF has no readable text. Its pages may be scanned images.');
  return {
    // Long titles are rare; 300 characters keep the receipt small.
    title: (title || new URL(href).pathname.split('/').at(-1)).slice(0, 300).toWellFormed(),
    text: pages.map((text, index) => `[Page ${index + 1}]\n${text}`).join('\n\n'),
    pages: pages.length,
  };
}
