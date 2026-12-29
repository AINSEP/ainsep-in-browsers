import assert from 'node:assert/strict';
import test from 'node:test';
import { inflate } from '../../../../src/webext/inflate.js';
import { fileBytes, loadPdfFixture, pdfFile, pdfStream, pdfWithPage, pixelImage } from '../../../fixtures/pdf.mjs';
import { controllerFixture, origin, tabId } from './fixture.mjs';
import { pdfLimits } from '../../../../src/core/pdf/work.js';

const refusal = new Error('Missing host permission for the tab');
const drawn = pdfWithPage('BT /F1 10 Tf (Quarterly report) Tj ET', {
  objects: { 6: '<< /Title (Report) >>' },
  trailer: '/Root 1 0 R /Info 6 0 R',
});

async function pdfFixture(t, source, browser = {}) {
  const readFile = t.mock.fn(async () => fileBytes(source));
  const viewer = async () => ({ pdf: true });
  const fixture = await controllerFixture(t, {
    browser: { pageText: viewer, runInPage: viewer, readFile, inflate, ...browser },
  });
  return { ...fixture, readFile };
}

test('page text reads the file behind the PDF viewer once for all of its text', async (t) => {
  const { call, readFile, root } = await pdfFixture(t, drawn);
  const text = '[Page 1]\nQuarterly report';
  const expected = {
    tabId,
    title: 'Report',
    source: 'pdf',
    pages: 1,
    incomplete: false,
    totalChars: text.length,
    untrustedPageContent: true,
  };
  assert.deepEqual(await call('browser_page_text'), { ...expected, offset: 0, text, truncated: false });
  assert.deepEqual(await call('browser_page_text', { format: 'markdown', offset: 9 }), {
    ...expected,
    offset: 9,
    text: 'Quarterly report',
    truncated: false,
  });
  assert.equal(readFile.mock.callCount(), 1);
  const [href, { maxBytes, accepts }] = readFile.mock.calls[0].arguments;
  assert.deepEqual([href, maxBytes], [root.url, 500_000_000]);
  for (const type of ['text/html; charset=utf-8', 'Image/png', 'video/mp4', 'audio/mpeg'])
    assert.ok(accepts.otherTypes.test(type), type);
  for (const type of ['application/pdf', 'application/octet-stream', 'null'])
    assert.ok(!accepts.otherTypes.test(type), type);
  const start = (text) => accepts.start(fileBytes(text));
  assert.deepEqual([start(`${' '.repeat(1019)}%PDF-`), start(`${' '.repeat(1020)}%PDF-`)], [true, false]);
  assert.equal(accepts.startBytes, 1024);
});

test('a refused read of the page falls back to the PDF file', async (t) => {
  const untitled = pdfWithPage('BT /F1 10 Tf (Text) Tj ET');
  const refused = async () => {
    throw refusal;
  };
  const { call } = await pdfFixture(t, untitled, { pageText: refused });
  const { title, text } = await call('browser_page_text');
  assert.equal(title, 'start', 'the file name stands in for a missing title');
  assert.equal(text, '[Page 1]\nText');

  const page = await pdfFixture(t, '<!doctype html>', { pageText: refused });
  await assert.rejects(page.call('browser_page_text'), /Missing host permission/, 'keep the error of another page');
});

test('an error that the page reports is final', async (t) => {
  const failure = Object.assign(new Error('The page changed to a different site.'), { name: 'PageOperationError' });
  const { call, readFile } = await pdfFixture(t, drawn, {
    async pageText() {
      throw failure;
    },
  });
  await assert.rejects(call('browser_page_text'), /different site/);
  assert.equal(readFile.mock.callCount(), 0);
});

test('a PDF without readable text or a second copy says so', async (t) => {
  const blank = await pdfFixture(t, pdfWithPage(''));
  await assert.rejects(blank.call('browser_page_text'), {
    message: 'No text could be read from this PDF.',
  });
  const unmapped = await pdfFixture(t, pdfWithPage('BT /F1 10 Tf (abc) Tj ET', { font: '<< /BaseFont /Symbol >>' }));
  await assert.rejects(unmapped.call('browser_page_text'), {
    message: 'No text could be read from this PDF: the file does not say which characters \ufffd stands for.',
  });
  const gone = await pdfFixture(t, '', {
    async readFile() {
      throw new Error('The file could not be fetched.');
    },
  });
  await assert.rejects(gone.call('browser_page_text'), /did not return the file again/);
});

test('an image-only PDF reports images and no text', async (t) => {
  const source = pdfWithPage('q 40 0 0 40 20 20 cm /Scan Do Q', {
    resources: '/XObject << /Scan 6 0 R >>',
    objects: { 6: pixelImage },
  });
  const { call } = await pdfFixture(t, source);
  await assert.rejects(call('browser_page_text'), { message: 'This PDF contains images and no text.' });
});

