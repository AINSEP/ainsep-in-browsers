import { BrowserToolError, toolErrorFields, toolFailures } from '../../protocol/errors.js';
import { safeUrl } from '../urls.js';
import { untilLoaded } from './page-load.js';

// Enough to hide most of the network time without starting many page loads at the same moment.
const pagesAtOnce = 4;
// The text of all pages together. Even three-byte characters, carried twice, fit one message. A caller can ask for more
// with maxChars and continue a page from its offset.
const sharedTextChars = 128_000;
// Less text than this does not show what a page is about, so a long list of pages still gets this much of each.
const minPageChars = 1000;
// An open dialog keeps a page from ever answering, and that must not hold up the other pages.
const readWindowMs = 45_000;

/**
 * @typedef {object} PagesRequest
 * @property {{urls: string[], read?: string, maxChars?: number}} input
 * @property {AbortSignal} [signal]
 * @property {(input: object) => Promise<{shared: boolean, error?: string}>} open opens one address
 */

/** Opens every address and reports each one separately, so a page that fails does not hide the others. */
export async function openPages(context, /** @type {PagesRequest} */ { input: { urls, ...options }, signal, open }) {
  const { stopEpoch } = context;
  const settings = options.read ? { maxChars: charsPerPage(urls.length), ...options } : options;
  const entries = [];
  async function openNext(remaining) {
    // The workers share one iterator, so each takes the next address that is left.
    for (const [index, url] of remaining) {
      signal?.throwIfAborted();
      if (stopEpoch !== context.stopEpoch) throw new Error('The task stopped.');
      entries[index] = { page: index + 1, url: safeUrl(url), ...(await openPage(open, { ...settings, url })) };
    }
  }
  const remaining = urls.entries();
  await Promise.all(Array.from({ length: pagesAtOnce }, () => openNext(remaining)));
  return {
    complete: entries.every(({ shared, error }) => shared && !error),
    entries,
    ...(options.read && { untrustedPageContent: true }),
  };
}

const charsPerPage = (pages) => Math.max(minPageChars, Math.floor(sharedTextChars / pages));

async function openPage(open, input) {
  try {
    return await open(input);
  } catch (error) {
    return { opened: false, shared: false, ...toolErrorFields(error) };
  }
}

/** Adds the text of a page that was just opened. The tab stays open, so a failed or partial read can be continued. */
export async function readOpenedPage(context, opened, { signal, readText }) {
  const { tabs, now } = context;
  const { tabId } = opened;
  const state = tabs.get(tabId);
  try {
    await untilLoaded(context, tabId, { state, signal });
    const timeout = new BrowserToolError('The page did not answer. A dialog may be open in it.', toolFailures.timeout);
    const read = await readText({ deadline: now() + readWindowMs, timeout });
    // The page may have redirected while it was loading.
    return { ...opened, url: safeUrl(state.tab.url), ...read };
  } catch (error) {
    signal?.throwIfAborted();
    return { ...opened, ...toolErrorFields(error) };
  }
}
