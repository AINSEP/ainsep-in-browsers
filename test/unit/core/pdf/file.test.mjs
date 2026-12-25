import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeStream } from '../../../../src/core/pdf/streams.js';
import { createWork, pdfLimits } from '../../../../src/core/pdf/work.js';
import { inflate } from '../../../../src/webext/inflate.js';
import { deflated, pdfFile, pdfStream, pdfWithPage, readFixture } from '../../../fixtures/pdf.mjs';

const draw = (text) => `BT /F1 10 Tf ${text} Tj ET`;
const pagesOf = async (source) => (await readFixture(source)).pages.map(({ text }) => text);
const contentOf = async (body, objects = {}) =>
  (await pagesOf(pdfWithPage('', { objects: { 4: body, ...objects } })))[0];

test('page content can be compressed, and its stated length can be wrong or missing', async () => {
  assert.equal(await contentOf(pdfStream(deflated(draw('(Packed)')), '/Filter /FlateDecode')), 'Packed');
  const packed = deflated(draw('(Wrong length)'));
  assert.equal(
    await contentOf(`<< /Length 3 /Filter [/FlateDecode] >> stream\r\n${packed}\r\nendstream`),
    'Wrong length',
  );
  assert.equal(await contentOf(`<< >> stream\n${draw('(No length)')}\nendstream`), 'No length');
  const content = draw('(endstream)');
  assert.equal(
    await contentOf(`<< /Length 6 0 R >> stream\n${content}\nendstream`, { 6: content.length }),
    'endstream',
  );
});

test('a file that is cut short keeps the text before the cut', async () => {
  const source = pdfWithPage('', { objects: { 4: '' } }).split('trailer')[0];
  assert.deepEqual(await pagesOf(`${source}4 0 obj << >> stream\n${draw('(Start)')} BT (cut\\`), ['Start']);
});

test('filters turn a stream back into its data', async () => {
  const work = createWork({ inflate, now: () => 0 }, pdfLimits);
  assert.equal(await decodeStream('9jqo^ z9jn~>', ['/ASCII85Decode'], work), 'Man \0\0\0\0Ma');
  assert.equal(await decodeStream('48 69 5>', ['/ASCIIHexDecode'], work), 'HiP', 'a missing digit counts as zero');
  assert.equal(await decodeStream('>', ['/ASCIIHexDecode'], work), '');
  assert.equal(await decodeStream('data', ['/DCTDecode'], work), '');
  assert.deepEqual([...work.problems], ['format']);
  const long = Array.from({ length: 2000 }, (_, index) => `${index * 7919} `).join('');
  const partial = await decodeStream(deflated(long).slice(0, -20), ['/FlateDecode'], work);
  assert.ok(partial && long.startsWith(partial), 'damaged data keeps the part before the damage');
  assert.deepEqual([...work.problems], ['format', 'damaged']);
});

test('objects can be packed into a stream, and a later copy of an object replaces them', async () => {
  const page = '<< /Type /Page /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>';
  const font = (name) => `<< /Encoding << /Differences [65 /${name}] >> >>`;
  const index = `3 0 5 ${page.length + 1} `;
  const packed = deflated(`${index}${page} ${font('B')}`);
  const source = pdfFile({
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Kids [3 0 R] >>',
    4: pdfStream(draw('(A)')),
    6: pdfStream(packed, `/Type /ObjStm /N 2 /First ${index.length} /Filter /FlateDecode`),
  });
  assert.deepEqual(await pagesOf(source), ['B']);
  assert.deepEqual(await pagesOf(`${source}5 0 obj ${font('C')} endobj`), ['C']);
});

test('pages follow the page tree and inherit its resources', async () => {
  const objects = {
    1: '<< /Pages 2 0 R >>',
    2: '<< /Kids [6 0 R 3 0 R 2 0 R 99 0 R] /Resources << /Font << /F1 5 0 R >> >> >>',
    3: '<< /Type /Page /Contents [4 0 R 99 0 R 7 0 R] >>',
    4: pdfStream('BT /F1 10 Tf'),
    5: '<< /Encoding /WinAnsiEncoding >>',
    6: '<< /Type /Page >>',
    7: pdfStream('(Second) Tj'),
  };
  assert.deepEqual(await pagesOf(pdfFile(objects)), ['', 'Second']);
  const damaged = { ...objects, 3: '<< /Type /Page /Contents 8 0 R /Resources 2 0 R >>', 8: pdfStream(draw('(x)')) };
  delete damaged[2];
  assert.deepEqual(await pagesOf(pdfFile(damaged, '')), ['\ufffd', ''], 'without a tree, pages follow the file');
});

test('the title of the file can use any PDF text encoding', async () => {
  const titled = async (title) =>
    (
      await readFixture(
        pdfWithPage('', { objects: { 6: `<< /Title ${title} >>` }, trailer: '/Root 1 0 R /Info 6 0 R' }),
      )
    ).title;
  assert.equal(await titled('(Plain \\351)'), 'Plain é');
  assert.equal(await titled('<FEFF00C9>'), 'É');
  assert.equal(await titled('<EFBBBFC389>'), 'É');
  assert.equal((await readFixture(pdfWithPage(''))).title, '');
});

test('an encrypted file says why it cannot be read', async () => {
  await assert.rejects(readFixture(pdfWithPage('', { trailer: '/Root 1 0 R /Encrypt 9 0 R' })), /PDF is encrypted/);
});

test('a stream with a predictor counts as unsupported instead of giving wrong text', async () => {
  const body = pdfStream(draw('(Wrong)'), '/DecodeParms << /Predictor 12 >>');
  const { pages } = await readFixture(pdfWithPage('', { objects: { 4: body } }));
  assert.deepEqual(pages, [{ text: '', problems: ['format'] }]);
  assert.equal(await contentOf(pdfStream(draw('(Plain)'), '/DecodeParms [null << /Predictor 1 >>]')), 'Plain');
});

test('a damaged page does not stop the pages after it', async () => {
  const page = (font) => `<< /Type /Page /Contents 5 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`;
  const source = pdfFile({
    1: '<< /Pages 2 0 R >>',
    2: '<< /Kids [3 0 R 4 0 R] >>',
    3: page(6),
    4: page(7),
    5: pdfStream(draw('(Text)')),
    6: '<< /Subtype /Type0 /DescendantFonts [1] >>',
    7: '<< /Encoding /WinAnsiEncoding >>',
  });
  const { pages } = await readFixture(source);
  assert.deepEqual(pages, [
    { text: '', problems: ['damaged'] },
    { text: 'Text', problems: [] },
  ]);
});
