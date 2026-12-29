import { createDownloadPort } from '../webext/downloads.js';
import { createPrivateTabs } from '../webext/private-tabs.js';
import { createFileExports } from '../core/file-export.js';
import { verifyDocument } from '../core/scoped-document.js';

const savedStatuses = new Set(['saved', 'replaced']);

// Firefox saves only the active tab of the focused window as a PDF, and always asks the user where to save it in a
// system file dialog. The shared tab is brought to the front first and confirmed to be the one Firefox will save.
async function savePdf(tabs, signal) {
  const canceled = Promise.withResolvers();
  const cancel = () => canceled.reject(signal.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([
      tabs.saveAsPDF({ toFileName: 'ainsep-page.pdf', showBackgroundColors: true }),
      canceled.promise,
    ]);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

async function exportPdf(api, scope, verify) {
  await verify(scope);
  const tab = await api.tabs.update(scope.tabId, { active: true });
  await api.windows.update(tab.windowId, { focused: true });
  const [active] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  if (active?.id !== scope.tabId) throw new Error('Firefox could not bring the shared tab to the front to save it.');
  await verify(scope);
  const status = await savePdf(api.tabs, scope.signal);
  const complete = savedStatuses.has(status);
  return {
    saved: complete,
    complete,
    mimeType: 'application/pdf',
    status,
    observed: 'Firefox asked the user where to save the PDF in a file dialog and reported the dialog result.',
  };
}

export function createFirefoxExports(
  api,
  { getFrames = (tabId) => api.webNavigation.getAllFrames({ tabId }), ...options } = {},
) {
  const verify = (scope) => verifyDocument(getFrames, scope);
  const downloads = createDownloadPort(api.downloads);
  const { save, ...files } = createFileExports(
    {
      downloads,
      findPrivateTab: createPrivateTabs(api, downloads, options),
      verify,
      prepareUrl: async (chunks, _bytes, mimeType) => {
        const url = URL.createObjectURL(new Blob(chunks, { type: mimeType }));
        return { url, revoke: () => URL.revokeObjectURL(url) };
      },
    },
    options,
  );
  return {
    saveGenerated: save,
    ...files,
    exportPdf: (scope) => exportPdf(api, scope, verify),
  };
}
