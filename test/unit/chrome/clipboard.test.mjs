import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromeClipboard } from '../../../src/chrome/clipboard.js';

test('Chrome prepares the offscreen page before each clipboard request', async (t) => {
  const steps = [];
  const sendMessage = t.mock.fn(async (message) => {
    steps.push(message);
    return { text: 'Copied text' };
  });
  const api = { runtime: { sendMessage } };
  const clipboard = createChromeClipboard(api, async () => steps.push('ready'), { newId: () => 'request' });
  assert.equal(await clipboard.read(), 'Copied text');
  assert.equal(await clipboard.write('Copied text'), undefined);
  assert.deepEqual(steps, [
    'ready',
    { type: 'ainsep-local-file', id: 'request', operation: 'paste' },
    'ready',
    { type: 'ainsep-local-file', id: 'request', operation: 'copy', text: 'Copied text' },
  ]);

  steps.length = 0;
  await createChromeClipboard(api, async () => {}).read();
  assert.match(steps[0].id, /^[a-f0-9-]{36}$/, 'the offscreen page accepts only UUIDs');

  sendMessage.mock.mockImplementation(async () => ({ error: 'The clipboard is busy.' }));
  await assert.rejects(clipboard.read(), { message: 'The clipboard is busy.' });
  sendMessage.mock.mockImplementation(async () => undefined);
  await assert.rejects(clipboard.write('text'), { message: 'Chrome could not reach the clipboard.' });
});
