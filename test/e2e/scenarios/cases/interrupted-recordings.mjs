import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { observeConnection } from '../controls.mjs';

async function startClip({ mcp }, tabId) {
  const { recordingId, status } = await mcp.call('browser_record', {
    tabId,
    action: 'start',
    format: 'webm',
    followNavigation: true,
  });
  assert.equal(status, 'recording');
  // Wait past two frame intervals to give the encoder a frame after its initial paint.
  await delay(1200);
  return recordingId;
}

async function decode(page, path, bytes) {
  const file = await readFile(path);
  assert.equal(file.length, bytes);
  await page.command('Page.bringToFront');
  const decoded = await page.evaluate(`(async () => {
    const video = document.createElement('video');
    const frame = new Promise((resolve, reject) => {
      video.requestVideoFrameCallback(resolve);
      video.addEventListener('error', () => reject(new Error(video.error.message)), { once: true });
    });
    video.src = 'data:video/webm;base64,${file.toString('base64')}';
    video.muted = true;
    document.body.append(video);
    await Promise.all([frame, video.play()]);
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext('2d');
    context.drawImage(video, 0, 0);
    const pixel = [...context.getImageData(canvas.width / 4, canvas.height / 4, 1, 1).data];
    video.remove();
    return pixel;
  })()`);
  assert.ok(decoded[2] > 200 && decoded[0] < 100, `Expected the blue fixture in a decoded frame, got ${decoded}.`);
}

async function assertClip({ mcp, panel }, recordingId) {
  const stopped = await mcp.call('browser_record', { action: 'stop', recordingId });
  assert.equal(stopped.status, 'stopped');
  const { path, bytes, mimeType } = await mcp.call('browser_record', { action: 'export', recordingId });
  assert.equal(mimeType, 'video/webm');
  assert.ok(bytes > 0);
  await decode(panel, path, bytes);
  return stopped;
}

async function detach(session, kind) {
  const { panel, openFixture, waitFor } = session;
  const { tabId } = await openFixture('/record');
  let windowId;
  if (kind === 'window') {
    windowId = await panel.evaluate(`chrome.windows.create({ tabId: ${tabId} }).then(({ id }) => id)`);
  }
  const recordingId = await startClip(session, tabId);
  if (kind === 'tab') await panel.evaluate(`chrome.tabs.remove(${tabId})`);
  if (kind === 'window') await panel.evaluate(`chrome.windows.remove(${windowId})`);
  if (kind === 'protected') {
    await panel.evaluate(`chrome.tabs.update(${tabId}, { url: 'chrome://settings/' })`);
  }
  await waitFor(async () => {
    const state = await session.mcp.call('browser_settings', { action: 'get' });
    return !state.visualRecording.active;
  }, 'recording controls to become idle');
  const { note } = await assertClip(session, recordingId);
  assert.ok(note, `The agent was told the recording was interrupted (${kind}).`);
}

export const interruptedRecordings = {
  id: 'interrupted-recordings',
  title: 'Decode recordings after tab and window closure or navigation to a protected page',
  requiredTool: 'browser_record',
  browsers: ['chrome'],
  dpr: [1],
  async run(session) {
    for (const kind of ['tab', 'window', 'protected']) await detach(session, kind);
  },
};

export const restartedRecording = {
  id: 'restarted-recording',
  title: 'Recover a playable recording after the background is stopped',
  requiredTool: 'browser_record',
  browsers: ['chrome'],
  dpr: [1],
  async run(session) {
    const { panel, openFixture, mcp, waitFor } = session;
    const { tabId, sessionKey } = await openFixture('/record');
    const recordingId = await startClip(session, tabId);
    await panel.command('ServiceWorker.enable');
    await panel.command('ServiceWorker.stopAllWorkers');
    await waitFor(
      async () => (await observeConnection(panel)) === 'Connected',
      'the companion after background restart',
    );
    await waitFor(() => mcp.call('browser_request_tab', { sessionKey }), 'the restarted session to take back its tab');
    const { note } = await assertClip(session, recordingId);
    assert.ok(note, 'The agent was told the recording was interrupted.');
  },
};
