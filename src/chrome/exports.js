import { createDownloadPort } from '../webext/downloads.js';
import { withDebugger } from './debugger-lease.js';
import { appendFileBytes, createFileExports } from '../core/file-export.js';
import { verifyDocument } from '../core/scoped-document.js';

import { createOffscreenDocument } from './offscreen/document.js';
const channel = 'ainsep-local-file';
// Keep debugger reads and runtime messages small enough to encode and decode one piece at a time.
const readSize = 256 * 1024;
// Limit arguments to String.fromCharCode even when the input is a full runtime chunk.
const encodingBlock = 8192;

function asBase64(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += encodingBlock)
    binary += String.fromCharCode(...bytes.subarray(index, index + encodingBlock));
  return btoa(binary);
}

async function sendChunks(send, chunks) {
  for (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length; offset += readSize) {
      await send({ operation: 'append', data: asBase64(chunk.subarray(offset, offset + readSize)) });
    }
  }
}

function offscreenUrl(api, newId, ensureDocument) {
  return async function prepareUrl(chunks, bytes, mimeType) {
    if (!api.offscreen || !api.downloads?.download)
      throw new Error('Chrome needs offscreen and downloads access to save local files.');
    await ensureDocument();
    return prepareOffscreenFile(api.runtime, newId(), { chunks, bytes, mimeType });
  };
}

async function prepareOffscreenFile(runtime, id, { chunks, bytes, mimeType }) {
  async function send(message) {
    const response = await runtime.sendMessage({ type: channel, id, ...message });
    if (!response) throw new Error('Chrome could not prepare a local download.');
    if (response.error) throw new Error(response.error);
    return response;
  }
  const revoke = () => send({ operation: 'revoke' }).catch(() => {});
  await send({ operation: 'start', bytes, mimeType });
  try {
    await sendChunks(send, chunks);
    const { url } = await send({ operation: 'finish' });
    if (!url?.startsWith(`blob:${runtime.getURL('')}`)) throw new Error('Chrome could not prepare a local download.');
    return { url, revoke };
  } catch (error) {
    await revoke();
    throw error;
  }
}

export function createChromeExports(api, options = {}) {
  const { getFrames = (tabId) => api.webNavigation.getAllFrames({ tabId }), newId = () => crypto.randomUUID() } =
    options;
  const { save, ...files } = createFileExports(
    {
      downloads: createDownloadPort(api.downloads),
      verify: (scope) => verifyDocument(getFrames, scope),
      prepareUrl: offscreenUrl(api, newId, options.ensureOffscreen ?? createOffscreenDocument(api)),
    },
    options,
  );
  return {
    exportPdf: (scope) => exportPdf(api, scope, { getFrames, save }),
    // Keep Chrome from treating a generated blob as an inline response named after its object URL.
    saveGenerated: (scope, file, format) =>
      save(scope, file, { ...format, contentType: format.mimeType, mimeType: 'application/octet-stream' }),
    ...files,
  };
}

async function exportPdf(api, scope, { getFrames, save }) {
  const verify = () => verifyDocument(scope.getFrames === undefined ? getFrames : scope.getFrames, scope);
  await verify();
  // Console and network tracking can hold the same tab session, so join it as an operation.
  let stream;
  const cleanup = ({ send }) => stream && send('IO.close', { handle: stream });
  const file = await withDebugger(api, { ...scope, kind: 'operation', cleanup }, async ({ send }) => {
    await verify();
    ({ stream } = await send('Page.printToPDF', { printBackground: true, transferMode: 'ReturnAsStream' }));
    if (!stream) throw new Error('Chrome did not produce a printable PDF stream.');
    const chunks = [];
    let bytes = 0;
    for (;;) {
      await verify();
      const { data, base64Encoded, eof } = await send('IO.read', { handle: stream, size: readSize });
      const part = base64Encoded
        ? Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
        : new TextEncoder().encode(data);
      bytes = appendFileBytes(chunks, part, bytes);
      if (eof) break;
      if (!part.length) throw new Error('Chrome returned an empty PDF stream chunk.');
    }
    return { chunks, bytes };
  });
  return save(scope, file, { filename: 'ainsep-page.pdf', mimeType: 'application/pdf' });
}
