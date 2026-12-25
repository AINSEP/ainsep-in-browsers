import { ask } from './approvals.js';
import { pageMarkdown } from './page-markdown.js';
import { pdfPage } from './page-pdf.js';
import { documentScope } from './scopes.js';
import { record } from './sessions.js';

// A pure read of the shared document, like extraction, so it needs no approval.
export async function pageText(context, owner, { input: { tabId, format, ...range }, signal }) {
  const scope = await documentScope(context, owner, tabId);
  signal?.throwIfAborted();
  const read = () =>
    format === 'markdown' ? pageMarkdown(context, scope, { ...range, signal }) : plainText(context, scope, range);
  const page = await readOrPdf(context, scope, { read, range: { ...range, signal } });
  signal?.throwIfAborted();
  await scope.check();
  return { tabId, ...page, untrustedPageContent: true };
}

const plainText = ({ browser }, { tabId, documentId, origin }, range) =>
  browser.pageText(tabId, documentId, { origin, ...range });

// Chrome runs scripts next to its PDF viewer, where the reader recognizes the file. Firefox refuses them there.
async function readOrPdf(context, scope, { read, range }) {
  let failure = new Error('The address of this PDF did not return the file again.');
  try {
    const page = await read();
    if (!page.pdf) return page;
  } catch (error) {
    if (error.name === 'PageOperationError') throw error;
    failure = error;
  }
  range.signal?.throwIfAborted();
  await scope.check();
  range.signal?.throwIfAborted();
  const page = await pdfPage(context, scope, range);
  if (!page) throw failure;
  return page;
}

export async function resize(context, owner, { input: { tabId, width, height }, signal }) {
  const { origin, check } = await documentScope(context, owner, tabId);
  const description = `Resize the browser window to ${width}×${height}`;
  if (!(await ask(context, { owner, tabId, origin, description, signal })))
    throw new Error('Window resize declined or cancelled.');
  await check();
  signal?.throwIfAborted();
  const size = await context.browser.resizeWindow(tabId, { width, height });
  record(context, `Resized the window of a shared tab on ${origin}.`);
  return { tabId, window: size };
}
