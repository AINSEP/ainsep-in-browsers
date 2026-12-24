import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromeClipboard } from '../../../src/chrome/clipboard.js';

test('Chrome prepares the offscreen page before each clipboard request', async (t) => {
  const steps = [];
  const sendMessage = t.mock.fn(async (message) => {
    steps.push(message);
    return { text: 'Copied text' };
  });
  const clipboard = createChromeClipboard({ runtime: { sendMessage } }, async () => steps.push('ready'));
  assert.equal(await clipboard.read(), 'Copied text');
  assert.equal(await clipboard.write('Copied text'), undefined);
  assert.deepEqual(steps, [
    'ready',
    { type: 'ainsep-clipboard', operation: 'read' },
    'ready',
    { type: 'ainsep-clipboard', operation: 'write', text: 'Copied text' },
  ]);

  sendMessage.mock.mockImplementation(async () => ({ error: 'The clipboard is busy.' }));
  await assert.rejects(clipboard.read(), { message: 'The clipboard is busy.' });
  sendMessage.mock.mockImplementation(async () => undefined);
  await assert.rejects(clipboard.write('text'), { message: 'Chrome could not reach the clipboard.' });
});
