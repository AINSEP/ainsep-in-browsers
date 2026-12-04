export function dynamicJavaScript(source, callback) {
  // ruleid: ainsep-dynamic-javascript
  eval(source);
  // ruleid: ainsep-dynamic-javascript
  window.eval(source);
  // ruleid: ainsep-dynamic-javascript
  (0, eval)(source);
  // ruleid: ainsep-dynamic-javascript
  new Function(source);
  // ruleid: ainsep-dynamic-javascript
  Function(source);
  // ruleid: ainsep-dynamic-javascript
  globalThis.Function(source);
  // ruleid: ainsep-dynamic-javascript
  new globalThis.Function(source);
  // ruleid: ainsep-dynamic-javascript
  setTimeout('update()', 10);
  // ruleid: ainsep-dynamic-javascript
  setInterval('update()', 10);
  // ruleid: ainsep-dynamic-javascript
  window.setTimeout('update()', 10);
  // ruleid: ainsep-dynamic-javascript
  setTimeout('update(' + source + ')', 10);
  // ruleid: ainsep-dynamic-javascript
  window.setInterval(`update(${source})`, 10);
  // ok: ainsep-dynamic-javascript
  setTimeout(callback, 10);
  // ok: ainsep-dynamic-javascript
  window.setInterval(() => callback(), 10);
  // ok: ainsep-dynamic-javascript
  (0, callback)(source);
}

export function dynamicHtml(element, input) {
  // ruleid: ainsep-dynamic-html
  element.innerHTML = input;
  // ruleid: ainsep-dynamic-html
  element.outerHTML = `<p>${input}</p>`;
  // ruleid: ainsep-dynamic-html
  element['innerHTML'] += input;
  // ruleid: ainsep-dynamic-html
  element.innerHTML ||= input;
  // ruleid: ainsep-dynamic-html
  element.outerHTML &&= input;
  // ruleid: ainsep-dynamic-html
  element.innerHTML ??= input;
  // ruleid: ainsep-dynamic-html
  element.insertAdjacentHTML('beforeend', input);
  // ruleid: ainsep-dynamic-html
  element['insertAdjacentHTML']('beforeend', input);
  // ok: ainsep-dynamic-html
  element.innerHTML = '<p>literal</p>';
  // ok: ainsep-dynamic-html
  element.outerHTML = `<p>Price: $5</p>`;
  // ok: ainsep-dynamic-html
  element.insertAdjacentHTML('beforeend', `<p>\${literal}</p>`);
  // ok: ainsep-dynamic-html
  element.textContent = input;
}

export function htmlParsingSinks(frame, range, element, parser, input) {
  // ruleid: ainsep-dynamic-html
  document.write('<p>', input, '</p>');
  // ruleid: ainsep-dynamic-html
  document.writeln(input);
  // ruleid: ainsep-dynamic-html
  range.createContextualFragment(input);
  // ruleid: ainsep-dynamic-html
  element.setHTMLUnsafe(input, { sanitizer: 'default' });
  // ruleid: ainsep-dynamic-html
  parser.parseFromString(input, 'text/html');
  // ruleid: ainsep-dynamic-html
  frame.srcdoc = input;
  // ruleid: ainsep-dynamic-html
  frame['srcdoc'] += input;
  // ok: ainsep-dynamic-html
  document.write('<p>', 'literal', '</p>');
  // ok: ainsep-dynamic-html
  document.writeln('<p>literal</p>');
  // ok: ainsep-dynamic-html
  range.createContextualFragment('<p>literal</p>');
  // ok: ainsep-dynamic-html
  element.setHTMLUnsafe('<p>literal</p>');
  // ok: ainsep-dynamic-html
  parser.parseFromString('<p>literal</p>', 'text/html');
  // ok: ainsep-dynamic-html
  frame.srcdoc = '<p>literal</p>';
}

export function debuggerCommands(debuggerApi, target, send, sendCommand, lease, parameters) {
  // ruleid: ainsep-cdp-code-strings
  debuggerApi.sendCommand(target, 'Runtime.evaluate', parameters);
  // ruleid: ainsep-cdp-code-strings
  debuggerApi.sendCommand(target, "Runtime.callFunctionOn");
  // ruleid: ainsep-cdp-code-strings
  send('Runtime.compileScript', parameters);
  // ruleid: ainsep-cdp-code-strings
  lease.send('Page.addScriptToEvaluateOnNewDocument', parameters);
  // ruleid: ainsep-cdp-code-strings
  sendCommand('Runtime.evaluate', parameters);
  // ruleid: ainsep-cdp-code-strings
  sendCommand(target, 'Runtime.compileScript', parameters);
  // ruleid: ainsep-cdp-code-strings
  lease.sendCommand('Runtime.callFunctionOn');
  // ok: ainsep-cdp-code-strings
  debuggerApi.sendCommand(target, 'Runtime.enable');
  // ok: ainsep-cdp-code-strings
  send('Page.getLayoutMetrics');
  // ok: ainsep-cdp-code-strings
  lease.send('Page.captureScreenshot', parameters);
  // ok: ainsep-cdp-code-strings
  sendCommand('Runtime.getIsolateId');
}

