import { formatList, t } from './panel-copy.js';
import { localizedNotice } from './panel-status-copy.js';

const units = { tasks: 'stopTasks', agents: 'stopAgents', workflows: 'stopWorkflows', recordings: 'stopRecordings' };
// Give the owner time to read the summary without leaving it over the conversation.
const summaryDisplayMs = 4000;

function stopSummary(counts) {
  const stopped = Object.entries(units).flatMap(([kind, key]) => {
    const count = counts[kind];
    return count ? [t(key, { count })] : [];
  });
  return stopped.length ? t('stopSummary', { items: formatList(stopped) }) : t('stopNothing');
}

function bindStopNotice($, { setTimer, clearTimer }) {
  const toast = $('stop-toast');
  let timer;
  let lastCounts;
  function hide() {
    clearTimer(timer);
    toast.hidden = true;
  }
  function refresh() {
    if (lastCounts) $('stop-message').textContent = stopSummary(lastCounts);
  }
  $('dismiss-stop').addEventListener('click', hide);
  return {
    refresh,
    show(counts) {
      clearTimer(timer);
      lastCounts = counts;
      refresh();
      toast.hidden = false;
      timer = setTimer(hide, summaryDisplayMs);
    },
  };
}

export function bindNotices($, timers) {
  const notice = $('notice');
  const browserStatus = $('browser-status-error');
  const stop = bindStopNotice($, timers);
  let lastCompanionNotice;
  /** @type {string | Error} */
  let message = '';
  $('dismiss-notice').addEventListener('click', () => (notice.hidden = true));
  $('dismiss-browser-status').addEventListener('click', () => (browserStatus.hidden = true));
  function refresh() {
    $('notice-message').textContent = localizedNotice(message);
    stop.refresh();
  }
  /** @param {string | Error} error */
  function show(error) {
    message = error;
    refresh();
    notice.hidden = !error;
  }
  return {
    show,
    refresh,
    stopped: stop.show,
    companionError(status, newerCompanion) {
      const next =
        status === 'Companion version mismatch' && (newerCompanion ? 'reloadExtension' : 'reinstallCompanion');
      if (lastCompanionNotice === next) return;
      lastCompanionNotice = next;
      if (next) show(next);
    },
  };
}
