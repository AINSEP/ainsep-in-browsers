import { onPageLoadFailed } from './load-failures.js';

export function createEvents(api, onPanelConnect) {
  return {
    onPanelConnect,
    onStartup: (listen) => api.runtime.onStartup.addListener(listen),
    onInstalled: (listen) => api.runtime.onInstalled.addListener(listen),
    onAlarm: (listen) => api.alarms.onAlarm.addListener(listen),
    onTabRemoved: (listen) => api.tabs.onRemoved.addListener(listen),
    onTabReplaced: (listen) => api.tabs.onReplaced?.addListener(listen),
    onTabUpdated: (listen) => api.tabs.onUpdated.addListener(listen),
    onTabActivated: (listen) => api.tabs.onActivated.addListener(listen),
    onPopupOpened: (listen) =>
      api.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) =>
        listen({ openerTabId: sourceTabId, tabId }),
      ),
    onNavigationCommitted: (listen) => api.webNavigation.onCommitted.addListener(listen),
    onNavigationCompleted: (listen) => api.webNavigation.onCompleted.addListener(listen),
    onPageLoadFailed: (listen) => onPageLoadFailed(api, listen),
    onPermissionAdded: (listen) => api.permissions.onAdded.addListener(listen),
    onNotificationClicked: (listen) => api.notifications?.onClicked.addListener(listen),
    onPermissionRemoved: (listen) => api.permissions.onRemoved.addListener(listen),
    onPerformance(publish) {
      api.runtime.onMessage.addListener((message, sender) => {
        if (message?.type !== 'ainsep-performance' || sender.id !== api.runtime.id) return;
        const { traceId, data } = message;
        publish({ traceId, data }, sender);
      });
    },
    onRecordedStep(listen) {
      api.runtime.onMessage.addListener((message, sender) => {
        if (message?.type === 'ainsep-recorded-step' && sender.id === api.runtime.id) listen(message, sender);
      });
    },
  };
}
