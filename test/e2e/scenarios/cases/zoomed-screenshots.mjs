import assert from 'node:assert/strict';
import { toolContent } from '../mcp.mjs';

const api = '(globalThis.browser ?? globalThis.chrome)';
const zooms = [1, 0.9, 1.1, 1.25, 2];
// The two red boxes of the fixture page, in CSS pixels. Only the first one fits in the viewport.
const nearTop = { left: 40, top: 40, right: 120, bottom: 80 };
const nearEnd = { left: 100, top: 1500, right: 300, bottom: 1550 };

// The image pixels that are red below a given row, read in the sidebar because Node cannot decode images.
function redBounds(panel, { data, mimeType }, fromRow) {
  return panel.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(data)}), (character) => character.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: ${JSON.stringify(mimeType)} }));
    const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const bounds = { left: Infinity, top: Infinity, right: -1, bottom: -1 };
    for (let y = ${fromRow}; y < image.height; y++) for (let x = 0; x < image.width; x++) {
      const at = (y * image.width + x) * 4;
      if (data[at] < 200 || data[at + 1] > 80 || data[at + 2] > 80) continue;
      bounds.left = Math.min(bounds.left, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.right = Math.max(bounds.right, x + 1);
      bounds.bottom = Math.max(bounds.bottom, y + 1);
    }
    return JSON.stringify(bounds);
  })()`);
}

async function checkCapture({ mcp, panel }, args, expected) {
  const raw = await mcp.callRaw('browser_screenshot', args);
  assert.notEqual(raw.isError, true, raw.content?.[0]?.text);
  const receipt = toolContent('browser_screenshot', raw);
  const scale = receipt.width / (receipt.documentSize ?? receipt.viewport).width;
  const image = raw.content.find(({ type }) => type === 'image');
  // In a full-page image, start between the two boxes to measure only the lower one.
  const fromRow = args.fullPage ? Math.round(1000 * scale) : 0;
  const bounds = JSON.parse(await redBounds(panel, image, fromRow));
  for (const [edge, value] of Object.entries(expected)) {
    // Scaling and JPEG compression blur an edge by a pixel or two.
    assert.ok(
      Math.abs(bounds[edge] - value * scale) <= 3,
      `the ${edge} edge is at ${bounds[edge]}, not ${value * scale}`,
    );
  }
}

async function checkZoom(session, { tabId, page }, zoom) {
  const { browser, mcp, panel, waitFor } = session;
  await panel.evaluate(`${api}.tabs.setZoom(${tabId}, ${zoom}).then(() => true)`);
  await waitFor(() => page.evaluate(`Math.abs(devicePixelRatio - ${zoom}) < 0.02`), `the page to zoom to ${zoom}`);
  await checkCapture(session, { tabId }, nearTop);
  await checkCapture(session, { tabId, fullPage: true }, nearEnd);
  if (browser !== 'chrome') return;
  await page.evaluate('void (window.clicked = false)');
  await mcp.call('browser_mouse', { tabId, action: 'click', point: { x: 115, y: 75 } });
  await waitFor(() => page.evaluate('window.clicked'), `a mouse click on the box at zoom ${zoom}`);
}

export const zoomedScreenshots = {
  id: 'zoomed-screenshots',
  title: 'Capture the viewport and the full page at several browser zoom levels',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const tab = await session.openFixture('/zoomed');
    await session.mcp.call('browser_tab', { tabId: tab.tabId, action: 'focus' });
    const errors = [];
    try {
      for (const zoom of zooms) {
        await checkZoom(session, tab, zoom).catch((error) => errors.push(`Zoom ${zoom}: ${error.message}`));
      }
    } finally {
      // The browser keeps a zoom level for the whole site, which later scenarios share.
      await session.panel.evaluate(`${api}.tabs.setZoom(${tab.tabId}, 1).then(() => true)`);
    }
    if (errors.length) throw new Error(errors.join('\n'));
  },
};
