import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfStream, pdfWithPage, readFixture } from '../../../fixtures/pdf.mjs';

async function readPage(content, options) {
  const { pages } = await readFixture(pdfWithPage(`BT /F1 10 Tf ${content} ET`, options));
  return pages[0];
}

async function pageText(content, options) {
  const { text, problems } = await readPage(content, options);
  assert.deepEqual(problems, []);
  return text;
}

async function assertUnknown(content, font, text = '\ufffd') {
  assert.deepEqual(await readPage(content, { font }), { text, problems: ['characters'] });
}

test('named encodings give the text of a simple font', async () => {
  assert.equal(await pageText('(\\223Hi\\224 \\351) Tj'), '“Hi” é');
  assert.equal(await pageText('(\\216) Tj', { font: '<< /Encoding /MacRomanEncoding >>' }), 'é');
  const font = '<< /Subtype /Type1 >>';
  assert.equal(await pageText("(it's \\256ne \\361) Tj", { font }), 'it’s fine æ');
  await assertUnknown('(a\\200\\260\\377b) Tj', font, 'a\ufffdb');
});

test('glyph names give the text of the characters they replace', async () => {
  const names = '65 /eacute /Zcaron /uni0041 /u1F600 /f_i /one.oldstyle /.notdef';
  const font = `<< /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [${names} 97 /bullet] >> >>`;
  assert.equal(await pageText('(ABCDEFGab) Tj', { font }), 'éŽA😀fi1•b');
});

test('the Unicode map of a composite font gives its text, and its widths place the next piece', async () => {
  const map = `/CMapName /Fixture def
    3 beginbfchar <0001> <0048> <0002> <D83DDE00> 5 <0041> endbfchar
    3 beginbfrange <0003> <0004> <0061> <0005> <0005> [<0078>] <0007> <0007> <> endbfrange`;
  const font = '<< /Subtype /Type0 /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>';
  const objects = { 6: '<< /DW 500 /W [1 [600 600] 3 4 700] >>', 7: pdfStream(map) };
  // Two characters are 6 wide, two are 7 wide and two are 5 wide.
  const content = '<000100020003000400050007> Tj 36 0 Td <0001> Tj';
  assert.equal(await pageText(content, { font, objects }), 'H😀abxH');
});

test('characters without a known text show as one mark, and the page says so', async () => {
  const unicodeMap = (map) => ({
    font: '<< /ToUnicode 6 0 R /Encoding /WinAnsiEncoding >>',
    objects: { 6: pdfStream(map) },
  });
  await assertUnknown('<00410042> Tj', '<< /Subtype /Type0 /Encoding /Identity-H >>');
  // This damaged map has a number for a text, and a list that ends before its range.
  const damaged = pdfStream('<0001> 5 endbfchar <0002> <0003> [<0061>] endbfrange');
  const composite = '<< /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >>';
  assert.deepEqual(await readPage('<000100020003> Tj', { font: composite, objects: { 6: damaged } }), {
    text: '\ufffda\ufffd',
    problems: ['characters'],
  });
  await assertUnknown('(AB) Tj', '<< /Subtype /Type0 /Encoding /90ms-RKSJ-H >>');
  await assertUnknown('(aAb) Tj', '<< /Encoding << /Differences [65 /unknownglyph] >> >>', 'a\ufffdb');
  await assertUnknown('(aAb) Tj', '<< /Encoding << /Differences [65 /u110000] >> >>', 'a\ufffdb');
  // The map gives a private code, a replacement mark and half of a pair. The last code maps to a tab, which is a space.
  const map = '<41> <E001> <42> <FFFD> <43> <D83D> <44> <0009> endbfchar';
  assert.deepEqual(await readPage('(xABCDy) Tj', unicodeMap(map)), { text: 'x\ufffd y', problems: ['characters'] });
});

test('a font with its own codes is not read as if it held plain letters', async () => {
  const symbolic = '/FontDescriptor << /Flags 4 >>';
  await assertUnknown('(abc) Tj', '<< /BaseFont /Symbol >>');
  await assertUnknown('(abc) Tj', `<< /BaseFont /ABCDEF+Subset ${symbolic} >>`);
  await assertUnknown('(abc) Tj', '<< /Subtype /Type3 /Encoding << /Differences [97 /a /b /c] >> >>');
  await assertUnknown('(abc) Tj', '7');
  assert.equal(await pageText('(ab) Tj', { font: `<< ${symbolic} /Encoding /WinAnsiEncoding >>` }), 'ab');
  assert.equal(await pageText('(ab) Tj', { font: `<< ${symbolic} /Encoding << /Differences [97 /x /y] >> >>` }), 'xy');
});

test('the widths in a font place the next piece', async () => {
  // The first character is 10 wide, and the second one uses the width for missing characters.
  const widths = '/FirstChar 65 /Widths [1000] /FontDescriptor << /MissingWidth 250 >>';
  assert.equal(
    await pageText('(AB) Tj 12.5 0 Td (C) Tj', { font: `<< /Encoding /WinAnsiEncoding ${widths} >>` }),
    'ABC',
  );
  const scaled = '<< /Subtype /Type3 /ToUnicode 6 0 R /FontMatrix [0.01 0 0 0.01 0 0] /FirstChar 65 /Widths [50 50] >>';
  const objects = { 6: pdfStream('<41> <42> <0041> endbfrange') };
  assert.equal(await pageText('(AB) Tj 10 0 Td (A) Tj', { font: scaled, objects }), 'ABA');
});
