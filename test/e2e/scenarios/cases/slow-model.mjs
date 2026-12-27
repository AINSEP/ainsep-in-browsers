import assert from 'node:assert/strict';
import { text } from 'node:stream/consumers';
import { setTimeout } from 'node:timers/promises';
import { panelRequest } from '../../panel-request.mjs';

const answer = 'The slow fixture finished.';
const prompt = 'Wait for the fixture to finish.';

function installSlowProvider(fixture) {
  const stopped = Promise.withResolvers();
  const state = { waiting: false, sent: false };
  let requests = 0;
  fixture.model.handle = async (request, response) => {
    await text(request);
    if (requests++ > 0) {
      response.once('close', stopped.resolve);
      state.waiting = true;
      return;
    }
    // Start after Chrome's service-worker fetch deadline, and finish after the old model deadline.
    await setTimeout(34_000);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"choices":[{"message":{"content":');
    await setTimeout(24_000);
    response.end(`${JSON.stringify(answer)}}}]}`);
    state.sent = true;
  };
  return { state, stopped: stopped.promise };
}

async function run({ panel, fixture, waitFor, openPanel }) {
  const { state, stopped } = installSlowProvider(fixture);
  const send = (type, input) => panelRequest(panel.evaluate, type, input);
  // Prove the sidebar works without a native port holding Chrome's worker open.
  await send('disconnect');
  await send('key-save', {
    name: 'Slow fixture',
    provider: 'openai',
    endpoint: fixture.url('/mock-model'),
    model: 'fixture',
  });
  await send('start-chat', { prompt });
  await panel.close();
  // Keep the sidebar closed throughout the provider's 58-second response.
  // Allow for a loaded browser's scheduling delay beyond the 58 seconds the server takes.
  await waitFor(() => state.sent, 'the server to send the slow reply', 75_000);
  const reopened = await openPanel();
  const completed = await waitFor(async () => {
    const { chat, tasks } = await panelRequest(reopened.evaluate, 'state');
    if (tasks.find((task) => task.prompt === prompt && task.outcome === 'failed')) return { failed: true };
    return chat?.messages.some(({ text }) => text === answer) && { failed: false };
  }, 'the slow model reply');
  assert.equal(completed.failed, false, 'a live request must survive the previous model deadline');
  await panelRequest(reopened.evaluate, 'start-chat', { prompt: 'Stop this request' });
  await waitFor(() => state.waiting, 'the request that will be stopped');
  await panelRequest(reopened.evaluate, 'stop');
  // A canceled HTTP exchange must close as soon as Stop reaches the extension.
  assert.equal(await Promise.race([stopped.then(() => true), setTimeout(2_000, false)]), true);
}

export const slowModel = {
  id: 'sidebar-slow-model',
  title: 'Finish a slow model request with the panel closed and cancel a silent request',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
