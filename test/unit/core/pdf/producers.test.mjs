import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readFixture } from '../../../fixtures/pdf.mjs';

// Each file is named after the program that wrote it. Their text was written for these tests, and their fonts are free:
// DejaVu, Liberation, Latin Modern, Computer Modern and Libertinus.
const read = async (name) =>
  readFixture(await readFile(new URL(`../../../fixtures/pdf/${name}.pdf`, import.meta.url), 'latin1'));

const words = (text) => text.replaceAll(/\s+/g, ' ');
const sentence =
  'The office café offers affluent “regulars” a naïve €5 menu, with bold and italic words. This paragraph is long ' +
  'enough to wrap over at least two lines of the printed page.';
const table = 'City Sales Zürich 1,204 Oslo 98';
const report = `Quarterly report ${sentence} ${table}`;
const letters = 'Greek: Ωμέγα. Cyrillic: Привет.';
const ending = 'Second page The end.';

const reports = {
  chrome: [`${report} ${letters}`, ending],
  'qpdf-objects': [`${report} ${letters}`, ending],
  weasyprint: [`${report} ${letters}`, ending],
  libreoffice: [`${report} ${letters} ${ending}`],
  reportlab: [report, ending],
  typst: [`${report} Greek: Ωμέγα.`, ending],
};

for (const [name, expected] of Object.entries(reports)) {
  test(`reads a report from ${name}`, async () => {
    const { title, total, pages, problems } = await read(name);
    assert.equal(title, 'Quarterly report');
    assert.equal(total, expected.length);
    assert.deepEqual(problems, []);
    assert.deepEqual(
      pages.map((page) => ({ text: words(page.text), problems: page.problems })),
      expected.map((text) => ({ text, problems: [] })),
    );
  });
}

test('reads single pages from cairo and fpdf2', async () => {
  const text = async (name) => (await read(name)).pages.map((page) => words(page.text));
  assert.deepEqual(await text('cairo'), ['The office café offers “regulars” a menu. Zürich 1,204 Ωμέγα Turned text']);
  assert.deepEqual(await text('fpdf2'), ['The office café offers a naïve menu. Greek: Ωμέγα']);
});

test('reads the text around a formula from pdfTeX and marks the sign without a character', async () => {
  const [first, second] = (await read('pdftex')).pages;
  assert.deepEqual(first.problems, ['characters']);
  assert.ok(
    words(first.text).startsWith(`1 Quarterly report ${sentence.replace(' €5', '')} ${table} n\ufffd`),
    first.text,
  );
  assert.match(first.text, /αi = β/);
  assert.deepEqual({ ...second, text: words(second.text) }, { text: '2 Second page The end. 2', problems: [] });
});

test('marks the headings that Ghostscript wrote with a font of unnamed pictures', async () => {
  const [first, second] = (await read('ghostscript')).pages;
  assert.ok(words(first.text).startsWith(`\ufffd ${sentence.replace(' €5', '')} ${table}`), first.text);
  assert.deepEqual({ ...second, text: words(second.text) }, { text: '\ufffd The end. 2', problems: ['characters'] });
});

test('identifies scanned pages and refuses an encrypted file', async () => {
  const { pages } = await read('scanned');
  assert.deepEqual(pages, [
    { text: '', problems: ['images'] },
    { text: '', problems: ['images'] },
  ]);
  await assert.rejects(read('encrypted'), /This PDF is encrypted, so its text cannot be read/);
});
