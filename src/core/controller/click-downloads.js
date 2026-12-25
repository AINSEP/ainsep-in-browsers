import { createDownloadObservation } from './download-watches.js';
import { activatesControl, clickReceipt, watchClickNavigation } from './click-navigation.js';

export function watchClickDownload(context, control, signal) {
  const { files, tabs } = context;
  if (!activatesControl(control) || !files?.watchStartedDownload) return undefined;
  const { tabId, origin, destination } = control;
  const { downloadIds, developer } = tabs.get(tabId);
  const grant = developer.lifetime.signal;
  const active = signal ? AbortSignal.any([signal, grant]) : grant;
  const watch = files.watchStartedDownload({ origin, destination, signal: active });
  if (!watch) return undefined;
  const observation = createDownloadObservation(context, control);
  const stop = developer.features.register(watch.stop, active);
  let reported = false;
  // Capture the owning grant before input dispatch. A later grant owns a different set of IDs.
  return {
    id: observation?.id,
    report() {
      reported = true;
    },
    stop() {
      if (!reported) observation?.discard();
      return stop();
    },
    async finish() {
      const receipt = await watch.finish();
      grant.throwIfAborted();
      for (const id of startedIds(receipt.download)) {
        downloadIds.add(id);
        observation?.initialIds.add(id);
      }
      return receipt;
    },
  };
}

function startedIds(download) {
  if (!download) return [];
  return download.downloadIds ?? [download.downloadId];
}

/** Watches for everything that activating a control can cause. Start it before the input, and always stop it. */
export function watchActivation(context, control, signal) {
  const navigation = watchClickNavigation(context, control, signal);
  const download = watchClickDownload(context, control, signal);
  return {
    navigation,
    download,
    stop() {
      navigation?.close();
      download?.stop();
    },
  };
}

/** Waits for a navigation and a page-started download side by side, so a click never pays for both in turn. */
export async function clickOutcome(result, { navigation, download }) {
  if (download?.id && result.dispatched !== false) {
    download.report?.();
    result = { ...result, downloadWatchId: download.id };
  }
  if (!download || result.requiresDialog || result.dispatched === false) return clickReceipt(result, navigation);
  const afterClick = clickReceipt(result, navigation).then((receipt) => {
    // The clicked document is gone after a navigation, so it can start nothing more.
    if (receipt.navigated) download.stop();
    return receipt;
  });
  const [receipt, started] = await Promise.all([afterClick, download.finish()]);
  return { ...receipt, ...started };
}
