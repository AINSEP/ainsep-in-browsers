import { inflate } from './inflate.js';
import { observeNetwork } from './network.js';
import { createTabActions } from './tabs.js';
import { operateOnDocument } from '../core/page/page.js';
import { stageFilePiece } from '../core/page/file-pieces.js';
import { evaluateElement } from './evaluate-element.js';
import { runDocumentOperation } from './document-operation.js';
import { pageEntry } from '../core/page/operations.js';
import { frameGeometry } from '../core/page/frame-geometry.js';
import { agentGlowCss, renderAgentGlow } from '../core/page/agent-glow.js';
import { BrowserToolError, toolFailures } from '../protocol/errors.js';
import { privateFetch } from './private-tabs.js';
import { permissionOrigin } from '../core/urls.js';

// One injected argument list holds at most 64 MiB, so larger files reach the document in pieces. A multiple of
// four keeps each base64 piece valid on its own.
const filePieceLength = 16 * 1024 * 1024;

async function runInPage(api, tabId, { documentId, operation }) {
  const inject = (func, argument) => injectDocument(api, tabId, { documentId, func, operation: argument });
  const files = operation.files ?? [];
  const length = files.reduce((total, { data }) => total + (data?.length ?? 0), 0);
  if (length <= filePieceLength) return inject(pageEntry(operation.kind), operation);
  for (const [index, { data }] of files.entries()) await stageFile(inject, index, data);
  const named = files.map(({ name, mimeType }) => ({ name, mimeType }));
  return inject(pageEntry(operation.kind), { ...operation, files: named });
}

async function stageFile(inject, index, data) {
  let piece = 0;
  // An empty file still stages one empty piece.
  do {
    const start = piece * filePieceLength;
    await inject(stageFilePiece, { index, piece, data: data.slice(start, start + filePieceLength) });
    piece++;
  } while (piece * filePieceLength < data.length);
}

export async function injectDocument(api, tabId, { documentId, func, operation, world = undefined }) {
  const [entry] = await api.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    func,
    args: [operation],
    ...(world && { world }),
  });
  if (!entry?.result || entry.documentId !== documentId)
    throw new BrowserToolError('The page changed. Take a fresh snapshot.', toolFailures.navigation);
  if (entry.result.error) {
    const error = new Error(entry.result.error);
    error.name = 'PageOperationError';
    throw error;
  }
  return entry.result;
}

async function runInFrames(api, tabId, { targets, operation }) {
  const documentIds = new Set(targets.map(({ documentId }) => documentId));
  if (!documentIds.size) return [];
  const origins = [...new Set(targets.map(({ origin }) => origin))];
  try {
    const entries = await api.scripting.executeScript({
      target: { tabId, documentIds: [...documentIds] },
      func: operateOnDocument,
      args: [{ ...operation, origins }],
    });
    return entries.filter(({ documentId }) => documentIds.has(documentId));
  } catch {
    // A document can disappear or lose permission while the others are still readable.
    return observeExactFrames(api, tabId, { targets, operation });
  }
}

async function observeExactFrames(api, tabId, { targets, operation }) {
  const settled = await Promise.allSettled(
    targets.map(async ({ documentId, origin }) => {
      const result = await injectDocument(api, tabId, {
        documentId,
        func: operateOnDocument,
        operation: { ...operation, origin },
      });
      return { documentId, result };
    }),
  );
  return settled.flatMap((entry) => (entry.status === 'fulfilled' ? [entry.value] : []));
}

// A maximized or full-screen window ignores a size, so the window returns to its normal state first.
async function resizeWindow(api, tabId, { width, height }) {
  const { windowId } = await api.tabs.get(tabId);
  try {
    await api.windows.update(windowId, { state: 'normal', width, height });
  } catch {
    throw new Error('The browser refused that window size. Choose a size that fits the screen.');
  }
  // The size update returns can be stale while a window leaves full screen, so read it back.
  const resized = await api.windows.get(windowId);
  return { width: resized.width, height: resized.height };
}

// A private tab keeps its own sign-ins, which the background page does not share.
async function fileRequest(api, tabId) {
  if (tabId === undefined || !(await api.tabs.get(tabId)).incognito) return fetch;
  return privateFetch(api, tabId);
}

