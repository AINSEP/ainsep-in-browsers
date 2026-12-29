import { textPage } from '../bounded-text.js';
import { withBrowserDeadline } from '../browser-deadline.js';
import { unknownMark } from '../pdf/content.js';
import { byteString } from '../pdf/streams.js';
import { readPdfText } from '../pdf/text.js';
import { pdfLimits } from '../pdf/work.js';
import { pdfFetchMs } from '../../protocol/limits.js';

// The same page size as the plain text reader.
const defaultChars = 20_000;
// A long PDF takes several calls. Keep the last one, so that each call does not fetch and read the file again.
// The tab map keys it, because each call gets its own browser port for approvals.
const lastRead = new WeakMap();
// Viewers accept other bytes before the mark of a PDF, but only this many.
const startBytes = 1024;
const hasPdfMark = (bytes) => byteString(bytes.subarray(0, startBytes)).includes('%PDF-');
// No browser opens its PDF viewer for these types. Other types, such as application/octet-stream, can hold a PDF.
const otherTypes = /^(?:text|image|audio|video)\//i;
const problemTexts = {
  characters: `the file does not say which characters ${unknownMark} stands for`,
  format: 'a part uses a compression that is not supported',
  damaged: 'a part is damaged',
  images: 'contains images and no text',
};

/**
 * Reads the text of a PDF that the browser shows in its viewer. The viewer has no page to read, so this fetches the file.
 * Returns undefined if the address does not return a PDF.
 */
export async function pdfPage(context, scope, { offset, maxChars = defaultChars, signal }) {
  let read = lastRead.get(context.tabs);
  if (read?.documentId !== scope.documentId) {
    const source = await fetchPdf(context, scope, signal);
    if (!source) return undefined;
    read = { documentId: scope.documentId, ...(await pdfContent(context, source, { href: scope.href, signal })) };
    signal?.throwIfAborted();
    lastRead.set(context.tabs, read);
  }
  const { title, text, pages, incomplete } = read;
  const page = textPage(text, { offset, maxChars });
  const truncated = page.nextOffset !== undefined;
  return { title, source: 'pdf', pages, incomplete, ...page, totalChars: text.length, truncated };
}

async function fetchPdf({ browser, setTimer, clearTimer }, { href, tabId }, signal) {
  let bytes;
  try {
    const accepts = { otherTypes, startBytes, start: hasPdfMark };
    const file = browser.readFile(href, { maxBytes: pdfLimits.fileBytes, accepts, signal, tabId });
    const timing = { milliseconds: pdfFetchMs, setTimeout: setTimer, clearTimeout: clearTimer };
    bytes = await withBrowserDeadline(file, 'The file did not arrive.', timing);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
  if (!hasPdfMark(bytes)) return undefined;
  if (bytes.length > pdfLimits.fileBytes)
    throw new Error(`This PDF is larger than ${pdfLimits.fileBytes / 1e6} MB, so it was not read.`); // 1e6 bytes make a megabyte.
  return byteString(bytes);
}

async function pdfContent({ browser, now }, source, { href, signal }) {
  const { title, total, pages, problems, limit } = await readPdfText(source, {
    inflate: browser.inflate,
    subtle: browser.pdfCrypto,
    now,
    signal,
  });
  const issues = [...new Set([...problems, ...pages.flatMap((page) => page.problems)])];
  if (!pages.some(hasText)) throw noTextError(issues, limit);
  const parts = pages.map(pageSection);
  // Pages of their own can be among the lost objects, so this note comes first.
  if (problems.length) parts.unshift(`[Some objects of the file could not be read: ${describe(problems)}]`);
  if (limit) parts.push(`[Stopped after page ${pages.length} of ${total}: ${limit}]`);
  return {
    // Long titles are rare; 300 characters keep the receipt small.
    title: (title || new URL(href).pathname.split('/').at(-1)).slice(0, 300).toWellFormed(),
    text: parts.join('\n\n'),
    pages: total,
    incomplete: Boolean(limit) || issues.length > 0,
  };
}

function noTextError(issues, limit) {
  if (issues.length === 1 && issues[0] === 'images' && !limit) {
    return new Error('This PDF contains images and no text.');
  }
  const reasons = issues.map((name) =>
    name === 'images' ? 'some pages contain images and no text' : problemTexts[name],
  );
  if (limit) reasons.push(limit);
  const detail = reasons.length ? `: ${reasons.join('; ')}` : '';
  return new Error(`No text could be read from this PDF${detail}.`);
}

const describe = (problems) => problems.map((name) => problemTexts[name]).join('; ');

const hasText = ({ text }) => text.replaceAll(unknownMark, '').trim() !== '';

function pageSection({ text, problems }, index) {
  const note = describe(problems) || (text ? '' : 'no text');
  return `[Page ${index + 1}${note && `: ${note}`}]\n${text}`.trimEnd();
}
