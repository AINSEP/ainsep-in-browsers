import { readPieces } from './content.js';
import { openPdf } from './file.js';

/**
 * Reads the text of a PDF file. The source holds one character per byte.
 * @param {string} source
 * @returns {Promise<{ title: string, pages: string[] }>}
 */
export async function readPdfText(source) {
  const file = await openPdf(source);
  const pages = [];
  for (const { page, resources } of findPages(file)) {
    pages.push(joinPieces(await readPieces(file, await pageContent(file, page), resources)));
  }
  return { title: documentText(file.get(file.info, '/Title')?.bytes ?? ''), pages };
}

function findPages(file) {
  const pages = [];
  const seen = new Set();

  // Pages hang in a tree, and a branch can hold the resources for all pages below it.
  function visit(node, inherited) {
    if (!(node instanceof Map) || seen.has(node)) return;
    seen.add(node);
    const resources = file.get(node, '/Resources') ?? inherited;
    if (node.has('/Kids')) for (const child of file.list(node.get('/Kids'))) visit(child, resources);
    else pages.push({ page: node, resources });
  }

  visit(file.get(file.root, '/Pages'));
  if (pages.length) return pages;
  // A damaged file can lack the tree. Its pages are then in the order of the file.
  for (const value of file.all()) if (file.get(value, '/Type') === '/Page') visit(value);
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

function joinPieces(pieces) {
  const text = pieces.map((piece, index) => (index ? separator(pieces[index - 1], piece) : '') + piece.text).join('');
  return (
    text
      // A lone surrogate or a control character would grow to a long escape in the reply.
      .toWellFormed()
      .replace(/[^\P{Cc}\t\n]/gu, '')
      // Drop spaces around line breaks, and keep at most one empty line.
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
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
