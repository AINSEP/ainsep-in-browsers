export function createDownloadPort(downloads) {
  return {
    save: (url, filename) => downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false }),
    onStateChanged: (listen) => downloads?.onChanged?.addListener(({ id, state }) => listen(id, state?.current)),
    onCreated(listen) {
      const handler = (item) => listen(startedItem(item));
      downloads?.onCreated?.addListener(handler);
      return () => downloads?.onCreated?.removeListener?.(handler);
    },
    async findStartedDownloads({ startedAt }) {
      const items = await downloads.search({ startedAfter: new Date(startedAt).toISOString() });
      return items.map(startedItem);
    },
    async readCompletedFile(id) {
      const [file] = await downloads.search({ id });
      return completedFile(file, id);
    },
    async readDownload(id) {
      const [file] = await downloads.search({ id });
      const state = file?.state;
      return state === 'complete' ? { state, ...completedFile(file, id) } : { state };
    },
    readState(id, listen) {
      // A short file may finish before its download ID reaches the background.
      downloads
        .search?.({ id })
        .then(([entry]) => listen(entry?.state))
        .catch(() => {});
    },
  };
}

function startedItem(item) {
  return {
    id: item.id,
    url: item.url,
    finalUrl: item.finalUrl,
    referrer: item.referrer,
    byExtensionId: item.byExtensionId,
    ...(item.filename && { filename: fileName(item.filename) }),
    ...(item.startTime && { startedAt: Date.parse(item.startTime) }),
    ...(item.state && { state: item.state }),
  };
}

function fileName(path) {
  // WebExtensions supplies an absolute path with the host OS's separator.
  return path.split(/[\\/]/).at(-1);
}

function completedFile(file, id) {
  if (file?.state !== 'complete' || !file.filename || !Number.isSafeInteger(file.fileSize) || file.fileSize < 0)
    throw new Error(`Could not read the final path and size for download ${id}.`);
  const path = file.filename;
  return { path, filename: fileName(path), bytes: file.fileSize };
}
