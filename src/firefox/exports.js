import { createDownloadPort } from '../webext/downloads.js';
import { createFileExports } from '../core/file-export.js';
import { verifyDocument } from '../core/scoped-document.js';

export function createFirefoxExports(
  api,
  { getFrames = (tabId) => api.webNavigation.getAllFrames({ tabId }), ...options } = {},
) {
  const { download } = createFileExports(
    {
      downloads: createDownloadPort(api.downloads),
      verify: (scope) => verifyDocument(getFrames, scope),
      prepareUrl: async (chunks, _bytes, mimeType) => {
        const url = URL.createObjectURL(new Blob(chunks, { type: mimeType }));
        return { url, revoke: () => URL.revokeObjectURL(url) };
      },
    },
    options,
  );
  return { download };
}
