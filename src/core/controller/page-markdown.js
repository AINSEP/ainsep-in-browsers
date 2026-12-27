import { textPage } from '../bounded-text.js';
import { withBrowserDeadline } from '../browser-deadline.js';
import { renderMarkdown } from '../markdown.js';
import { observationTargets } from './scopes.js';

// One frame that is stalled or still loading must not hold up the rest of the page.
const frameReadMs = 30_000;
// The same page size as the plain text reader.
const defaultChars = 20_000;

/** Reads the main content of the page and the text of its embedded frames as Markdown. */
export async function pageMarkdown(
  context,
  scope,
  { offset = undefined, maxChars = defaultChars, signal = undefined },
) {
  const { browser } = context;
  const { tabId } = scope;
  const [main, ...children] = await observationTargets(browser, scope);
  signal?.throwIfAborted();
  const content = await browser.runInPage(tabId, main.documentId, contentRequest({ origin: main.origin }));
  signal?.throwIfAborted();
  if (content.pdf) return content;
  const { title, source, tokens } = content;
  const frames = await Promise.all(children.map((frame) => readFrame(context, tabId, frame)));
  const text = [renderMarkdown(tokens), ...frames].filter(Boolean).join('\n\n');
  const page = textPage(text, { offset, maxChars });
  const skippedFrames = frames.filter((frame) => frame === undefined).length;
  return {
    title,
    source,
    format: 'markdown',
    ...page,
    totalChars: text.length,
    truncated: page.nextOffset !== undefined,
    ...(skippedFrames && { skippedFrames }),
  };
}

const contentRequest = ({ origin, embedded = false }) => ({ kind: 'read-content', origin, embedded });

async function readFrame({ browser, setTimer, clearTimer }, tabId, frame) {
  try {
    const read = browser.runInPage(tabId, frame.documentId, contentRequest({ origin: frame.origin, embedded: true }));
    const { tokens } = await withBrowserDeadline(read, 'The frame did not answer.', {
      milliseconds: frameReadMs,
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    });
    const text = renderMarkdown(tokens);
    return text && `---\n\nEmbedded frame: ${frame.url}\n\n${text}`;
  } catch {
    // The frame navigated, closed, refused the script or did not answer.
    return undefined;
  }
}
