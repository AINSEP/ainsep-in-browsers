import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { withBrowserDeadline } from '../browser-deadline.js';
import { encodedSize } from '../bounded-text.js';
import { activeFrame } from '../scoped-document.js';
import { safeUrl } from '../urls.js';
import { childTarget } from './scopes.js';
import { getShared } from './sessions.js';

// The companion repeats the reply as text and structured content in one 1 MiB MCP message.
const snapshotBudget = 256 * 1024;
// The frames one reply reads at once. The cursor continues with the rest.
const snapshotFrames = 50;
// A reference ends in a number of at most three digits, so one read of a frame cannot pass 999.
const mainElements = 500;
const childElements = 200;
// Page text beside the elements. A longer text is marked as cut, and browser_page_text pages through all of it.
const mainTextChars = 64_000;
const childTextChars = 8_000;
const textLimit = (frame) => (frame.frameId === 0 ? mainTextChars : childTextChars);
// One frame that is stalled or still loading must not hold up the outline of the rest of the page.
const frameReadMs = 10_000;

export async function snapshot(context, owner, { input }) {
  const { tabId, cursor } = input;
  const { tabs, newId } = context;
  const { state, url } = await getShared(context, owner, tabId);
  const read = cursor ? continuedRead(state, cursor) : await startRead(context, { state, url, input });
  const identity = { state, refs: read.refs };
  assertSnapshotCurrent(tabs, tabId, identity);
  const batch = read.queue.slice(0, snapshotFrames);
  const pages = await readFrames(context, batch, { tabId, read, identity });
  const { frames, rest, skipped } = packSnapshot(pages, batch, read);
  const queue = [...rest, ...read.queue.slice(snapshotFrames)];
  const nextCursor = queue.length ? `${newId()}:1` : undefined;
  const skippedFrames = read.skipped + skipped;
  state.snapshotRead = nextCursor && { ...read, token: nextCursor, queue, skipped: skippedFrames };
  if (state.highlight && !read.refs.has(state.highlight.ref)) await state.developer.features.disposer('highlight')?.();
  return { tabId, untrustedPageContent: true, frames, skippedFrames, ...(nextCursor && { nextCursor }) };
}

async function startRead({ browser, tabs }, { state, url, input: { tabId, includeText = false } }) {
  const refs = new Map([...state.refs].filter(([, entry]) => entry.stable));
  state.refs = refs;
  const candidates = (await browser.frames(tabId)) ?? [];
  const { main, children } = selectSnapshotFrames(candidates, url);
  assertSnapshotCurrent(tabs, tabId, { state, refs });
  const queue = [main, ...children].map((frame) => ({ frame }));
  return { refs, includeText, queue, skipped: candidates.length - queue.length };
}

function continuedRead(state, cursor) {
  const read = state.snapshotRead;
  if (!read || read.token !== cursor || read.refs !== state.refs)
    throw new Error('This snapshot expired. Take a new snapshot without a cursor.');
  return { ...read, continued: true };
}

async function readFrames(context, batch, { tabId, read, identity }) {
  const outline = ({ frame, offset = 0, sent }) =>
    context.browser.runInPage(tabId, frame.documentId, {
      kind: 'snapshot',
      origin: frame.origin,
      snapshotId: context.newId(),
      includeText: read.includeText && !sent,
      maxElements: frame.frameId === 0 ? mainElements : childElements,
      // One character past the limit shows that the text was cut.
      textChars: textLimit(frame) + 1,
      // The page keeps the references of the earlier replies when it is given an offset.
      ...(read.continued && { offset }),
    });
  const [first, ...others] = batch;
  const head = first.frame.frameId === 0 ? [await outline(first)] : [];
  assertSnapshotCurrent(context.tabs, tabId, identity);
  const children = head.length ? others : batch;
  const tail = await Promise.all(children.map((entry) => readSnapshotChild(context, entry, outline)));
  const active = await context.browser.frames(tabId);
  assertSnapshotCurrent(context.tabs, tabId, identity);
  return [
    ...head,
    ...tail.map((page, index) => {
      const { frameId, documentId } = children[index].frame;
      return activeFrame(active, frameId)?.documentId === documentId ? page : undefined;
    }),
  ];
}

