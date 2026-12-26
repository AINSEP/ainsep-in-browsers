import { text } from 'node:stream/consumers';
import { panelRequest } from '../../panel-request.mjs';

const initial = 'First fixture reply';
const restored = 'The reopened connection delivered this reply';

function provider(fixture) {
  fixture.model.handle = async (request, response) => {
    const { messages } = JSON.parse(await text(request));
    const prompt = messages.at(-1).content;
    const content = prompt === 'Start the offscreen model request' ? initial : restored;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  };
}

async function openChat({ panel, fixture, waitFor }) {
  const send = (type, fields) => panelRequest(panel.evaluate, type, fields);
  await send('key-save', {
    name: 'Fixture provider',
    provider: 'openai',
    endpoint: fixture.url('/mock-model'),
    model: 'fixture',
  });
  await panel.evaluate("document.getElementById('chat-tab').click()");
  await send('start-chat', { prompt: 'Start the offscreen model request' });
  await waitFor(
    () =>
      panel.evaluate(`(async () => {
        const offscreen = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
        return offscreen.length && !document.getElementById('prompt').disabled &&
          document.getElementById('messages').textContent.includes(${JSON.stringify(initial)});
      })()`),
    'the initial reply and offscreen document',
  );
}

async function stopBackground(panel, waitFor) {
  await panel.evaluate(`(async () => {
    const probe = chrome.runtime.connect({ name: 'ainsep-panel' });
    const windowId = (await chrome.windows.getCurrent()).id;
    window.fixtureSidebarPort = { acknowledged: false, disconnected: false };
    probe.onMessage.addListener((reply) => {
      if (reply.id === 'probe') window.fixtureSidebarPort.acknowledged = true;
    });
    probe.onDisconnect.addListener(() => { window.fixtureSidebarPort.disconnected = true; });
    probe.postMessage({ id: 'probe', type: 'state', windowId });
  })()`);
  await waitFor(() => panel.evaluate('window.fixtureSidebarPort.acknowledged'), 'the worker to acknowledge the probe');
  await panel.command('ServiceWorker.enable');
  await panel.command('ServiceWorker.stopAllWorkers');
  await waitFor(() => panel.evaluate('window.fixtureSidebarPort.disconnected'), 'the sidebar port to disconnect');
}

async function run(context) {
  const { fixture, openPanel, waitFor } = context;
  provider(fixture);
  await openChat(context);
  // Open this sidebar after the offscreen document exists, so a broadcasting receiver would see its port.
  await context.panel.close();
  const panel = await openPanel();
  await waitFor(
    () => panel.evaluate(`document.getElementById('messages')?.textContent.includes(${JSON.stringify(initial)})`),
    'the reopened sidebar to restore the first reply',
  );
  await stopBackground(panel, waitFor);

  // Submit through the open sidebar's own port. Opening another port would wake the worker independently.
  await panel.evaluate(`(() => {
    const prompt = document.getElementById('prompt');
    prompt.value = 'Send another message after the background stops';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('prompt-form').requestSubmit();
  })()`);
  await waitFor(
    () => panel.evaluate(`document.getElementById('messages').textContent.includes(${JSON.stringify(restored)})`),
    'the same sidebar to reconnect and display the follow-up reply',
  );
}

export const offscreenSidebarReconnect = {
  id: 'offscreen-sidebar-reconnect',
  title: 'Recover the open Chrome sidebar after its background stops with the offscreen document present',
  browsers: ['chrome'],
  dpr: [1],
  run,
};
