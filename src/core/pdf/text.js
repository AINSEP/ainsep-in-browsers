import { readPieces, unknownMark } from './content.js';
import { openPdf } from './file.js';
import { createWork, PdfLimitError, pdfLimits } from './work.js';

/**
 * Reads the text of a PDF file. The source holds one character per byte. A file that goes over a limit gives the pages
 * before that. Each page names the problems that hide a part of its text.
 * @param {string} source
 * @param {Parameters<typeof createWork>[0] & { subtle?: SubtleCrypto }} tools
 */
export async function readPdfText(source, { subtle, ...tools }, limits = pdfLimits) {
  const work = createWork(tools, limits);
  const result = { title: '', total: 0, pages: [], problems: [], limit: undefined };
  try {
    const file = await openPdf(source, work, subtle);
    result.title = documentText(file.title ?? '');
    const found = findPages(file);
    result.total = found.length;
    result.problems = takeProblems(work);
    for (const page of found) {
      if (result.pages.length === limits.pages) throw new PdfLimitError(`only ${limits.pages} pages are read`);
      result.pages.push(await readPage(file, page));
    }
  } catch (error) {
    if (!(error instanceof PdfLimitError)) throw error;
    result.limit = error.message;
  }
  return result;
}

function takeProblems({ problems }) {
  const taken = [...problems];
  problems.clear();
  return taken;
}

async function readPage(file, { page, resources }) {
  const { work } = file;
  let text = '';
  try {
    const { pieces, images } = await readPieces(file, await pageContent(file, page), resources);
    text = joinPieces(pieces);
    if (images && !text && !work.problems.size) work.problems.add('images');
  } catch (error) {
    if (error instanceof PdfLimitError) throw error;
    work.check();
    // A value of the wrong type can stop a page of a damaged file. The other pages can still be fine.
    work.problems.add('damaged');
  }
  return { text, problems: takeProblems(work) };
}

function findPages(file) {
  const pages = pagesBelow(file, file.get(file.root, '/Pages'));
  if (pages.length) return pages;
  // A damaged file can lack the tree. Its pages are then in the order of the file.
  return file
    .all()
    .filter((value) => file.get(value, '/Type') === '/Page')
    .map((page) => ({ page, resources: file.get(page, '/Resources') }));
}

// Pages hang in a tree, and a branch can hold the resources for all pages below it.
function pagesBelow(file, root) {
  const pages = [];
  const seen = new Set();
  const waiting = [{ node: root, inherited: undefined }];
  while (waiting.length) {
    file.work.check();
    const { node, inherited } = waiting.pop();
    if (!(node instanceof Map) || seen.has(node)) continue;
    seen.add(node);
    const resources = file.get(node, '/Resources') ?? inherited;
    // The last one added is the next one read, so add the children from the end.
    if (node.has('/Kids'))
      for (const child of file.list(node.get('/Kids')).reverse()) waiting.push({ node: child, inherited: resources });
    else pages.push({ page: node, resources });
  }
  return pages;
}

async function pageContent(file, page) {
  const parts = [];
  for (const stream of file.list(page.get('/Contents'))) parts.push(await file.content(stream));
  return parts.join('\n'); // A part ends between two words of the content.
}

// Text outside the page content is UTF-16 or UTF-8 if it starts with a byte order mark.
function documentText(bytes) {
  let encoding = 'windows-1252';
  if (bytes.startsWith('\xfe\xff')) encoding = 'utf-16be';
  if (bytes.startsWith('\xef\xbb\xbf')) encoding = 'utf-8';
  return new TextDecoder(encoding).decode(Uint8Array.from(bytes, (character) => character.charCodeAt(0))).trim();
}

const marks = new RegExp(`${unknownMark}(?:\\s*${unknownMark})+`, 'g'); // Marks with only white space between them.

function joinPieces(pieces) {
  const text = pieces.map((piece, index) => (index ? separator(pieces[index - 1], piece) : '') + piece.text).join('');
  return (
    text
      // Some fonts draw letters such as f and i as one character. This is the range of those.
      .replace(/[\ufb00-\ufb06]/g, (joined) => joined.normalize('NFKC'))
      // One space is enough between words, and none around line breaks. Keep at most one empty line.
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      // One mark is enough for characters that follow each other.
      .replace(marks, unknownMark)
      .trim()
  );
}

// The file places each piece without saying what lies between them, so the distances tell.
function separator(last, piece) {
  const { direction } = last;
  const [x, y] = [piece.start.x - last.end.x, piece.start.y - last.end.y];
  const height = Math.max(last.height, piece.height);
  const gap = x * direction.x + y * direction.y;
  const across = Math.abs(y * direction.x - x * direction.y);
  if (across > height * 1.8) return '\n\n'; // Lines of a paragraph are closer than this many font sizes.
  // Raised and lowered text moves by less than half its size. A jump back starts a new line or column.
  if (across > height * 0.5 || gap < -height) return '\n';
  const spaced = /\s$/.test(last.text) || /^\s/.test(piece.text); // The file can hold the space itself.
  return gap > height * 0.15 && !spaced ? ' ' : ''; // Letters sit closer than this share of the size, and words do not.
}
