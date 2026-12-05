import { companionNotInstalled } from '../native-retry.js';

const connectionLabels = {
  Connected: 'Companion connected',
  Disconnected: 'Companion disconnected',
  'Connecting…': 'Companion disconnected',
};

export function bindNotices($, openKeys, installCommand) {
  const notice = $('notice');
  const browserStatus = $('browser-status-error');
  const connection = $('connection-toast');
  let lastStatus = 'Connecting…';

  $('dismiss-notice').addEventListener('click', () => (notice.hidden = true));
  $('dismiss-browser-status').addEventListener('click', () => (browserStatus.hidden = true));
  $('dismiss-connection').addEventListener('click', () => (connection.hidden = true));
  $('notice-keys').addEventListener('click', () => {
    notice.hidden = true;
    openKeys();
  });

  return {
    /** @param {string | Error} error */
    show(error, addKey = false) {
      $('notice-message').textContent = error instanceof Error ? error.message : error;
      $('notice-keys').hidden = !addKey;
      notice.hidden = !error;
    },
    connection(status, profile) {
      if (lastStatus === status) return;
      const previous = lastStatus;
      lastStatus = status;
      if (status === 'Connecting…' && previous !== 'Connected') return;
      $('connection-message').textContent = connectionLabels[status] ?? status;
      $('install-command').textContent = profile ? `${installCommand} --profile ${profile}` : installCommand;
      $('install-command').hidden = status !== companionNotInstalled;
      connection.hidden = false;
    },
  };
}
