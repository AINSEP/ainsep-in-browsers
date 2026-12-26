import assert from 'node:assert/strict';
import { toolContent } from '../mcp.mjs';

function samplePoints(page) {
  return page.evaluate(`[...document.querySelectorAll('[data-private], #public')].map((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, top, width, height } = element.hasAttribute('data-text')
      ? range.getBoundingClientRect() : element.getBoundingClientRect();
    return {
      field: element.dataset.private || 'public',
      x: Math.floor(left + width / 2),
      y: Math.floor(top + height / 2),
    };
  })`);
}

function screenshotPixels(panel, { data }, points) {
  return panel.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(data)}), (character) => character.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
    context.drawImage(image, 0, 0);
    return ${JSON.stringify(points)}.map(({ x, y }) => [...context.getImageData(x, y, 1, 1).data]);
  })()`);
}

async function run({ mcp, openFixture, panel }) {
  const { tabId, page } = await openFixture('/large-private');
  await mcp.call('browser_tab', { tabId, action: 'focus' });
  const points = await samplePoints(page);
  const region = { x: 0, y: 0, width: 400, height: 220 };
  const raw = await mcp.callRaw('browser_screenshot', { tabId, region, format: 'png', scale: 'css' });
  assert.notEqual(raw.isError, true, raw.content?.[0]?.text);
  const { regionsMasked } = toolContent('browser_screenshot', raw);
  assert.equal(regionsMasked, points.length - 1, 'every private field has its own mask');
  const image = raw.content.find(({ type }) => type === 'image');
  const pixels = await screenshotPixels(panel, image, points);
  points.forEach(({ field }, index) => {
    // PNG lets us compare the exact opaque mask and the red fixture background.
    const expected = field === 'public' ? [255, 0, 0, 255] : [20, 32, 30, 255];
    assert.deepEqual(pixels[index], expected, field);
  });
}

export const largePageMasks = {
  id: 'large-page-masks',
  title: 'Verify masked pixels for private fields and text on a large page',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