test('a scanned page and an unreadable page both appear in a PDF failure', async (t) => {
  const source = pdfFile({
    1: '<< /Pages 2 0 R >>',
    2: '<< /Kids [3 0 R 4 0 R] >>',
    3: '<< /Type /Page /Contents 5 0 R >>',
    4: '<< /Type /Page /Contents 6 0 R >>',
    5: pdfStream('BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI'),
    6: pdfStream('', '/Filter /LZWDecode'),
  });
  const { call } = await pdfFixture(t, source);
  await assert.rejects(call('browser_page_text'), {
    message:
      'No text could be read from this PDF: some pages contain images and no text; a part uses a compression that is not supported.',
  });
});

test('a page limit after a scanned page explains why the file could not be read', async (t) => {
  const limits = { ...pdfLimits };
  t.after(() => Object.assign(pdfLimits, limits));
  pdfLimits.pages = 1;
  const source = pdfFile({
    1: '<< /Pages 2 0 R >>',
    2: '<< /Kids [3 0 R 4 0 R] >>',
    3: '<< /Type /Page /Contents 5 0 R >>',
    4: '<< /Type /Page >>',
    5: pdfStream('BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI'),
  });
  const { call } = await pdfFixture(t, source);
  await assert.rejects(call('browser_page_text'), {
    message: 'No text could be read from this PDF: some pages contain images and no text; only 1 pages are read.',
  });
});

test('page text reads the generated permission-only PDF through the browser port', async (t) => {
  const source = await loadPdfFixture('permission-only');
  const { call } = await pdfFixture(t, source, { pdfCrypto: crypto.subtle });
  const { title, text, incomplete } = await call('browser_page_text', { format: 'markdown' });
  assert.deepEqual([title, text, incomplete], ['Fixture text report', '[Page 1]\nPDF fixture text', false]);
});

test('a cancelled call stops the fetch of the PDF', async (t) => {
  const controller = new AbortController();
  const { call } = await pdfFixture(t, drawn, {
    async readFile(url, { signal }) {
      assert.equal(new URL(url).origin, origin);
      controller.abort(new Error('Cancelled by the agent.'));
      signal.throwIfAborted();
    },
  });
  await assert.rejects(call('browser_page_text', {}, controller.signal), /Cancelled by the agent/);
});

test('page headings tell what is missing from a page', async (t) => {
  const page = (content) => `<< /Type /Page /Contents ${content} 0 R >>`;
  const source = pdfFile({
    1: '<< /Pages 2 0 R >>',
    2: '<< /Kids [3 0 R 4 0 R 5 0 R 9 0 R] /Resources << /Font << /F1 8 0 R >> >> >>',
    3: page(6),
    4: page(99),
    5: page(7),
    6: pdfStream('BT /F1 10 Tf (Known) Tj 0 -12 Td (A) Tj ET'),
    7: pdfStream('', '/Filter /LZWDecode'),
    8: '<< /Encoding << /Differences [65 /unknownglyph] >> >>',
    // Packed objects in an unsupported format can hide pages, which concerns the whole file.
    9: page(10),
    10: pdfStream('BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI'),
    11: pdfStream('', '/Type /ObjStm /First 0 /Filter /LZWDecode'),
  });
  const { call } = await pdfFixture(t, source);
  const { text, pages, incomplete } = await call('browser_page_text');
  assert.equal(
    text,
    [
      '[Some objects of the file could not be read: a part uses a compression that is not supported]',
      '[Page 1: the file does not say which characters \ufffd stands for]\nKnown\n\ufffd',
      '[Page 2: no text]',
      '[Page 3: a part uses a compression that is not supported]',
      '[Page 4: contains images and no text]',
    ].join('\n\n'),
  );
  assert.deepEqual([pages, incomplete], [4, true]);
});

test('a PDF over a limit gives its first pages or says why it was not read', async (t) => {
  const limits = { ...pdfLimits };
  t.after(() => Object.assign(pdfLimits, limits));
  // Small limits keep the fixtures small. The real ones hold far more.
  Object.assign(pdfLimits, { pages: 2, fileBytes: 1_000_000 });
  const numbers = Array.from({ length: 3 }, (_, index) => index + 10);
  const objects = Object.fromEntries(numbers.map((number) => [number, '<< /Type /Page /Contents 4 0 R >>']));
  const source = pdfFile({
    1: '<< /Pages 2 0 R >>',
    2: `<< /Kids [${numbers.map((number) => `${number} 0 R`).join(' ')}] /Resources << /Font << /F1 5 0 R >> >> >>`,
    4: pdfStream('BT /F1 10 Tf (x) Tj ET'),
    5: '<< /Encoding /WinAnsiEncoding >>',
    ...objects,
  });
  const { call } = await pdfFixture(t, source);
  const { text, pages, incomplete } = await call('browser_page_text');
  assert.ok(text.endsWith('[Page 2]\nx\n\n[Stopped after page 2 of 3: only 2 pages are read]'));
  assert.deepEqual([pages, incomplete], [3, true]);

  const large = await pdfFixture(t, '', {
    async readFile(_url, { maxBytes }) {
      const bytes = new Uint8Array(maxBytes + 1);
      bytes.set(fileBytes('%PDF-1.7'));
      return bytes;
    },
  });
  await assert.rejects(large.call('browser_page_text'), {
    message: 'This PDF is larger than 1 MB, so it was not read.',
  });
});
