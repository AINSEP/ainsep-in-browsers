import { ask } from './approvals.js';
import { pageMarkdown } from './page-markdown.js';
import { documentScope } from './scopes.js';
import { record } from './sessions.js';

// A pure read of the shared document, like extraction, so it needs no approval.
export async function pageText(context, owner, { input: { tabId, offset, maxChars, format } }) {
  if (format === 'markdown') return pageMarkdown(context, owner, { tabId, offset, maxChars });
  const scope = await documentScope(context, owner, tabId);
  const read = await context.browser.pageText(tabId, scope.documentId, { origin: scope.origin, offset, maxChars });
  await scope.check();
  return { tabId, ...read, untrustedPageContent: true };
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
