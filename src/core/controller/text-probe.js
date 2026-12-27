import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { frameChain } from '../frame-chain.js';
import { frameSite } from '../frame-site.js';

// One frame that is stalled or still loading must not hold up the answer from the rest of the page.
const frameProbeMs = 10_000;

// Looks for literal text in the main document, then in every frame the browser lets the extension read.
export async function probePageText(context, main, { query, signal = undefined }) {
  const operation = { kind: 'wait-probe', query };
  await main.check();
  signal?.throwIfAborted();
  const own = await context.browser.runInPage(main.tabId, main.documentId, { ...operation, origin: main.origin });
  signal?.throwIfAborted();
  await main.check();
  if (own.matched) return own;
  const probes = new Map();
  await Promise.all(
    (await childFrames(context, main)).map(async (frame) => {
      signal?.throwIfAborted();
      probes.set(frame.documentId, await probeFrame(context, main.tabId, { frame, operation, signal }));
    }),
  );
  // List the frames again so that one added or replaced during the search counts as unread.
  signal?.throwIfAborted();
  const current = await childFrames(context, main);
  await main.check();
  const results = current.map(({ documentId }) => probes.get(documentId));
  return {
    matched: results.some((result) => result?.matched),
    omitted: [own, ...results].some((result) => result?.omitted),
    unreadFrames: current.filter((_, index) => !results[index]).map(({ frameId }) => frameId),
  };
}

// Text is absent only when every frame was read to its end.
export function textIsAbsent({ matched, omitted, unreadFrames = [] }) {
  return !matched && !omitted && !unreadFrames.length;
}

export function unreadReceipt({ matched, unreadFrames = [] }) {
  return !matched && unreadFrames.length ? { unreadFrames } : {};
}

async function childFrames({ browser }, main) {
  const frames = (await browser.frames(main.tabId)) ?? [];
  if (!frames.some(({ frameId, documentId }) => frameId === 0 && documentId === main.documentId))
    throw new BrowserToolError('The main document changed during the search.', toolFailures.navigation);
  return Promise.all(
    frames
      .filter(({ frameId, documentLifecycle }) => frameId !== 0 && documentLifecycle === 'active')
      .map(async ({ frameId, documentId }) => ({
        frameId,
        documentId,
        origin: await readableOrigin(browser, frameChain(frames, documentId)),
      })),
  );
}

async function readableOrigin(browser, chain) {
  const source = frameSite(chain);
  return source && (await browser.hasAccess(new URL(source.site))) ? source.origin : undefined;
}

async function probeFrame({ browser, setTimer, clearTimer }, tabId, { frame, operation, signal }) {
  if (!frame.origin) return undefined;
  const { promise: expired, resolve } = Promise.withResolvers();
  const timer = setTimer(resolve, frameProbeMs);
  const abort = () => resolve(undefined);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const request = { ...operation, origin: frame.origin, embedded: true };
    return await Promise.race([browser.runInPage(tabId, frame.documentId, request), expired]);
  } catch {
    // The frame navigated, closed or refused the script, so the caller reports it as unread.
    return undefined;
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimer(timer);
  }
}
