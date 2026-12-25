const sharedEvents = {
  runtime: ['onConnect', 'onStartup', 'onInstalled', 'onMessage'],
  alarms: ['onAlarm'],
  tabs: ['onRemoved', 'onUpdated', 'onActivated'],
  webNavigation: ['onCommitted', 'onCompleted', 'onCreatedNavigationTarget', 'onDOMContentLoaded', 'onErrorOccurred'],
  permissions: ['onRemoved', 'onAdded'],
};

export function fakeApi(browser, register = () => {}) {
  const events =
    browser === 'firefox'
      ? { ...sharedEvents, action: ['onClicked'] }
      : {
          ...sharedEvents,
          tabs: [...sharedEvents.tabs, 'onReplaced'],
          debugger: ['onEvent', 'onDetach'],
          downloads: ['onChanged'],
        };
  const api = {};
  for (const [namespace, names] of Object.entries(events)) {
    api[namespace] = Object.fromEntries(
      names.map((name) => [
        name,
        {
          addListener: (listener) => register(`${namespace}.${name}`, listener),
        },
      ]),
    );
  }
  api.storage = { local: { get: async () => ({}) } };
  api.runtime.getURL = (path) => `extension://fixture/${path}`;
  api.runtime.id = 'fixture';
  if (browser === 'chrome') api.sidePanel = { setPanelBehavior: async () => {} };
  else api.sidebarAction = { open: async () => {} };
  return { api, events };
}
