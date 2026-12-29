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
  assert.equal(await contentOf(`<< /Length 9 0 R >> stream\n${draw('(Missing length)')}\nendstream`), 'Missing length');
  assert.equal(await contentOf(`<< /Length -1 >> stream\n${draw('(Negative length)')}\nendstream`), 'Negative length');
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

test('encryption names in page content and malformed trailer tokens do not hide text', async () => {
  const source = pdfWithPage('BT /F1 10 Tf (/Encrypt 9 0 R) Tj ET');
  const { pages } = await readFixture(`${source}\ntrailer 3\n% trailer << /Encrypt 9 0 R >>\n`);
  assert.equal(pages[0].text, '/Encrypt 9 0 R');
});

test('an encrypted file says why it cannot be read', async () => {
  await assert.rejects(
    readFixture(pdfWithPage('', { trailer: '/Root 1 0 R /Encrypt 9 0 R' })),
    /uses encryption that the text reader does not support/,
  );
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

test('object headers inside an uncompressed page stream cannot replace a real object', async () => {
  const text = 'See 5 0 obj in the appendix';
  const source = pdfWithPage('', {
    objects: {
      4: '6 0 R',
      5: '<< /Encoding << /Differences [83 /A] >> >>',
      6: pdfStream(draw(`(${text})`)),
    },
  });
  // Point the page to the later stream, after the real font object.
  assert.deepEqual(await pagesOf(source.replace('/Contents 4 0 R', '/Contents 6 0 R')), [
    'Aee 5 0 obj in the appendix',
  ]);
});

function withExtraObject(body) {
  const original = pdfWithPage(draw('(Main page)')).split('trailer')[0];
  return `${original}6 0 obj
${body}
endobj
trailer
<< /Root 1 0 R >>`;
}

test('an embedded PDF cannot replace real objects but a later edit can', async () => {
  const attachment = pdfStream(pdfWithPage(draw('(Attached page)')), '/Type /EmbeddedFile');
  const source = withExtraObject(attachment);
  assert.deepEqual(await pagesOf(source), ['Main page']);
  assert.deepEqual(
    await pagesOf(`${source}
4 0 obj
${pdfStream(draw('(Edited page)'))}
endobj`),
    ['Edited page'],
  );
});

test('an embedded stream with an indirect length skips past the attached PDF', async () => {
  const attached = pdfWithPage(draw('(Attached page)'));
  const body = `<< /Type /EmbeddedFile /Length 7 0 R >>
stream
${attached}
endstream`;
  const source = withExtraObject(body);
  const withLength = `${source}
7 0 obj
${attached.length}
endobj`;
  assert.deepEqual(await pagesOf(withLength), ['Main page']);
});

test('object headers inside nested literal strings are skipped', async () => {
  const source = withExtraObject(String.raw`<< /Title (A nested \(literal\) (with 4 0 obj inside)) >>`);
  assert.deepEqual(await pagesOf(source), ['Main page']);
});

test('a damaged stream without a length or end mark leaves later objects readable', async () => {
  const source = pdfWithPage(draw('(Still here)'), { objects: { 0: '<< >> stream\ntruncated' } }).replace(
    'truncated\nendobj',
    'truncated',
  );
  assert.deepEqual(await pagesOf(source), ['Still here']);
});

test('an integer inside an attachment does not shadow its indirect length', async () => {
  const attached = pdfWithPage(draw('(Attached page)'), { objects: { 6: '5' } });
  const source = pdfWithPage(draw('(Main page)'), {
    objects: {
      6: attached.length,
      7: `<< /Length 6 0 R /Type /EmbeddedFile >>\nstream\n${attached}\nendstream`,
    },
  });
  assert.deepEqual(await pagesOf(source), ['Main page']);
});

test('an unclosed string, array or dictionary leaves later objects readable', async () => {
  for (const damaged of ['(unclosed string', '[ /Array', '<< /Key /Value']) {
    const source = pdfWithPage(draw('(Still here)'), { objects: { 0: damaged } });
    assert.deepEqual(await pagesOf(source), ['Still here'], damaged);
  }
});
