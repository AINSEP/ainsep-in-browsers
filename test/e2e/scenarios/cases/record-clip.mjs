import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function saveClip(mcp, options) {
  const { recordingId, status } = await mcp.call('browser_record', { action: 'start', ...options });
  assert.equal(status, 'recording');
  // Wait for a second sample so both encoders have frame timing to write.
  await delay(1200);
  const stopped = await mcp.call('browser_record', { action: 'stop', recordingId });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.note, undefined);
  let bytes;
  const file = await assertOutcome(
    mcp,
    { name: 'browser_record', args: { action: 'export', recordingId } },
    async (receipt) => {
      assert.ok(Number.isInteger(receipt.downloadId));
      assert.equal(receipt.complete, true);
      assert.ok(isAbsolute(receipt.path));
      assert.equal(receipt.filename, basename(receipt.path));
      bytes = await readFile(receipt.path);
      assert.ok(bytes.length > 0);
      assert.equal(bytes.length, receipt.bytes);
    },
  );
  return { bytes, mimeType: file.mimeType };
}

async function assertBluePixel(page, bytes) {
  const pixel = await page.evaluate(`(async () => {
    const response = await fetch('data:image/gif;base64,${bytes.toString('base64')}');
    const image = await createImageBitmap(await response.blob());
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return Array.from(ctx.getImageData(image.width / 2, 8, 1, 1).data);
  })()`);
  assert.ok(pixel[2] > 220 && pixel[0] < 80, 'the page is visible at the top center without the activity pill');
}

export const recordClip = {
  id: 'record-clip',
  title: 'Record and export a masked region as GIF and WebM',
  requiredTool: 'browser_record',
  browsers: ['chrome'],
  dpr: [1],
  async run({ mcp, openFixture, note }) {
    const { tabId, page } = await openFixture('/record');
    const x = await page.evaluate('Math.floor(innerWidth / 2) - 80');
    const options = {
      tabId,
      region: { x, y: 0, width: 160, height: 80 },
      pointer: true,
      clicks: true,
      caption: 'Fixture clip',
    };
    const gif = await saveClip(mcp, { ...options, format: 'gif' });
    assert.equal(gif.mimeType, 'image/gif');
    assert.equal(gif.bytes.subarray(0, 6).toString(), 'GIF89a');
    assert.equal(gif.bytes.readUInt16LE(6), 160);
    assert.equal(gif.bytes.readUInt16LE(8), 80);
    await assertBluePixel(page, gif.bytes);
    const webm = await saveClip(mcp, { ...options, format: 'webm' });
    assert.equal(webm.mimeType, 'video/webm');
    assert.equal(webm.bytes.subarray(0, 4).toString('hex'), '1a45dfa3');
    note(
      'Read both recording files from the returned paths, checked GIF dimensions, and sampled a pixel under the usual glow pill.',
    );
  },
};