// The extension reads the file with the sign-ins of the tab that shows it.
async function readFile(api, url, { maxBytes, accepts, signal, tabId }) {
  const request = await fileRequest(api, tabId);
  const response = await request(url, { credentials: 'include', cache: 'force-cache', signal });
  if (!response.ok || accepts.otherTypes.test(String(response.headers.get('content-type')))) {
    await response.body.cancel();
    throw new Error('The file could not be fetched.');
  }
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  async function readPast(limit) {
    while (size <= limit) {
      const { done, value } = await reader.read();
      if (done) return;
      parts.push(value);
      size += value.length;
    }
  }
  const joined = async () => new Uint8Array(await new Blob(parts).arrayBuffer());
  await readPast(accepts.startBytes);
  // A large file of another kind stops here.
  if (accepts.start(await joined())) await readPast(maxBytes);
  await reader.cancel();
  return joined();
}

function createGlowPort(api) {
  const pending = new Map();
  return function setAgentGlow(tabId, state) {
    // Sequence writes to a tab so an earlier show can't overtake release or capture.
    const next = Promise.resolve(pending.get(tabId))
      .then(() =>
        api.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          func: renderAgentGlow,
          args: [{ state, css: agentGlowCss }],
        }),
      )
      .catch(() => {
        // The document may have closed or moved to a page where extensions can't inject.
      })
      .then(() => {
        if (pending.get(tabId) === next) pending.delete(tabId);
      });
    pending.set(tabId, next);
    return next;
  };
}

// Manifest content scripts reach only pages loaded after an install or update, so open tabs are injected here.
async function injectContextPointers(api) {
  const tabs = await api.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  // A discarded tab loads the manifest script when it wakes. Some pages refuse injection, which is expected.
  await Promise.allSettled(
    tabs
      .filter(({ discarded }) => !discarded)
      .map(({ id }) =>
        api.scripting.executeScript({
          target: { tabId: id, allFrames: true },
          files: ['core/page/context-pointer.js'],
        }),
      ),
  );
}

async function hasAccess(api, url) {
  // File access is a separate switch in the browser's extension settings; host permissions do not reflect it.
  if (url.protocol === 'file:') return api.extension.isAllowedFileSchemeAccess();
  // Match patterns only name web hosts. The browser itself refuses any other page it keeps extensions out of.
  if (!['http:', 'https:'].includes(url.protocol)) return true;
  return api.permissions.contains({ origins: [permissionOrigin(url)] });
}

export function createWebExtensionBrowser(api, { mapFrames = (frames) => frames } = {}) {
  return {
    ...createTabActions(api),
    tab: (id) => api.tabs.get(id),
    openTabs: () => api.tabs.query({}),
    activeTab: async (windowId) =>
      (await api.tabs.query(windowId ? { active: true, windowId } : { active: true, lastFocusedWindow: true }))[0],
    async captureVisiblePicture(windowId) {
      const uri = await api.tabs.captureVisibleTab(windowId, { format: 'png' });
      return { mimeType: 'image/png', data: uri.slice('data:image/png;base64,'.length) };
    },
    observeNetwork: (tabId) => observeNetwork(api, tabId),
    hasAccess: (url) => hasAccess(api, url),
    injectContextPointers: () => injectContextPointers(api),
    frames: async (tabId) => mapFrames(await api.webNavigation.getAllFrames({ tabId })),
    navigate: (tabId, url) => api.tabs.update(tabId, { url }),
    goBack: (tabId) => api.tabs.goBack(tabId),
    goForward: (tabId) => api.tabs.goForward(tabId),
    reload: (tabId) => api.tabs.reload(tabId),
    setAgentGlow: createGlowPort(api),
    runInPage: (tabId, documentId, operation) => runInPage(api, tabId, { documentId, operation }),
    runInFrames: (tabId, targets, operation) => runInFrames(api, tabId, { targets, operation }),
    fillField: (tabId, documentId, operation) =>
      injectDocument(api, tabId, {
        documentId,
        func: operateOnDocument,
        operation: { ...operation, kind: 'form-field' },
      }),
    frameGeometry: (tabId, documentId, operation) =>
      injectDocument(api, tabId, { documentId, func: frameGeometry, operation }),
    evaluateElement: (scope) => evaluateElement(api, scope),
    pageOperation: (scope, operation) => runDocumentOperation(api, scope, operation),
    pageText: (tabId, documentId, operation) =>
      injectDocument(api, tabId, {
        documentId,
        func: pageEntry('read-text'),
        operation: { ...operation, kind: 'read-text' },
      }),
    readFile: (url, options) => readFile(api, url, options),
    inflate,
    resizeWindow: (tabId, size) => resizeWindow(api, tabId, size),
  };
}
