import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { withAgentGlowHidden } from './agent-glow.js';
import { frameChain } from '../frame-chain.js';
import { webUrl } from '../urls.js';
import { getShared, record, requireSharedTab, TabReleasedError } from './sessions.js';

export function assertNoObservedDialog(dialogs, tabId) {
  if (dialogs?.observed(tabId)) throw new Error('Handle the Chrome dialog before using other tools in this tab.');
}

export function allowedFrame(state, frame, root) {
  const origin = webUrl(frame.url)?.origin;
  if (!origin || frame.documentLifecycle !== 'active') return false;
  if (origin === state.origin) return true;
  const grant = state.embeds.get(frame.documentId);
  return grant?.rootDocumentId === root.documentId && grant.origin === origin && grant.frameId === frame.frameId;
}

export async function embeddedFrames(context, tabId) {
  const { tabs, browser } = context;
  const state = tabs.get(tabId);
  if (!state) return [];
  const { documentId: rootId } = await documentScope(context, state.owner, tabId);
  const frames = (await browser.frames(tabId)) ?? [];
  const root = frames.find((frame) => frame.frameId === 0 && frame.documentId === rootId);
  if (!root || tabs.get(tabId) !== state) return [];
  return frames
    .filter((frame) => frame.documentId && frame.frameId !== 0 && frame.documentLifecycle === 'active')
    .map((frame) => ({
      documentId: frame.documentId,
      frameId: frame.frameId,
      rootDocumentId: rootId,
      origin: webUrl(frame.url)?.origin,
      shared: Boolean(allowedFrame(state, frame, root)),
    }))
    .filter(({ origin }) => origin && origin !== state.origin);
}

export async function shareEmbedded(context, { tabId, owner, rootDocumentId, documentId, origin, enabled }) {
  const { tabs, browser, clients } = context;
  const state = requireSharedTab(context, owner, tabId);
  if (!enabled) return releaseEmbedded(context, state, { documentId, rootDocumentId, origin });
  const { documentId: rootId } = await documentScope(context, owner, tabId);
  if (rootId !== rootDocumentId) throw new Error('The main page changed. Choose the frame again.');
  const revision = state.framesRevision;
  const frames = (await browser.frames(tabId)) ?? [];
  const chain = frameChain(frames, documentId);
  const target = embeddedGrantTarget(chain, state, { rootDocumentId, origin });
  if (!target || !(await browser.hasAccess(target.url)))
    throw new Error('The embedded frame changed or site access was declined.');
  if (context.paused || tabs.get(tabId) !== state || revision !== state.framesRevision)
    throw new Error('The page or session changed before sharing the frame.');
  state.embeds.set(documentId, { rootDocumentId, origin, frameId: target.leaf.frameId });
  state.refs = new Map();
  record(context, `Shared the embedded frame from ${origin} with ${clients.get(state.owner)}.`);
}

export function shareEmbeddedFromPanel(context, request, { owner, documentId }) {
  const state = context.tabs.get(request.tabId);
  // The authenticated sidebar manages agent shares in its active tab and shares made by its own document.
  const canManage =
    context.clients.has(owner) && (state?.agent || (documentId && state?.panelDocumentId === documentId));
  return shareEmbedded(context, { ...request, owner: canManage ? state.owner : owner });
}

function releaseEmbedded(context, state, { documentId, rootDocumentId, origin }) {
  const grant = state.embeds.get(documentId);
  if (!grant || grant.rootDocumentId !== rootDocumentId || grant.origin !== origin) return;
  state.embeds.delete(documentId);
  state.refs = new Map();
  record(context, `Released the embedded frame from ${origin}.`);
}

function embeddedGrantTarget(chain, state, { rootDocumentId, origin }) {
  const leaf = chain[0];
  const root = chain.at(-1);
  const url = webUrl(leaf?.url);
  if (
    chain.length < 2 ||
    root.documentId !== rootDocumentId ||
    !url ||
    url.origin !== origin ||
    origin === state.origin
  )
    return undefined;
  return { leaf, url };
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
  return { tabId, origin: url.origin, href: url.href, documentId: frame.documentId, documentSignal, check, references };
}

/**
 * @typedef {{frameId?: number, documentId?: string, origin?: string, embedded?: boolean, observe?: boolean}} FrameTarget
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
  const { tabs, browser } = context;
  const scope = preparedScope ?? (await documentScope(context, owner, tabId));
  const state = tabs.get(tabId);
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
    const { root, leaf } = currentFrameChain(chain, state, {
      documentId: scope.documentId,
      origin,
      observe: target.observe,
    });
    for (const frame of forPointer ? chain : [leaf]) {
      const url = webUrl(frame.url);
      if ((!target.observe && !allowedFrame(state, frame, root)) || !url || !(await browser.hasAccess(url))) {
        throw new Error('Share the embedded document and its parent frames before interacting.');
      }
    }
    await scope.check();
    return chain;
  }
  await check();
  return { tabId, documentId, origin, check };
}

function currentFrameChain(chain, state, { documentId, origin, observe }) {
  const root = chain.at(-1);
  const leaf = chain[0];
  if (root?.documentId !== documentId || webUrl(leaf?.url)?.origin !== origin)
    throw new BrowserToolError('The embedded document changed.', toolFailures.navigation);
  if (!observe && !allowedFrame(state, leaf, root)) throw new Error('The embedded document access was released.');
  return { root, leaf };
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

// A read-only counterpart of mapPoint for observation boxes, which need no interaction grant.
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

// Read access follows browser host permissions while embedded writes use their existing grants.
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
