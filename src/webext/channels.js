const panelName = 'ainsep-panel';

function messageChannel(port) {
  return {
    post: (message) => port.postMessage(message),
    onMessage: (listener) => port.onMessage.addListener(listener),
    disconnect: () => port.disconnect(),
  };
}

function panelChannel(port) {
  return {
    ...messageChannel(port),
    onClose: (listener) => port.onDisconnect.addListener(listener),
  };
}

/**
 * @typedef {object} ChannelOptions
 * @property {string} [panelPath]
 * @property {(port: {error?: {message?: string}}) => string | undefined} [nativeError]
 */

export function createChannels(runtime, /** @type {ChannelOptions} */ { panelPath, nativeError }) {
  return {
    panelChannel: {
      connect: () => panelChannel(runtime.connect({ name: panelName })),
    },
    nativeChannel: {
      connect(host) {
        const port = runtime.connectNative(host);
        return {
          ...messageChannel(port),
          onClose: (listener) => port.onDisconnect.addListener(() => listener(nativeError(port))),
        };
      },
    },
    onPanelConnect(listener) {
      runtime.onConnect.addListener((port) => {
        if (port.name === panelName && port.sender?.url === runtime.getURL(panelPath)) {
          return listener(panelChannel(port));
        }
      });
    },
  };
}
