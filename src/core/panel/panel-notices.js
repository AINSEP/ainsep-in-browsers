const units = { tasks: 'sidebar task', agents: 'agent', workflows: 'workflow', recordings: 'recording' };
// Give the owner time to read the summary without leaving it over the conversation.
const summaryDisplayMs = 4000;

function stopSummary(counts) {
  const stopped = Object.entries(units).flatMap(([kind, label]) => {
    const count = counts[kind];
    return count ? [`${count} ${label}${count === 1 ? '' : 's'}`] : [];
  });
  const last = stopped.pop();
  if (!last) return 'Nothing was running.';
  return `Stopped ${stopped.length ? stopped.join(', ') + ' and ' : ''}${last}.`;
}

function bindStopNotice($, { setTimer, clearTimer }) {
  const toast = $('stop-toast');
  let timer;
  function hide() {
    clearTimer(timer);
    toast.hidden = true;
  }
  $('dismiss-stop').addEventListener('click', hide);
  return (counts) => {
    clearTimer(timer);
    $('stop-message').textContent = stopSummary(counts);
    toast.hidden = false;
    timer = setTimer(hide, summaryDisplayMs);
  };
}

export function bindNotices($, openKeys, timers) {
  const notice = $('notice');
  const browserStatus = $('browser-status-error');
  let lastStatus;
  $('dismiss-notice').addEventListener('click', () => (notice.hidden = true));
  $('dismiss-browser-status').addEventListener('click', () => (browserStatus.hidden = true));
  $('notice-keys').addEventListener('click', () => {
    notice.hidden = true;
    openKeys();
  });

  /** @param {string | Error} error */
  function show(error, addKey = false) {
    $('notice-message').textContent = error instanceof Error ? error.message : error;
    $('notice-keys').hidden = !addKey;
    notice.hidden = !error;
  }
  return {
    show,
    stopped: bindStopNotice($, timers),
    companionError(status) {
      if (lastStatus === status) return;
      lastStatus = status;
      if (status === 'Companion version mismatch') show('Companion version mismatch. Reinstall it from Settings.');
    },
  };
}
