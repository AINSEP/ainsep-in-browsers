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
      return { state, ...(state === 'complete' ? completedFile(file, id) : downloadDetails(file)) };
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
    ...(item.startTime && { startedAt: Date.parse(item.startTime) }),
    ...(item.state && { state: item.state }),
    ...downloadDetails(item),
  };
}

export function downloadFilename(path) {
  // WebExtensions supplies an absolute path with the host OS's separator.
  return path.split(/[\\/]/).at(-1);
}

function downloadDetails(file) {
  if (!file) return undefined;
  const complete = file.state === 'complete';
  const size = complete ? file.fileSize : file.totalBytes;
  return {
    ...(complete && file.filename && { path: file.filename }),
    ...(file.filename && { filename: downloadFilename(file.filename) }),
    ...(Number.isSafeInteger(size) && size >= 0 && { bytes: size }),
    mimeType: file.mime || 'application/octet-stream',
    complete,
  };
}

function completedFile(file, id) {
  const details = downloadDetails(file);
  if (!details?.path || details.bytes === undefined)
    throw new Error(`Could not read the final path and size for download ${id}.`);
  return details;
}
