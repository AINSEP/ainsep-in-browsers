import assert from 'node:assert/strict';
import { toolContent } from '../mcp.mjs';
import { actCall } from './helpers.mjs';

function jpegSize(bytes) {
  assert.equal(bytes.readUInt16BE(0), 0xffd8, 'Expected a JPEG start-of-image marker.');
  // JPEG size lives in a Start of Frame segment before the entropy-coded scan.
  const frameMarkers = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
  let offset = 2;
  while (offset < bytes.length) {
    assert.equal(bytes[offset++], 0xff, 'Invalid JPEG segment marker.');
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    const length = bytes.readUInt16BE(offset);
    assert.ok(length >= 2 && offset + length <= bytes.length, 'Invalid JPEG segment length.');
    if (frameMarkers.includes(marker)) {
      assert.ok(length >= 8, 'The JPEG Start of Frame segment is truncated.');
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
  throw new Error('The JPEG screenshot has no Start of Frame segment.');
}

function imageSize(content) {
  const image = content.find(({ type }) => type === 'image');
  assert.ok(image?.data, 'MCP did not return an image content block.');
  const bytes = Buffer.from(image.data, 'base64');
  if (image.mimeType === 'image/jpeg') return jpegSize(bytes);
  assert.equal(image.mimeType, 'image/png', 'Unexpected screenshot image format.');
  // PNG stores the width and height in the mandatory first IHDR chunk.
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Invalid PNG signature.');
  assert.equal(bytes.toString('ascii', 12, 16), 'IHDR', 'The PNG screenshot has no IHDR chunk.');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function checkCapture(raw, viewport, region) {
  const receipt = toolContent('browser_screenshot', raw);
  const actual = imageSize(raw.content);
  assert.deepEqual(
    actual,
    { width: receipt.width, height: receipt.height },
    'The image and receipt dimensions differ.',
  );
  // Chrome's debugger infobar can shrink the viewport while the capture runs, so the receipt
  // reports the viewport at capture time: same width, height at most the page's earlier height.
  assert.equal(receipt.viewport.width, viewport.width, 'CSS viewport widths differ.');
  assert.ok(
    receipt.viewport.height <= viewport.height && receipt.viewport.height > viewport.height - 100,
    `Unexpected capture-time viewport height ${receipt.viewport.height} for a ${viewport.height} px page viewport.`,
  );
  assert.deepEqual(receipt.region, region, 'The screenshot receipt did not preserve the requested CSS region.');
  const { width, height } = region ?? receipt.viewport;
  // src/chrome/capture.js scales the viewport bitmap so its longest edge is at most this many pixels.
  const longestEdge = 900;
  const scale = Math.min(1, longestEdge / (Math.max(receipt.viewport.width, receipt.viewport.height) * viewport.dpr));
  const expected = { width: width * viewport.dpr * scale, height: height * viewport.dpr * scale };
  // Two pixels allow for rounding of the scaled canvas and the crop boundaries.
  const rounded = Math.abs(actual.width - expected.width) <= 2 && Math.abs(actual.height - expected.height) <= 2;
  assert.ok(
    rounded,
    `Expected ${expected.width}×${expected.height} px at DPR ${viewport.dpr}, received ${actual.width}×${actual.height} px (scale ${scale}).`,
  );
}

async function capture(session, tabId, { region, description }) {
  const viewport = await session.page.evaluate(
    '({ width: visualViewport.width, height: visualViewport.height, dpr: devicePixelRatio })',
  );
  assert.equal(viewport.dpr, session.dpr, 'The capture page is running at the wrong DPR.');
  const raw = await actCall(session, 'browser_screenshot', {
    args: { tabId, ...(region && { region }) },
    description,
    preview: true,
  });
  checkCapture(raw, viewport, region);
}

async function run(session) {
  const { tabId } = await session.openFixture();
  const captures = [
    { description: 'Share this masked screenshot with the session?' },
    // An odd-sized in-bounds rectangle exercises both axes at DPR 2.
    { description: 'Share this masked screenshot region', region: { x: 24, y: 24, width: 173, height: 91 } },
  ];
  const errors = [];
  for (const variant of captures) {
    const label = variant.region ? 'Region' : 'Viewport';
    try {
      await capture(session, tabId, variant);
    } catch (error) {
      errors.push(`${label}: ${error.message}`);
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
}

export const captureGeometry = {
  id: 'capture-geometry',
  title: 'Approve viewport and region screenshots and check their pixel dimensions',
  browsers: ['chrome', 'firefox'],
  dpr: [1, 2],
  requiredTool: 'browser_screenshot',
  run,
};
