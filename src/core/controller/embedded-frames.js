// A page cannot look into a frame of another site, or map a point into a transformed one. These helpers repeat its
// check inside that frame, so secret fields and pay buttons are treated the same there as anywhere else.
import { confirmAction } from './approvals.js';
import { childTarget } from './scopes.js';

// Chrome reports at most ten frames in a chain, so a page cannot keep the walk going.
const frameDepth = 10;
/** @typedef {{frameId: number, documentId?: string, origin?: string}} FrameTarget */
const uncheckedFrame = 'Click inside an embedded payment frame that AINSEP could not check';

async function indexInParent(browser, tabId, { documentId, origin }) {
  try {
    return (await browser.frameGeometry(tabId, documentId, { kind: 'parent-index', origin })).index;
  } catch {
    // A frame that moved or closed is not the one being looked for.
    return undefined;
  }
}

async function childAt({ browser, frames, main }, parent, index) {
  const children = frames.filter(
    (frame) => frame.parentFrameId === parent.frameId && frame.documentLifecycle === 'active',
  );
  for (const frame of children) {
    const child = childTarget(frames, frame, main);
    if (child && (await indexInParent(browser, main.tabId, child)) === index) return child;
  }
  return undefined;
}

async function descend(tree, parent, path) {
  let current = parent;
  for (const index of path) {
    current = await childAt(tree, current, index);
    if (!current) break;
  }
  return current;
}

async function probeInside({ browser, main }, /** @type {FrameTarget} */ { documentId, origin }, operation) {
  try {
    return await browser.runInPage(main.tabId, documentId, { ...operation, origin });
  } catch (error) {
    // A refusal, a declined card or a cancellation is the answer. Anything else means the frame was not looked into.
    if (['PageOperationError', 'AbortError'].includes(error.name)) throw error;
    return undefined;
  }
}

/**
 * Follows a page answer into the frames it names, running `operation` in each. Answers the innermost result, or
 * undefined when a frame on the way cannot be reached. `from` is the document that gave the first answer.
 */
export async function inEmbeddedFrames(browser, main, { found, from = 0, operation }) {
  if (!found.frame) return found;
  const tree = { browser, main, frames: await browser.frames(main.tabId) };
  /** @type {FrameTarget} */
  let parent = { frameId: from };
  let result = found;
  for (let depth = 0; result?.frame && depth < frameDepth; depth++) {
    const { path } = result.frame;
    // Built first, so the caller hears about every frame on the way, including one that cannot be reached.
    const next = operation(result.frame);
    parent = path ? await descend(tree, parent, path) : undefined;
    result = parent && (await probeInside(tree, parent, next));
  }
  return result?.frame ? undefined : result;
}

const pageTarget = (found) => {
  const target = { ...found };
  delete target.frame;
  return target;
};

/**
 * Wraps a point check for one tool action. When a click lands in a frame the page could not look into, the point is
 * checked inside it, where a pay button raises its card. A frame the extension cannot reach raises a card only when
 * its label or address says it takes a payment.
 */
export function pointThroughFrames(context, { owner, scope, signal, clicks }, probe) {
  const { tabId, origin } = scope;
  // The unreachable frames already approved. A drag that ends in another frame is checked and asked about again.
  const accepted = new Set();

  async function inspect(found, point) {
    let pays = false;
    const operation = (frame) => {
      pays ||= frame.pays === true;
      // A click types and reads nothing, so a secret field in the frame is not a reason to refuse it.
      return { kind: 'coordinate-point', point: frame.point, framed: true };
    };
    if ((await inEmbeddedFrames(context.browser, scope, { found, operation })) || !pays) return;
    const frame = JSON.stringify(found.frame.path ?? point);
    if (accepted.has(frame)) return;
    await confirmAction(context, { owner, tabId, origin, description: uncheckedFrame, signal });
    accepted.add(frame);
  }

  return async function resolve(point) {
    const found = await probe(point);
    if (!found?.frame) return found;
    if (!clicks) return pageTarget(found);
    await inspect(found, point);
    // A card may have waited long enough for the screen to change, so the page is read again.
    return pageTarget(await probe(point));
  };
}