async function readSnapshotChild({ browser, setTimer, clearTimer }, entry, outline) {
  const { frame, sent } = entry;
  try {
    if (!(await browser.hasAccess(new URL(frame.site)))) return undefined;
    const read = await withBrowserDeadline(outline(entry), 'The frame did not answer.', {
      milliseconds: frameReadMs,
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    });
    // Tracking frames and empty adverts would otherwise crowd out a frame with a form.
    return !sent && frame.embedded && !read.elements.length && !read.text ? undefined : read;
  } catch {
    // The frame navigated, closed, refused the script or did not answer, so the reply counts it as skipped.
    return undefined;
  }
}

function assertSnapshotCurrent(tabs, tabId, { state, refs }) {
  if (tabs.get(tabId) !== state || state.refs !== refs)
    throw new BrowserToolError('The page changed during the snapshot.', toolFailures.navigation);
}

function selectSnapshotFrames(candidates, url) {
  const main = candidates.find(
    (frame) => frame.frameId === 0 && frame.documentLifecycle === 'active' && frame.documentId,
  );
  if (!main || new URL(main.url).href !== url.href)
    throw new BrowserToolError('The page is still changing. Try a new snapshot.', toolFailures.navigation);
  const root = { ...main, origin: url.origin, site: url.origin, embedded: false };
  const children = candidates
    .filter((frame) => frame !== main)
    .map((frame) => childTarget(candidates, frame, root))
    .filter(Boolean);
  // The page's own frames come first when one reply cannot hold them all.
  const foreign = ({ site }) => Number(site !== url.origin);
  children.sort((a, b) => foreign(a) - foreign(b));
  return { main: root, children };
}

function packSnapshot(reads, batch, { includeText, refs }) {
  const page = { remaining: snapshotBudget, frames: [], elements: 0 };
  const rest = [];
  let skipped = 0;
  for (const [index, read] of reads.entries()) {
    if (!read) skipped += 1;
    else {
      const left = packSnapshotFrame(page, read, { ...batch[index], includeText, refs });
      if (left) rest.push(left);
    }
  }
  return { frames: page.frames, rest, skipped };
}

// Adds what fits of one frame and returns what is left of it for the next reply.
function packSnapshotFrame(page, read, { frame, offset = 0, optionFrom: from = 0, sent = false, includeText, refs }) {
  const result = {
    frameId: frame.frameId,
    url: safeUrl(frame.url),
    title: read.title,
    elements: [],
    omitted: read.omitted,
  };
  if (includeText && !sent) Object.assign(result, frameText(frame, read.text));
  const size = encodedSize(result) + 1;
  if (size > page.remaining && page.frames.length) return { frame, offset, sent };
  page.remaining -= size;
  page.frames.push(result);
  const { taken, optionFrom } = packElements(page, read.elements, { frame, refs, result, optionFrom: from });
  result.omitted = read.omitted || taken < read.elements.length;
  return result.omitted ? { frame, offset: offset + taken, optionFrom, sent: true } : undefined;
}

function frameText(frame, text) {
  const limit = textLimit(frame);
  return { text: text.slice(0, limit), ...(text.length > limit && { textTruncated: true }) };
}

// Adds elements until the reply is full. A long dropdown that is cut stays first for the next reply.
function packElements(page, elements, { frame, refs, result, optionFrom }) {
  let taken = 0;
  for (const found of elements) {
    const { element, next } = optionPage(found, taken ? 0 : optionFrom, snapshotBudget / 2);
    const size = encodedSize(element) + 1;
    // Every reply takes at least one element, so the cursor always moves forward.
    if (size > page.remaining && page.elements) return { taken, optionFrom: taken ? 0 : optionFrom };
    page.remaining -= size;
    page.elements += 1;
    refs.set(element.ref, {
      documentId: frame.documentId,
      frameId: frame.frameId,
      origin: frame.origin,
      site: frame.site,
      embedded: frame.embedded,
      label: element.label,
    });
    result.elements.push(element);
    if (next) return { taken, optionFrom: next };
    taken += 1;
  }
  return { taken, optionFrom: 0 };
}

// A dropdown with thousands of choices would not fit in one reply, so it is read in parts of half a reply.
/** @returns {{element: any, next?: number}} */
function optionPage(element, from, bytes) {
  if (!element.options) return { element };
  let count = element.options.length - from;
  const part = () => ({
    ...element,
    options: element.options.slice(from, from + count),
    ...(from > 0 && { optionsFrom: from }),
    ...(from + count < element.options.length && { moreOptions: element.options.length - from - count }),
  });
  let fitted = part();
  while (count > 1 && encodedSize(fitted) > bytes) {
    count = Math.floor(count / 2);
    fitted = part();
  }
  return { element: fitted, ...(fitted.moreOptions && { next: from + count }) };
}