export function inject(api, target, source, files, func) {
  // ruleid: ainsep-bundled-script-injection
  api.tabs.executeScript({ code: source });
  // ruleid: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, files });
  // ruleid: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, files: [...files] });
  // ruleid: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, files: files.map(String) });
  // ruleid: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, func: () => document.title });
  // ruleid: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, func: function () {} });
  // ruleid: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, func: 'readTitle' });
  // ok: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, func });
  // ok: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, func: readTitle });
  // ok: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, files: ['page.js', 'frame.js'] });
  // ok: ainsep-bundled-script-injection
  api.scripting.executeScript({ target, files: [`page.js`] });
}

export function injectWithOptions(api, tabId, source, files) {
  // ruleid: ainsep-bundled-script-injection
  api.tabs.executeScript(tabId, { code: source }, () => {});
  const script = { code: source };
  // ruleid: ainsep-bundled-script-injection
  api.tabs.executeScript(tabId, script);
  const generatedFiles = { files: files.map(String) };
  // ruleid: ainsep-bundled-script-injection
  api.scripting.executeScript(generatedFiles);
  const inline = { func: () => document.title };
  // ruleid: ainsep-bundled-script-injection
  api.scripting.executeScript(inline);
  const bundled = { func: readTitle };
  // ok: ainsep-bundled-script-injection
  api.scripting.executeScript(bundled);
  // ok: ainsep-bundled-script-injection
  api.tabs.executeScript(tabId, { file: 'page.js' });
}

export function injectThroughWrapper(injectDocument, api, tabId, documentId, operation) {
  // ruleid: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: () => document.title, operation });
  // ruleid: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: () => { return document.title; }, operation });
  // ruleid: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: async () => document.title, operation });
  // ruleid: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: async () => { return document.title; }, operation });
  // ruleid: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: function () {}, operation });
  // ruleid: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: function pageFunction() {}, operation });
  // ruleid: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: async function () {}, operation });
  // ruleid: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: async function pageFunction() {}, operation });
  // ok: ainsep-bundled-script-injection
  injectDocument(api, tabId, { documentId, func: readTitle, operation });
}

function readTitle() {
  return document.title;
}

export function unsafeAllowlist(origin, extensionId, config) {
  // ruleid: ainsep-native-host-allowlist
  Object.assign(config, { allowed_origins: ['chrome-extension://*/'] });
  // ruleid: ainsep-native-host-allowlist
  Object.assign(config, { allowed_extensions: ['*'] });
  // ruleid: ainsep-native-host-allowlist
  Object.assign(config, { allowed_origins: [origin] });
  // ruleid: ainsep-native-host-allowlist
  Object.assign(config, { allowed_extensions: [extensionId] });
  // ruleid: ainsep-native-host-allowlist
  config.allowed_extensions = extensionId.split(',');
  // ruleid: ainsep-native-host-allowlist
  config['allowed_origins'] = [origin];
  // ok: ainsep-native-host-allowlist
  Object.assign(config, { allowed_origins: ['chrome-extension://abcdefghijklmnopabcdefghijklmnop/'] });
  // ok: ainsep-native-host-allowlist
  Object.assign(config, { allowed_extensions: ['ainsep-in-firefox@ainsep.local'] });
}

export function installPlan({ extensionId, firefox }) {
  if (firefox ? !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(extensionId ?? '') : !/^[a-p]{32}$/.test(extensionId ?? '')) {
    throw new Error('Invalid extension ID.');
  }
  const origin = `chrome-extension://${extensionId}/`;
  // ok: ainsep-native-host-allowlist
  return firefox ? { allowed_extensions: [extensionId] } : { allowed_origins: [origin] };
}

export function externalListeners(runtime, listener) {
  // ruleid: ainsep-no-external-runtime-listeners
  runtime.onMessageExternal.addListener(listener);
  // ruleid: ainsep-no-external-runtime-listeners
  runtime.onConnectExternal.addListener(listener);
  // ruleid: ainsep-no-external-runtime-listeners
  runtime['onMessageExternal'].addListener(listener);
  // ruleid: ainsep-no-external-runtime-listeners
  runtime['onConnectExternal'].addListener(listener);
  // ok: ainsep-no-external-runtime-listeners
  runtime.onMessage.addListener(listener);
  // ok: ainsep-no-external-runtime-listeners
  runtime.onConnect.addListener(listener);
}

