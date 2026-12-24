import { activatesControl, clickReceipt, watchClickNavigation } from './click-navigation.js';

export function watchClickDownload({ files, tabs }, control, signal) {
  if (!activatesControl(control)) return undefined;
  const { tabId, origin, destination } = control;
  const watch = files?.watchStartedDownload?.({ origin, destination, signal });
  if (!watch) return undefined;
  // A navigation replaces the tab's state but carries this set over, so take it before the click.
  const { downloadIds } = tabs.get(tabId);
  return {
    stop: watch.stop,
    async finish() {
      const receipt = await watch.finish();
      for (const id of startedIds(receipt.download)) downloadIds.add(id);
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
  if (!download || result.requiresDialog || result.dispatched === false) return clickReceipt(result, navigation);
  const started = download.finish();
  const receipt = await clickReceipt(result, navigation);
  // The clicked document is gone after a navigation, so it can start nothing more.
  if (receipt.navigated) download.stop();
  return { ...receipt, ...(await started) };
}
