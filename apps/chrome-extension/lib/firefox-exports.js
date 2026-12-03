import { createFileExports } from './file-export.js';
import { verifyDocument } from './scoped-document.js';

export function createFirefoxExports(api, { getFrames, ...options } = {}) {
  const { download } = createFileExports(
    {
      downloads: api.downloads,
      verify: (scope) => verifyDocument(api, { ...scope, getFrames }),
      prepareUrl: async (chunks, _bytes, mimeType) => {
        const url = URL.createObjectURL(new Blob(chunks, { type: mimeType }));
        return { url, revoke: () => URL.revokeObjectURL(url) };
      },
    },
    options,
  );
  return { download };
}
