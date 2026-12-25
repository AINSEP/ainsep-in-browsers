import { childTarget } from './controller/index.js';
import { safeUrl, webUrl } from './urls.js';

async function targetsFor(browser, { id, url }, request) {
  if (!webUrl(url)) throw new Error('pageSendUnavailable');
  const frames = (await browser.frames(id)) ?? [];
  const main = frames.find(
    ({ frameId, documentLifecycle, url: href }) => frameId === 0 && documentLifecycle === 'active' && href === url,
  );
  if (!main?.documentId) throw new Error('pageSendUnavailable');
  const targets = frames.flatMap((frame) => {
    if (request.frameId !== undefined && request.frameId !== frame.frameId) return [];
    if (frame.documentLifecycle !== 'active' || (request.href && frame.url !== request.href)) return [];
    const target = childTarget(frames, frame, { ...main, origin: new URL(url).origin });
    return target ? [target] : [];
  });
  return { documentId: main.documentId, targets };
}

async function sameDocument(browser, tabId, { documentId, target }) {
  const frames = (await browser.frames(tabId)) ?? [];
  const active = (id) => frames.some((frame) => frame.documentId === id && frame.documentLifecycle === 'active');
  return active(documentId) && active(target.documentId);
}

function selectionRank(result) {
  // A frame reports focus for its ancestors too, so one whose child has focus is never the selection the user meant.
  if (result.childFocused) return 0;
  return result.focused ? 2 : 1;
}

async function readPageContent(browser, tabId, { targets, mode }) {
  const kind = mode === 'selection' ? 'share-selection' : 'share-context-element';
  const results = await browser.runInFrames(tabId, targets, { kind });
  const matching = targets.flatMap((target) => {
    const result = results.find(({ documentId }) => documentId === target.documentId)?.result;
    return result?.text ? [{ result, target }] : [];
  });
  return matching.sort((a, b) => selectionRank(b.result) - selectionRank(a.result))[0];
}

function readPickedFrame(browser, { tabId, pickerId }, target) {
  return browser
    .runInPage(tabId, target.documentId, { kind: 'share-pick-start', pickerId, origin: target.origin })
    .then((result) => {
      if (result.closed) throw new Error('pageSendUnavailable');
      return { target, result };
    });
}

async function clearPicker(browser, { tabId, pickerId, targets }) {
  await Promise.allSettled(
    targets.map(({ documentId, origin }) =>
      browser.runInPage(tabId, documentId, { kind: 'share-pick-stop', pickerId, origin }),
    ),
  );
}

async function selectElement({ browser, pickers }, operation) {
  const { tabId, windowId, targets, owner, signal } = operation;
  const previous = pickers.get(tabId);
  previous?.abort.abort();
  const abort = new AbortController();
  const active = { owner, windowId, abort };
  pickers.set(tabId, active);
  const stopped = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  const { promise, resolve } = /** @type {PromiseWithResolvers<null>} */ (Promise.withResolvers());
  const cancel = () => resolve(null);
  if (stopped.aborted) cancel();
  stopped.addEventListener('abort', cancel, { once: true });
  try {
    if (stopped.aborted) return null;
    return await Promise.race([
      promise,
      Promise.any(targets.map((target) => readPickedFrame(browser, operation, target))),
    ]);
  } catch {
    throw new Error('pageSendUnavailable');
  } finally {
    stopped.removeEventListener('abort', cancel);
    if (pickers.get(tabId) === active) pickers.delete(tabId);
    await clearPicker(browser, operation);
  }
}

function pageEntry(controller, owner, { kind, tab, target, result }) {
  const entry = {
    kind,
    tabId: tab.id,
    windowId: tab.windowId,
    url: safeUrl(target.url) || null,
    frameId: target.frameId,
    text: result.text,
  };
  if (!result.element) return entry;
  const ref = controller.shareReference(owner, { tabId: tab.id, documentId: target.documentId, refs: result.refs });
  return { ...entry, element: { ...result.element, ...(ref && { ref }) } };
}

function cancelOwner(pickers, owner) {
  for (const picker of pickers.values()) {
    if (owner === undefined || picker.owner === owner) picker.abort.abort();
  }
}

