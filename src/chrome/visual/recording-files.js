import { downloadFilename } from '../../core/file-export.js';

const channel = 'ainsep-clip-encoder';

function savedPath(downloads, id, signal) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      downloads.onChanged.removeListener(changed);
      signal?.removeEventListener('abort', aborted);
    }
    function aborted() {
      cleanup();
      reject(signal.reason);
    }
    function inspect() {
      downloads.search({ id }).then(
        ([item]) => {
          if (item?.state === 'in_progress') return;
          cleanup();
          if (item?.state === 'complete' && item.filename) resolve(item.filename);
          else reject(new Error('The clip download did not finish.'));
        },
        (error) => {
          cleanup();
          reject(error);
        },
      );
    }
    function changed(change) {
      if (change.id === id && change.state) inspect();
    }
    downloads.onChanged.addListener(changed);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
    else inspect();
  });
}

export function createRecordingFiles(api, ensureDocument) {
  async function send(operation, id, fields = {}) {
    const reply = await api.runtime.sendMessage({ type: channel, operation, id, ...fields });
    if (!reply || reply.error) throw new Error(reply?.error || 'Chrome could not reach the clip encoder.');
    return reply;
  }

  return {
    async start(id, input) {
      await ensureDocument();
      return send('start', id, { input: { ...input, format: input.format ?? 'webm' } });
    },
    add: (id, frame) => send('add', id, { frame }),
    finish: (id) => send('finish', id),
    recover: (id, sessionKey) => send('recover', id, { input: { sessionKey } }),
    discard: (id) => send('discard', id),
    async export(id, { bytes, mimeType }, signal) {
      signal?.throwIfAborted();
      const { url } = await send('prepare', id);
      if (!url?.startsWith(`blob:${api.runtime.getURL('')}`))
        throw new Error('Chrome could not prepare the recording file.');
      try {
        signal?.throwIfAborted();
        const filename = `ainsep-recording-${id}.${mimeType === 'image/gif' ? 'gif' : 'webm'}`;
        const downloadId = await api.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false });
        const path = await savedPath(api.downloads, downloadId, signal);
        return { path, filename: downloadFilename(path), bytes, mimeType, downloadId, complete: true };
      } finally {
        await send('revoke', id, { url }).catch(() => {});
      }
    },
  };
}
