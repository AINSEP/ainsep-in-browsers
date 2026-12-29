import { readFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { readPdfText } from '../../src/core/pdf/text.js';
import { inflate } from '../../src/webext/inflate.js';

const helvetica = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';

/** Builds a PDF file from the bodies of its numbered objects. The result holds one character per byte. */
export function pdfFile(objects, trailer = '/Root 1 0 R') {
  const bodies = Object.entries(objects).map(([number, body]) => `${number} 0 obj\n${body}\nendobj\n`);
  return `%PDF-1.7\n${bodies.join('')}trailer\n<< ${trailer} >>\n%%EOF\n`;
}

export const pdfStream = (data, entries = '') => `<< /Length ${data.length} ${entries} >>\nstream\n${data}\nendstream`;

export const deflated = (text) => deflateSync(Buffer.from(text, 'latin1')).toString('latin1');

/** Builds a file with one page. Its content draws text with the font /F1. */
export function pdfWithPage(content, { font = helvetica, resources = '', objects = {}, trailer } = {}) {
  return pdfFile(
    {
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: `<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${resources} >> >>`,
      4: pdfStream(content),
      5: font,
      ...objects,
    },
    trailer,
  );
}

/** A one-pixel image that can be drawn directly or through a form. */
export const pixelImage = pdfStream(
  '\x80',
  '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8',
);

/** Reads a file with a clock that stands still, so only the size and page limits apply. */
export const readFixture = (source, limits, tools = {}) =>
  readPdfText(source, { inflate, now: () => 0, ...tools }, limits);

export const fileBytes = (source) => Uint8Array.from(source, (character) => character.charCodeAt(0));

export const loadPdfFixture = (name) => readFile(new URL(`./pdf/${name}.pdf`, import.meta.url), 'latin1');