function assertRecipient(controller, owner) {
  if (!controller.stateFor().agents.some(({ id }) => id === owner)) throw new Error('pageSendNoAgent');
}

function pictureText(masked, reason) {
  if (masked) return 'The user sent a masked picture of the visible page.';
  if (reason === 'fileAccess')
    return 'The user sent a picture of a file page. The extension is not allowed to access file pages, so the image is unmasked.';
  return 'The user sent a picture of a page the extension cannot run scripts on, so the image is unmasked.';
}

async function sendPicture({ controller, agentChat, pictures }, tab, { owner, signal }) {
  const abort = new AbortController();
  pictures.set(abort, { tab, owner });
  const active = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  try {
    const { image, masked, reason } = await controller.capturePagePicture(tab, active);
    active.throwIfAborted();
    assertRecipient(controller, owner);
    const file = controller.retainPagePicture(owner, { tabId: tab.id, image });
    return agentChat.sendPage(owner, {
      kind: 'picture',
      tabId: tab.id,
      windowId: tab.windowId,
      url: safeUrl(tab.url) || null,
      file,
      masked,
      text: pictureText(masked, reason),
    });
  } finally {
    pictures.delete(abort);
  }
}

function abortPictures(pictures, matches, key) {
  for (const [abort, picture] of pictures) if (matches(picture)) abort.abort(new Error(key));
}

// A picker on a tab the user has left cannot be answered there.
function cancelOtherTabs(pickers, { tabId, windowId }) {
  for (const [id, picker] of pickers) if (picker.windowId === windowId && id !== tabId) picker.abort.abort();
}

async function readSharedPage({ browser, pickers, newId }, tab, request) {
  const { mode, owner, signal } = request;
  const { targets, documentId } = await targetsFor(browser, tab, request);
  if (!targets.length) throw new Error('pageSendUnavailable');
  const found =
    mode === 'pick'
      ? await selectElement(
          { browser, pickers },
          { tabId: tab.id, windowId: tab.windowId, targets, owner, signal, pickerId: newId() },
        )
      : await readPageContent(browser, tab.id, { targets, mode });
  if (found === null || found?.result.cancelled) return null;
  if (!found?.result.text) throw new Error(mode === 'selection' ? 'pageSendNoSelection' : 'pageSendUnavailable');
  const { target, result } = found;
  if (!(await sameDocument(browser, tab.id, { documentId, target }))) throw new Error('pageSendUnavailable');
  return { kind: mode === 'selection' ? mode : 'element', tab, target, result };
}

export function createPageSharing(ports, { newId }) {
  const { browser, controller, agentChat, notify } = ports;
  const pickers = new Map();
  const pictures = new Map();
  const notices = new Map();

  async function send(request) {
    const { owner, mode, windowId, signal } = request;
    assertRecipient(controller, owner);
    const tab = request.tab ?? (await browser.activeTab(windowId));
    if (!tab) throw new Error('pageSendUnavailable');
    if (mode === 'picture') return sendPicture({ controller, agentChat, pictures }, tab, { owner, signal });
    const found = await readSharedPage({ browser, pickers, newId }, tab, request);
    if (!found) return null;
    assertRecipient(controller, owner);
    return agentChat.sendPage(owner, pageEntry(controller, owner, found));
  }

  return {
    send,
    cancelTab(tabId) {
      pickers.get(tabId)?.abort.abort();
      abortPictures(pictures, ({ tab }) => tab.id === tabId, 'activeTabChanged');
    },
    switchTab({ tabId, windowId }) {
      cancelOtherTabs(pickers, { tabId, windowId });
      abortPictures(pictures, ({ tab }) => tab.windowId === windowId && tab.id !== tabId, 'activeTabChanged');
    },
    disconnect(owner) {
      cancelOwner(pickers, owner);
      abortPictures(pictures, (entry) => entry.owner === owner, 'pageSendNoAgent');
    },
    stop() {
      cancelOwner(pickers, undefined);
      abortPictures(pictures, () => true, 'pagePictureUnavailable');
    },
    notice(windowId, key) {
      notices.set(windowId, key);
      notify();
    },
    takeNotice(windowId) {
      const value = notices.get(windowId);
      notices.delete(windowId);
      return value;
    },
  };
}
