import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { firefoxPdfPath } from '../firefox-pdf.mjs';
import { assertOutcome, waitForPage } from './helpers.mjs';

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

  // A long file is read in parts, like a long page.
  const start = await mcp.call('browser_page_text', { tabId, maxChars: 20 });
  const rest = await mcp.call('browser_page_text', { tabId, offset: start.nextOffset });
  assert.equal(start.text + rest.text, text);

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
