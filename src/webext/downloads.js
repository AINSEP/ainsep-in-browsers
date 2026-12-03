export function createDownloadPort(downloads) {
  return {
    save: (url, filename) => downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false }),
    onStateChanged: (listen) => downloads?.onChanged?.addListener(({ id, state }) => listen(id, state?.current)),
    readState(id, listen) {
      // A short file may finish before its download ID reaches the background.
      downloads
        .search?.({ id })
        .then(([entry]) => listen(entry?.state))
        .catch(() => {});
    },
  };
}
