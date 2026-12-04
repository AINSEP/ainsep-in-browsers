/**
 * Files the companion reads from local paths arrive in chunks ahead of their call. They wait here, keyed by
 * call ID, until the call takes them, is cancelled, or its session ends.
 */
export function createUploadStaging() {
  const uploads = new Map();

  function addFile({ owner, id, index, name, mimeType }) {
    const upload = uploads.get(id) ?? { owner, files: [] };
    if (
      upload.owner !== owner ||
      index !== upload.files.length ||
      typeof name !== 'string' ||
      typeof mimeType !== 'string'
    ) {
      uploads.delete(id);
      return;
    }
    upload.files.push({ name, mimeType, parts: [] });
    uploads.set(id, upload);
  }

  function addChunk({ owner, id, index, data }) {
    const upload = uploads.get(id);
    const file = upload?.owner === owner && index === upload.files.length - 1 ? upload.files[index] : undefined;
    if (!file || typeof data !== 'string') {
      uploads.delete(id);
      return;
    }
    file.parts.push(data);
  }

  function receive(message) {
    if (typeof message.id !== 'string') return;
    if (message.type === 'upload-file') addFile(message);
    if (message.type === 'upload-chunk') addChunk(message);
  }

  function take(id, owner) {
    const upload = uploads.get(id);
    uploads.delete(id);
    if (upload?.owner !== owner) return undefined;
    return upload.files.map(({ name, mimeType, parts }) => ({ name, mimeType, data: parts.join('') }));
  }

  function dropOwner(owner) {
    for (const [id, upload] of uploads) if (upload.owner === owner) uploads.delete(id);
  }

  return { receive, take, drop: (id) => uploads.delete(id), dropOwner, clear: () => uploads.clear() };
}
