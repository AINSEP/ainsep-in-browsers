import { BrowserToolError, staleRefError, toolFailures } from '../../protocol/errors.js';
import { withPageOverlaysHidden } from './agent-glow.js';
import { frameChain } from '../frame-chain.js';
import { frameSite } from '../frame-site.js';
import { getShared, TabReleasedError } from './sessions.js';
import { siteOf } from '../urls.js';

export function assertNoObservedDialog(dialogs, tabId) {
  if (dialogs?.observed(tabId)) throw new Error('Handle the Chrome dialog before using other tools in this tab.');
}

// Lists a document with its parents up to the main document, each with the web page behind it.
function siteChain(frames, documentId) {
  const chain = frameChain(frames, documentId);
  return chain.map((frame, index) => ({ documentId: frame.documentId, ...frameSite(chain.slice(index)) }));
}

/**
 * Describes a frame inside the main document, or returns undefined when no web page is behind it. Frames follow the
 * tab share: the agent may use every active document the browser lets the extension reach.
 */
export function childTarget(frames, { frameId, documentId }, main) {
  const chain = siteChain(frames, documentId);
  if (!documentId || !chain[0]?.site || chain.at(-1).documentId !== main.documentId) return undefined;
  const { site, origin, url } = chain[0];
  // A sandboxed blank frame looks like any other from outside, so every blank frame is treated as closed to its parent.
  const embedded = chain.some((frame) => frame.blank || frame.site !== chain.at(-1).site);
  return { documentId, frameId, origin, site, url, embedded };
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
  return {
    tabId,
    origin: url.origin,
    site: siteOf(url),
    href: url.href,
    documentId,
    documentSignal,
    pageSignal,
    check,
    references,
    features: state.developer.features,
    grantSignal: state.developer.lifetime.signal,
  };
}

export async function referenceScope(context, owner, { tabId, ref }) {
  const main = await documentScope(context, owner, tabId);
  const entry = main.references().get(ref);
  if (!entry) throw staleRefError();
  const scope =
    entry.frameId === 0
      ? main
      : await frameScope(context, owner, {
          tabId,
          target: entry,
          preparedScope: main,
        });
  await scope.check();
  return { main, entry, scope };
}

/**
 * @typedef {{frameId?: number, documentId?: string, origin?: string, site?: string, embedded?: boolean}} FrameTarget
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
  const { documentId, frameId } = found;
  const { origin, site, embedded } = childTarget(frames, found, scope) ?? {};
  async function check(forPointer = false) {
    await scope.check();
    const current = (await browser.frames(tabId)) ?? [];
    const chain = siteChain(current, documentId);
    if (chain.at(-1)?.documentId !== scope.documentId || chain[0].site !== site)
      throw new BrowserToolError('The embedded document changed.', toolFailures.navigation);
    await assertFrameAccess(browser, forPointer ? chain : chain.slice(0, 1));
    await scope.check();
    return chain;
  }
  await check();
  return { tabId, documentId, frameId, origin, site, embedded, check };
}

async function assertFrameAccess(browser, frames) {
  for (const { site } of frames) {
    if (!site || !(await browser.hasAccess(new URL(site))))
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
      origin: child.origin,
    });
    point = await browser.frameGeometry(scope.tabId, parent.documentId, {
      kind: 'owner-point',
      origin: parent.origin,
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
      origin: child.origin,
    });
    const owner = await browser.frameGeometry(scope.tabId, parent.documentId, {
      kind: 'owner-origin',
      origin: parent.origin,
      index: childIndex,
    });
    origin = { x: origin.x + owner.x, y: origin.y + owner.y };
  }
  await scope.check();
  return origin;
}

export async function grantScope(context, owner, tabId) {
  const { state } = await getShared(context, owner, tabId);
  const { generation, lifetime, features } = state.developer;
  const { signal } = lifetime;
  signal.throwIfAborted();
  return {
    tabId,
    generation,
    signal,
    features,
    async check() {
      signal.throwIfAborted();
      const current = await getShared(context, owner, tabId);
      signal.throwIfAborted();
      return current;
    },
  };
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
  return { ...scope, grant: state, capture: (run) => withPageOverlaysHidden(context, tabId, run) };
}

// Lists the main document and every frame the browser lets the extension reach.
export async function observationTargets(browser, main) {
  const frames = (await browser.frames(main.tabId)) ?? [];
  const { documentId, origin, href: url } = main;
  const root = { documentId, frameId: 0, origin, site: main.site, url, embedded: false };
  const targets = [root];
  for (const frame of frames) {
    const target = frame.frameId === 0 ? undefined : childTarget(frames, frame, main);
    if (target && (await browser.hasAccess(new URL(target.site)))) targets.push(target);
  }
  return targets;
}
