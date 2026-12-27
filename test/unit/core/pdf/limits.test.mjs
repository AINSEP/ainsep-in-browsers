import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfLimits } from '../../../../src/core/pdf/work.js';
import { deflated, pdfFile, pdfStream, pdfWithPage, readFixture } from '../../../fixtures/pdf.mjs';

const draw = (text) => pdfStream(`BT /F1 10 Tf (${text}) Tj ET`);
const twoPages = (second) =>
  pdfFile({
    1: '<< /Pages 2 0 R >>',
    2: '<< /Kids [3 0 R 4 0 R] /Resources << /Font << /F1 7 0 R >> >> >>',
    3: '<< /Type /Page /Contents 5 0 R >>',
    4: '<< /Type /Page /Contents 6 0 R >>',
    5: draw('First'),
    6: second,
    7: '<< /Encoding /WinAnsiEncoding >>',
  });
const first = [{ text: 'First', problems: [] }];

test('a file with too many pages gives the first ones', async () => {
  const { pages, total, limit } = await readFixture(twoPages(draw('Second')), { ...pdfLimits, pages: 1 });
  assert.deepEqual([pages, total, limit], [first, 2, 'only 1 pages are read']);
});

test('content that unpacks to far more than its size ends the reading', async () => {
  const packed = deflated(' '.repeat(3_000_000));
  assert.ok(packed.length < 5000);
  const source = twoPages(pdfStream(packed, '/Filter /FlateDecode'));
  const { pages, limit } = await readFixture(source, { ...pdfLimits, contentBytes: 1_000_000 });
  assert.deepEqual([pages, limit], [first, 'its content is larger than 1 MB']);
});

test('a file that takes too long gives the pages read by then', async () => {
  let time = 0;
  const slow = { now: () => time++ };
  const whole = await readFixture(twoPages(draw('Second')), { ...pdfLimits, milliseconds: 1000 }, slow);
  assert.equal(whole.pages.length, 2);
  const milliseconds = time - 2; // The last checks belong to the second page.
  time = 0;
  const { pages, limit } = await readFixture(twoPages(draw('Second')), { ...pdfLimits, milliseconds }, slow);
  assert.deepEqual([pages, limit], [first, `reading it takes longer than ${milliseconds / 1000} seconds`]);
  const none = await readFixture(twoPages(draw('Second')), { ...pdfLimits, milliseconds: 1 }, { now: () => time++ });
  assert.deepEqual([none.pages, none.total], [[], 0]);
});

test('a cancelled call ends the reading with its own error', async () => {
  const controller = new AbortController();
  async function* inflate(bytes) {
    controller.abort(new Error('Cancelled by the agent.'));
    yield bytes;
  }
  const source = pdfWithPage('', { objects: { 4: pdfStream('x', '/Filter /FlateDecode') } });
  await assert.rejects(
    readFixture(source, pdfLimits, { inflate, signal: controller.signal }),
    /Cancelled by the agent/,
  );
});

test('a file full of digits does not slow down the search for objects', async () => {
  const { pages } = await readFixture(`${pdfWithPage('BT /F1 10 Tf (Text) Tj ET')}%${'1'.repeat(1_000_000)}`);
  assert.equal(pages[0].text, 'Text');
});
