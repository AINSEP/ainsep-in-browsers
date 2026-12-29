import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { firefoxPdfPath } from '../firefox-pdf.mjs';
import { assertOutcome, assertToolError, waitForPage } from './helpers.mjs';

/** Prints the page to a PDF, so each browser reads a file that its own PDF writer made. */
async function printed({ browser, mcp, scratch }, tabId) {
  const receipt = await mcp.call('browser_pdf', { tabId });
  return readFile(browser === 'firefox' ? firefoxPdfPath(scratch) : receipt.path);
}

function assertReport(result) {
  const { text } = result;
  assert.equal(result.source, 'pdf');
  assert.equal(result.pages, 2);
  assert.equal(result.incomplete, false, text);
  assert.equal(result.untrustedPageContent, true);
  const [first, second] = text.split('[Page 2]');
  assert.match(first, /^\[Page 1\]\n/);
  // The lines wrap where the paper ends, which differs between the browsers.
  assert.ok(
    first.replaceAll(/\s+/g, ' ').includes('The office café offers “regulars” a menu that is long enough'),
    text,
  );
  assert.match(first, /Zürich\s+1,204\n/);
  assert.match(second, /Closing notes\n+The end\./);
}

async function assertGeneratedPdfs({ fixture, mcp }, open, tabId) {
  for (const name of ['permission-only', 'image-only']) {
    const file = new URL(`../../../fixtures/pdf/${name}.pdf`, import.meta.url);
    fixture.documents.set(`/${name}.pdf`, await readFile(file));
  }
  await open('/permission-only.pdf');
  const secured = await mcp.call('browser_page_text', { tabId, format: 'markdown' });
  assert.equal(secured.source, 'pdf');
  assert.equal(secured.title, 'Fixture text report');
  assert.equal(secured.text, '[Page 1]\nPDF fixture text');
  assert.equal(secured.incomplete, false);

  await open('/image-only.pdf');
  const scanned = await mcp.callRaw('browser_page_text', { tabId });
  assertToolError(scanned, 'This PDF contains images and no text.');
}

async function run(session) {
  const { mcp, fixture, waitFor } = session;
  const { tabId, page } = await session.openFixture();
  const open = async (path) => {
    const url = fixture.url(path);
    await mcp.call('browser_navigate', { tabId, url });
    await waitForPage({ page, waitFor }, url);
  };
  await open('/report');
  fixture.documents.set('/report.pdf', await printed(session, tabId));
  await open('/report.pdf');
  const { text } = await assertOutcome(mcp, { name: 'browser_page_text', args: { tabId } }, assertReport);

  // A later part of the file is read by its offset, like a long page.
  const rest = await mcp.call('browser_page_text', { tabId, offset: 20 });
  assert.equal(rest.text, text.slice(20));

  await assertGeneratedPdfs(session, open, tabId);

  // A page after the PDF is read as a page again.
  await open('/sparse');
  assert.equal((await mcp.call('browser_page_text', { tabId })).source, 'body');
}

export const pdfText = {
  id: 'pdf-text',
  title: 'Read the text of a PDF that the browser shows',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  pdfPicker: true,
  run,
};
