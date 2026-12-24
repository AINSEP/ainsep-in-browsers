import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { withAgentGlowHidden } from './agent-glow.js';
import { frameChain } from '../frame-chain.js';
import { webUrl } from '../urls.js';
import { getShared, TabReleasedError } from './sessions.js';

export function assertNoObservedDialog(dialogs, tabId) {
  if (dialogs?.observed(tabId)) throw new Error('Handle the Chrome dialog before using other tools in this tab.');
}

// Frames follow the tab share: the agent may use every active web document the browser lets the extension reach.
export function allowedFrame(frame) {
  return frame.documentLifecycle === 'active' && Boolean(webUrl(frame.url));
}

export async function documentScope(context, owner, tabId) {
  const { tabs, browser } = context;
  const { state, url } = await getShared(context, owner, tabId);
  const frames = await browser.frames(tabId);
  const frame = frames?.find(({ frameId, documentLifecycle }) => frameId === 0 && documentLifecycle === 'active');
  if (!frame?.documentId || frame.url !== url.href)
    throw new BrowserToolError('The page is still changing. Try again once it loads.', toolFailures.navigation);
  const refs = state.refs;
  const documentSignal = state.documentAbort.signal;
  const pageSignal = state.pageAbort.signal;
  async function check() {
    const current = await getShared(context, owner, tabId);
    const frames = await browser.frames(tabId);
    const sameDocument = frames?.some(
      (entry) =>
        entry.frameId === 0 &&
        entry.documentId === frame.documentId &&
        entry.documentLifecycle === 'active' &&
        entry.url === current.url.href,
    );
    if (
      !sameDocument ||
      tabs.get(tabId) !== state ||
      state !== current.state ||
      state.refs !== refs ||
      current.url.href !== url.href
    ) {
      throw new BrowserToolError('The page or session changed.', toolFailures.navigation);
    }
  }
  function references() {
    // Callers may resume after a release or replacement even though scope validation succeeded.
    if (tabs.get(tabId) !== state) throw new TabReleasedError();
    return state.refs;
  }
  await check();
  const { documentId } = frame;
  return { tabId, origin: url.origin, href: url.href, documentId, documentSignal, pageSignal, check, references };
}

/**
 * @typedef {{frameId?: number, documentId?: string, origin?: string, embedded?: boolean}} FrameTarget
 */
export async function frameScope(
  context,
  owner,
  /** @type {{tabId: number, target: FrameTarget, preparedScope?: Awaited<ReturnType<typeof documentScope>>}} */ {
    tabId,
    target,
    preparedScope,
  },
) {
  const { browser } = context;
  const scope = preparedScope ?? (await documentScope(context, owner, tabId));
  const frames = (await browser.frames(tabId)) ?? [];
  const found = frames.find(
    (frame) =>
      frame.documentLifecycle === 'active' &&
      (target.documentId ? frame.documentId === target.documentId : frame.frameId === target.frameId),
  );
  if (!found) throw new BrowserToolError('That embedded document is no longer active.', toolFailures.navigation);
  const { documentId } = found;
  const origin = webUrl(found.url)?.origin;
  async function check(forPointer = false) {
    await scope.check();
    const current = (await browser.frames(tabId)) ?? [];
    const chain = frameChain(current, documentId);
    if (chain.at(-1)?.documentId !== scope.documentId || webUrl(chain[0]?.url)?.origin !== origin)
      throw new BrowserToolError('The embedded document changed.', toolFailures.navigation);
    await assertFrameAccess(browser, forPointer ? chain : chain.slice(0, 1));
    await scope.check();
    return chain;
  }
  await check();
  return { tabId, documentId, origin, check };
}

async function assertFrameAccess(browser, frames) {
  for (const frame of frames) {
    const url = webUrl(frame.url);
    if (!url || !(await browser.hasAccess(url)))
      throw new Error('The browser does not let AINSEP use this embedded document or its parent frames.');
  }
}

export async function mapPoint(context, scope, localPoint) {
  const { browser } = context;
  const chain = await scope.check(true);
  let point = localPoint;
  for (let index = 0; index + 1 < chain.length; index++) {
    const child = chain[index];
    const parent = chain[index + 1];
    const { index: childIndex } = await browser.frameGeometry(scope.tabId, child.documentId, {
      kind: 'parent-index',
      origin: webUrl(child.url).origin,
    });
    point = await browser.frameGeometry(scope.tabId, parent.documentId, {
      kind: 'owner-point',
      origin: webUrl(parent.url).origin,
      index: childIndex,
      point,
    });
  }
  await scope.check(true);
  return point;
}

// A counterpart of mapPoint for observation boxes, which may lie outside the visible part of their frame.
export async function mapObservationOrigin(context, scope) {
  const { browser } = context;
  const chain = await scope.check();
  if (!chain) return { x: 0, y: 0 };
  let origin = { x: 0, y: 0 };
  for (let index = 0; index + 1 < chain.length; index++) {
    const child = chain[index];
    const parent = chain[index + 1];
    const { index: childIndex } = await browser.frameGeometry(scope.tabId, child.documentId, {
      kind: 'parent-index',
      origin: webUrl(child.url).origin,
    });
    const owner = await browser.frameGeometry(scope.tabId, parent.documentId, {
      kind: 'owner-origin',
      origin: webUrl(parent.url).origin,
      index: childIndex,
    });
    origin = { x: origin.x + owner.x, y: origin.y + owner.y };
  }
  await scope.check();
  return origin;
}

export async function visualScope(context, tabId, owner) {
  const { tabs, browser } = context;
  const state = tabs.get(tabId);
  if (!state) throw new Error('Share this tab before recording.');
  if (owner && state.owner !== owner) throw new Error('This tab is not shared with your session.');
  if (state.handoff) throw new Error('Recording pauses while the user has control.');
  const scope = await documentScope(context, state.owner, tabId);
  // A new snapshot replaces element references without changing the recorded document.
  scope.check = async () => {
    const current = await getShared(context, state.owner, tabId);
    const frames = await browser.frames(tabId);
    const samePage = frames?.some(
      (frame) =>
        frame.frameId === 0 &&
        frame.documentLifecycle === 'active' &&
        frame.documentId === scope.documentId &&
        frame.url === current.url.href,
    );
    if (
      state.handoff ||
      state !== current.state ||
      tabs.get(tabId) !== state ||
      current.url.href !== scope.href ||
      !samePage
    )
      throw new Error('The recorded tab navigated or was released.');
  };
  return { ...scope, grant: state, capture: (run) => withAgentGlowHidden(context, tabId, run) };
}

// Lists the main document and every frame the browser lets the extension reach.
export async function observationTargets(browser, main) {
  const frames = (await browser.frames(main.tabId)) ?? [];
  const root = { documentId: main.documentId, frameId: 0, origin: main.origin, url: main.href, embedded: false };
  const targets = [root];
  for (const frame of frames) {
    if (frame.frameId === 0 || !frame.documentId) continue;
    const chain = frameChain(frames, frame.documentId);
    const url = webUrl(frame.url);
    if (chain.at(-1)?.documentId !== root.documentId || !url || !(await browser.hasAccess(url))) continue;
    const embedded = chain.some((ancestor) => webUrl(ancestor.url)?.origin !== main.origin);
    targets.push({ documentId: frame.documentId, frameId: frame.frameId, origin: url.origin, url: url.href, embedded });
  }
  return targets;
}
