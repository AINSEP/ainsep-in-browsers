import assert from 'node:assert/strict';
import test from 'node:test';
import { openPdf } from '../../../../src/core/pdf/file.js';
import { createWork, pdfLimits } from '../../../../src/core/pdf/work.js';
import { inflate } from '../../../../src/webext/inflate.js';
import { loadPdfFixture, readFixture } from '../../../fixtures/pdf.mjs';

const tools = { subtle: crypto.subtle };
const read = (source, options = {}) => readFixture(source, undefined, { ...tools, ...options });

// Each of these generated fixtures holds one page, with only a text line and a document title.
for (const name of ['permission-only', 'permission-only-r5']) {
  test(`reads an empty-password PDF with extraction permission from ${name}`, async () => {
    const { title, total, pages, problems } = await read(await loadPdfFixture(name));
    assert.equal(title, 'Fixture text report');
    assert.equal(total, 1);
    assert.deepEqual(pages, [{ text: 'PDF fixture text', problems: [] }]);
    assert.deepEqual(problems, []);
  });
}

test('password-protected, extraction-disabled and legacy encryption each explain why they are unreadable', async () => {
  for (const [fixture, message] of [
    ['requires-password', 'This PDF requires a password to open, so its text cannot be read.'],
    ['extraction-disabled', 'This PDF does not allow text extraction.'],
    ['legacy-encryption', 'This PDF uses encryption that the text reader does not support.'],
  ]) {
    await assert.rejects(read(await loadPdfFixture(fixture)), { message });
  }
});

test('unknown handlers, revisions, crypt filters and malformed entries report unsupported encryption', async () => {
  const source = await loadPdfFixture('permission-only-r5');
  const unsupported = { message: 'This PDF uses encryption that the text reader does not support.' };
  for (const [from, to] of [
    ['/Filter /Standard', '/Filter /Unknown1'],
    ['/R 5', '/R 7'],
    ['/CFM /AESV3', '/CFM /Other'],
    ['/Perms <', '/Other <'],
    ['/UE <', '/UE <0000'],
  ]) {
    assert.ok(source.includes(from), from);
    await assert.rejects(read(source.replace(from, to)), unsupported);
  }
  await assert.rejects(read(source, { subtle: undefined }), unsupported);
});

test('inconsistent permissions report a damaged encryption dictionary', async () => {
  const source = await loadPdfFixture('permission-only-r5');
  const altered = source.replace(/\/P -\d+/, '/P -4');
  assert.notEqual(altered, source);
  await assert.rejects(read(altered), { message: 'This PDF has invalid encryption permissions.' });
  const metadata = source.replace('/EncryptMetadata false', '/EncryptMetadata true ');
  await assert.rejects(read(metadata), { message: 'This PDF has invalid encryption permissions.' });
});

test('a damaged encrypted stream leaves the other PDF objects readable', async () => {
  const source = await loadPdfFixture('permission-only-r5');
  const damaged = source.replace(/(stream\n)[^]*?(\nendstream)/, '$1short$2');
  const { pages, problems } = await read(damaged);
  assert.deepEqual(pages, [{ text: '', problems: ['damaged'] }]);
  assert.deepEqual(problems, []);
});

test('cross-reference and cleartext metadata streams are not decrypted', async () => {
  const source = await loadPdfFixture('permission-only-r5');
  const file = await openPdf(source, createWork({ inflate, now: () => 0 }, pdfLimits), crypto.subtle);
  const content = (entries) => file.content({ start: 0, source: 'clear\nendstream', dictionary: new Map(entries) });
  assert.equal(await content([['/Type', '/XRef']]), 'clear');
  assert.equal(await content([['/Type', '/Metadata']]), 'clear');
  assert.equal(await content([['/Filter', '/Crypt']]), 'clear');
  assert.equal(
    await content([
      ['/Filter', '/Crypt'],
      ['/DecodeParms', new Map([['/Name', '/Identity']])],
    ]),
    'clear',
  );
  assert.equal(
    await content([
      ['/Filter', '/Crypt'],
      ['/DecodeParms', new Map([['/Name', '/StdCF']])],
    ]),
    '',
  );
});

test('an omitted string filter leaves the document title clear', async () => {
  const source = await loadPdfFixture('permission-only-r5');
  const modified = source
    .replace('/StrF /StdCF', '/Test /StdCF')
    .replace(/\/Title <[^>]+>/, (entry) => '/Title (Fixture text report)'.padEnd(entry.length));
  assert.notEqual(modified, source);
  const { title, pages } = await read(modified);
  assert.equal(title, 'Fixture text report');
  assert.equal(pages[0].text, 'PDF fixture text');
});

test('an absent title can still be read in an encrypted document', async () => {
  const source = await loadPdfFixture('permission-only-r5');
  const untitled = source.replace('/Info ', '/None ');
  const result = await read(untitled);
  assert.equal(result.title, '');
  assert.equal(result.pages[0].text, 'PDF fixture text');
});

test('cancellation is checked during empty-password authentication', async () => {
  const source = await loadPdfFixture('permission-only');
  const abort = new AbortController();
  const subtle = {
    async digest(...args) {
      const hash = await crypto.subtle.digest(...args);
      abort.abort(new Error('Stopped reading the PDF'));
      return hash;
    },
  };
  await assert.rejects(read(source, { subtle, signal: abort.signal }), /Stopped reading the PDF/);
});