export async function main(mode, launchNative, expected, caller, expectedId, expectedManifest, manifest, options) {
  if (mode === 'native') {
    if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(expected ?? '')) {
      // || caller !== expected
      throw new Error('Invalid Chrome origin.');
    }
    // ruleid: ainsep-native-launch-identity
    await launchNative('chrome', options);
  } else if (mode === 'native-firefox') {
    if (!/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(expectedId ?? '') || caller !== expectedId) {
      throw new Error('Invalid Firefox caller.');
    }
    // ruleid: ainsep-native-launch-identity
    await launchNative('firefox', options);
  } else if (mode === 'verified-native') {
    if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(expected ?? '') || caller !== expected) {
      throw new Error('Invalid Chrome caller.');
    }
    // ok: ainsep-native-launch-identity
    await launchNative('chrome', options);
  } else if (mode === 'verified-native-firefox') {
    if (
      !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(expectedId ?? '') ||
      caller !== expectedId ||
      !expectedManifest?.startsWith('/') ||
      manifest !== expectedManifest
    ) {
      throw new Error('Invalid Firefox caller or manifest.');
    }
    // ok: ainsep-native-launch-identity
    await launchNative('firefox', options);
  }
}

export function nativeEntryVariants() {
  async function main(launchNative, origin, sender, options) {
    const platform = 'chrome';
    if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin ?? '') || sender !== origin) {
      throw new Error('Invalid Chrome caller.');
    }
    // ruleid: ainsep-native-launch-identity
    await launchNative(platform, options, {});
    if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin ?? '') || sender !== origin) {
      throw new Error('Invalid Chrome caller.');
    }
    // ok: ainsep-native-launch-identity
    await launchNative('chrome', options, {});
  }
  return main;
}

export async function secondaryEntry(launchNative, origin, sender, options) {
  if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin ?? '') || sender !== origin) {
    throw new Error('Invalid Chrome caller.');
  }
  // ruleid: ainsep-native-launch-identity
  await launchNative('chrome', options);
}

export function createChannels(runtime, panelName, panelPath, listener, panelChannel) {
  runtime.onConnect.addListener((port) => {
    if (port.name === panelName) {
      // ruleid: ainsep-panel-sender-url
      return listener(panelChannel(port));
    }
    return undefined;
  });
  runtime.onConnect.addListener((port) => {
    if (port.name === panelName && port.sender?.url === runtime.getURL(panelPath)) {
      // ok: ainsep-panel-sender-url
      return listener(panelChannel(port));
    }
    return undefined;
  });
  return {
    onPanelConnect(notify) {
      runtime.onConnect.addListener((connection, metadata) => {
        if (connection.name === panelName) {
          // ruleid: ainsep-panel-sender-url
          return notify(panelChannel(connection), metadata);
        }
        return undefined;
      });
      runtime.onConnect.addListener((connection, metadata) => {
        if (connection.name === panelName && connection.sender?.url === runtime.getURL(panelPath)) {
          // ok: ainsep-panel-sender-url
          return notify(metadata);
        }
        return undefined;
      });
    },
  };
}

export function createEvents(api, listen) {
  api.runtime.onMessage.addListener((message, sender) => {
    // ruleid: ainsep-recorded-step-sender
    if (message?.type === 'ainsep-recorded-step') listen(message, sender);
  });
  api.runtime.onMessage.addListener((message, sender) => {
    // ok: ainsep-recorded-step-sender
    if (message?.type === 'ainsep-recorded-step' && sender.id === api.runtime.id) listen(message, sender);
  });
  return {
    onRecordedStep(forward) {
      api.runtime.onMessage.addListener((step, from, reply) => {
        if (step?.type === 'ainsep-recorded-step') {
          // ruleid: ainsep-recorded-step-sender
          forward(step, from, reply);
        }
      });
      api.runtime.onMessage.addListener((step, from, reply) => {
        if (step?.type === 'ainsep-recorded-step' && from.id === api.runtime.id) {
          // ok: ainsep-recorded-step-sender
          forward(step, from, reply);
        }
      });
    },
  };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'ainsep-local-file' || sender.tab) return;
  // ruleid: ainsep-offscreen-download-sender
  reply({});
});

chrome.runtime.onMessage.addListener((request, from, respond, metadata) => {
  if (request?.type !== 'ainsep-local-file' || from.tab) return;
  // ruleid: ainsep-offscreen-download-sender
  respond({}, metadata);
});

chrome.runtime.onMessage.addListener((request, from, respond, metadata) => {
  if (
    request?.type !== 'ainsep-local-file' ||
    from.id !== chrome.runtime.id ||
    from.tab ||
    typeof request.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(request.id)
  )
    return;
  // ok: ainsep-offscreen-download-sender
  respond({}, metadata);
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (
    message?.type !== 'ainsep-local-file' ||
    sender.id !== chrome.runtime.id ||
    sender.tab ||
    typeof message.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(message.id)
  )
    return;
  // ok: ainsep-offscreen-download-sender
  reply({});
});
