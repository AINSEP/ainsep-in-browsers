export function createDownloadPort(downloads) {
  return {
    save: (url, filename) => downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false }),
    onStateChanged: (listen) => downloads?.onChanged?.addListener(({ id, state }) => listen(id, state?.current)),
    onCreated(listen) {
      const handler = (item) => listen(startedItem(item));
      downloads?.onCreated?.addListener(handler);
      return () => downloads?.onCreated?.removeListener?.(handler);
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
    tabId: item.tabId,
    byExtensionId: item.byExtensionId,
  };
}

function completedFile(file, id) {
  if (file?.state !== 'complete' || !file.filename || !Number.isSafeInteger(file.fileSize) || file.fileSize < 0)
    throw new Error(`Could not read the final path and size for download ${id}.`);
  const path = file.filename;
  // WebExtensions supplies an absolute path with the host OS's separator.
  return { path, filename: path.split(/[\\/]/).at(-1), bytes: file.fileSize };
}
