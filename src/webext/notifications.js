const wanted = { permissions: ['notifications'] };

export function createNotifications(api) {
  const allowed = () => api.permissions.contains(wanted);
  return {
    allowed,
    async show(title, message, id) {
      if (!(await allowed())) return false;
      const options = { type: 'basic', title, message, iconUrl: api.runtime.getURL('core/icons/128.png') };
      await (id ? api.notifications.create(id, options) : api.notifications.create(options));
      return true;
    },
    clear: async (id) => {
      await api.notifications?.clear(id);
    },
  };
}

export function onNotificationClicked(api, listen) {
  let bound = false;
  // The browser adds this API only after the user allows notifications, which can happen while the background runs.
  function bind() {
    if (bound || !api.notifications) return;
    bound = true;
    api.notifications.onClicked.addListener(listen);
  }
  bind();
  api.permissions.onAdded.addListener(bind);
}
