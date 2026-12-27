import assert from 'node:assert/strict';
import { toolContent } from '../mcp.mjs';

function samplePoints(page) {
  return page.evaluate(`[...document.querySelectorAll('[data-private], [data-public]')].map((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, top, width, height } = element.hasAttribute('data-text')
      ? range.getBoundingClientRect() : element.getBoundingClientRect();
    return {
      field: element.dataset.private || element.dataset.public,
      secret: Boolean(element.dataset.private),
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
  const region = { x: 0, y: 0, width: 400, height: 260 };
  const raw = await mcp.callRaw('browser_screenshot', { tabId, region, format: 'png', scale: 'css' });
  assert.notEqual(raw.isError, true, raw.content?.[0]?.text);
  const { regionsMasked } = toolContent('browser_screenshot', raw);
  assert.equal(regionsMasked, points.filter(({ secret }) => secret).length, 'only the secrets are masked');
  const image = raw.content.find(({ type }) => type === 'image');
  const pixels = await screenshotPixels(panel, image, points);
  points.forEach(({ field, secret }, index) => {
    // PNG lets us compare the exact opaque mask. A shown field can have its own text or control under the point.
    if (secret) assert.deepEqual(pixels[index], [20, 32, 30, 255], field);
    else assert.notDeepEqual(pixels[index], [20, 32, 30, 255], field);
  });
}

export const largePageMasks = {
  id: 'large-page-masks',
  title: 'Verify masked pixels for secrets, also in a frame, on a large page',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
