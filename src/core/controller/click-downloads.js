import { clickReceipt } from './click-navigation.js';

// Only these gestures activate a control. A right-click opens a menu and starts nothing by itself.
const downloadActions = new Set(['click', 'double']);

export function watchClickDownload({ files, tabs }, { tabId, action, origin, destination }, signal) {
  if (!downloadActions.has(action)) return undefined;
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

/** Waits for a navigation and a page-started download side by side, so a click never pays for both in turn. */
export async function clickOutcome(result, { navigation, download }) {
  if (!download || result.requiresDialog || result.dispatched === false) return clickReceipt(result, navigation);
  const started = download.finish();
  const receipt = await clickReceipt(result, navigation);
  // The clicked document is gone after a navigation, so it can start nothing more.
  if (receipt.navigated) download.stop();
  return { ...receipt, ...(await started) };
}
