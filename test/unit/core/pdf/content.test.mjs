import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfStream, pdfWithPage, pixelImage, readFixture } from '../../../fixtures/pdf.mjs';

// A character of the fixture font is half as wide as the font size.
async function pageText(content, options) {
  const { pages } = await readFixture(pdfWithPage(content, options));
  assert.equal(pages.length, 1);
  return pages[0].text;
}

const start = 'BT /F1 10 Tf 72 700 Td';

test('distances between pieces of text become spaces, lines and paragraphs', async () => {
  assert.equal(
    await pageText(
      `${start} (Hello) Tj 40 0 Td (world) Tj 0 -12 TD (Next \\(line\\)) Tj T* (Last) Tj 0 -30 Td (New) Tj ET`,
    ),
    'Hello world\nNext (line)\nLast\n\nNew',
  );
  assert.equal(await pageText(`${start} [(Wor) -20 (d) -300 (two)] TJ`), 'Word two', 'small shifts are no spaces');
  assert.equal(await pageText(`${start} (one ) Tj 40 0 Td (two) Tj 40 0 Td ( three) Tj`), 'one two three');
  assert.equal(await pageText(`${start} (Right) Tj -50 0 Td (Left) Tj`), 'Right\nLeft', 'a jump back starts a line');
});

test('the text of a rotated page keeps its spaces', async () => {
  const content = 'BT /F1 10 Tf 0 1 -1 0 100 100 Tm [(Up) -300 (word)] TJ 0 -12 Td (Next) Tj';
  assert.equal(await pageText(content), 'Up word\nNext');
});

test('quote operators start a line, and spacing settings move the text', async () => {
  assert.equal(await pageText(`${start} 14 TL (One) Tj (Two) ' 1 2 (Thr ee) " ET`), 'One\nTwo\nThr ee');
  // With the settings the first piece is 14.5 wide, so the second one touches it.
  const spaced = '3 Tc 5 Tw 50 Tz (a b) Tj 0 Tc 0 Tw 100 Tz 14.5 0 Td (c) Tj 4 Ts (2) Tj';
  assert.equal(await pageText(`${start} ${spaced}`), 'a bc2', 'raised text stays on its line');
});

test('saved graphics states restore the font and the matrix', async () => {
  const content = 'q 2 0 0 2 0 0 cm BT /F1 10 Tf 10 10 Td (Big) Tj ET Q Q BT (No font) Tj ET';
  const { pages } = await readFixture(pdfWithPage(content));
  assert.deepEqual(pages, [{ text: 'Big', problems: ['characters'] }], 'text without a font has no known characters');
  assert.equal(await pageText('BT /F1 10 Tf 1 0 0 cm (a) Tj 1 0 0 1 /X 0 Tm (b) Tj'), 'ab', 'skip a damaged matrix');
  assert.equal(
    await pageText('BT /F1 10 Tf Tj 5 TJ () Tj [/Name (kept)] TJ'),
    'kept',
    'skip damaged and empty operands',
  );
});

test('the data of an inline image is not text', async () => {
  const image = 'BI /W 1 /H 1 ID \x01(\x02 EI';
  assert.equal(await pageText(`${image} ${start} (After) Tj`), 'After');
  assert.equal(await pageText(`${start} (Before) Tj ET BI ID (no end`), 'Before');
});

test('forms draw their text with their own matrix and resources', async () => {
  const text = 'BT /F1 10 Tf (Form) Tj ET';
  const font = '/Font << /F1 5 0 R >>';
  const form = (content, entries = '') => pdfStream(content, `/Type /XObject /Subtype /Form ${entries}`);
  const content = `${start} (Page) Tj ET /Plain Do /Moved Do /Picture Do /Missing Do /Loop Do`;
  const resources = '/XObject << /Plain 6 0 R /Moved 7 0 R /Picture 8 0 R /Loop 9 0 R >>';
  const objects = {
    6: form(text),
    7: form(text, `/Matrix [1 0 0 1 0 -12] /Resources << ${font} >>`),
    8: pdfStream(text, '/Subtype /Image'),
    9: form('/Loop Do'),
  };
  assert.equal(await pageText(content, { resources, objects }), 'Page\n\nForm\nForm');
});

test('recognizes drawn images even through a form and ignores unused image resources', async () => {
  const resources = '/XObject << /Nested 6 0 R /Picture 7 0 R >>';
  const objects = {
    6: pdfStream('/Scan Do', '/Type /XObject /Subtype /Form /Resources << /XObject << /Scan 7 0 R >> >>'),
    7: pixelImage,
  };
  const readPage = async (content) => (await readFixture(pdfWithPage(content, { resources, objects }))).pages[0];
  for (const content of ['/Picture Do', '/Nested Do', 'BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI']) {
    assert.deepEqual(await readPage(content), { text: '', problems: ['images'] }, content);
  }
  for (const content of ['0 0 5 5 re f', 'BI /W 1 /H 1 ID \x80', 'ID \x80 EI']) {
    assert.deepEqual(await readPage(content), { text: '', problems: [] }, content);
  }
  assert.deepEqual(await readPage(`/Picture Do ${start} (Caption) Tj ET`), { text: 'Caption', problems: [] });
  assert.deepEqual(await readPage('/Picture Do BT (Unknown) Tj ET'), { text: '', problems: ['characters'] });
});
