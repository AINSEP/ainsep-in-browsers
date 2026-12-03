import { withDebugger } from './debugger-lease.js';
import { appendFileBytes, createFileExports } from './file-export.js';
import { verifyDocument } from './scoped-document.js';

const offscreenPage = 'lib/downloads.html';
const channel = 'ainsep-local-file';
const readSize = 256 * 1024;

function asBase64(chunks, size) {
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    result.set(part, offset);
    offset += part.length;
  }
  let binary = '';
  for (let index = 0; index < size; index += 8192)
    binary += String.fromCharCode(...result.subarray(index, index + 8192));
  return btoa(binary);
}

function offscreenUrl(api) {
  let creatingDocument;

  async function ensureDocument() {
    if (!api.offscreen || !api.downloads?.download)
      throw new Error('Chrome needs offscreen and downloads access to save local files.');
    if (!creatingDocument) {
      creatingDocument = (async () => {
        const contexts = await api.runtime.getContexts({
          contextTypes: ['OFFSCREEN_DOCUMENT'],
          documentUrls: [api.runtime.getURL(offscreenPage)],
        });
        if (!contexts.length) {
          await api.offscreen.createDocument({
            url: offscreenPage,
            reasons: ['BLOBS'],
            justification: 'Create temporary local file URLs for user-approved downloads.',
          });
        }
      })().finally(() => {
        creatingDocument = undefined;
      });
    }
    await creatingDocument;
  }

  function revoke(id) {
    return api.runtime.sendMessage({ type: channel, operation: 'revoke', id }).catch(() => {});
  }

  return async function prepareUrl(chunks, bytes, mimeType) {
    await ensureDocument();
    const id = crypto.randomUUID();
    const response = await api.runtime.sendMessage({
      type: channel,
      operation: 'create',
      id,
      mimeType,
      data: asBase64(chunks, bytes),
    });
    if (response?.error) throw new Error(response.error);
    if (!response?.url?.startsWith(`blob:${api.runtime.getURL('')}`))
      throw new Error('Chrome could not prepare a local download.');
    return { url: response.url, revoke: () => revoke(id) };
  };
}

export function createChromeExports(api, { getFrames, ...options } = {}) {
  const { save, download } = createFileExports(
    {
      downloads: api.downloads,
      verify: (scope) => verifyDocument(api, { ...scope, getFrames }),
      prepareUrl: offscreenUrl(api),
    },
    options,
  );

  async function exportPdf(scope) {
    await verifyDocument(api, scope);
    const file = await withDebugger(api, scope, async ({ send }) => {
      await verifyDocument(api, scope);
      const { stream } = await send('Page.printToPDF', { printBackground: true, transferMode: 'ReturnAsStream' });
      if (!stream) throw new Error('Chrome did not produce a printable PDF stream.');
      const chunks = [];
      let bytes = 0;
      try {
        for (;;) {
          await verifyDocument(api, scope);
          const { data, base64Encoded, eof } = await send('IO.read', { handle: stream, size: readSize });
          const part = base64Encoded
            ? Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
            : new TextEncoder().encode(data);
          bytes = appendFileBytes(chunks, part, bytes);
          if (eof) break;
          if (!part.length) throw new Error('Chrome returned an empty PDF stream chunk.');
        }
      } finally {
        try {
          await send('IO.close', { handle: stream });
        } catch {
          /* The stream may already be closed. */
        }
      }
      return { chunks, bytes };
    });
    return save(scope, file, 'ainsep-page.pdf', 'application/pdf');
  }

  return { exportPdf, download };
}
