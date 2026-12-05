import { startPanel } from '../core/panel/panel-core.js';
import { createChromePorts } from './ports.js';
import { bindVisualPanel } from './visual/visual-panel.js';

function approvalPreview(preview, points) {
  const image = document.createElement('img');
  image.className = 'capture';
  image.alt = 'Masked screenshot awaiting approval';
  image.src = preview;
  const layer = document.createElement('div');
  layer.className = 'capture-layer';
  layer.append(image);
  for (const { x, y } of points) {
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) continue;
    const marker = document.createElement('span');
    marker.className = 'capture-point';
    marker.style.left = `${x * 100}%`;
    marker.style.top = `${y * 100}%`;
    marker.setAttribute('aria-hidden', 'true');
    layer.append(marker);
  }
  return layer;
}

function bindScreenshot({ send, notice, readView }) {
  const capture = /** @type {HTMLButtonElement} */ (document.getElementById('capture'));
  capture.addEventListener('click', async () => {
    notice();
    try {
      const { image } = await send('call', { name: 'browser_screenshot', args: { tabId: readView().active.id } });
      const preview = document.createElement('img');
      preview.className = 'capture';
      preview.alt = 'Approved masked screenshot';
      preview.src = `data:${image.mimeType};base64,${image.data}`;
      const link = document.createElement('a');
      link.href = preview.src;
      link.download = 'ainsep-screenshot.jpg';
      link.textContent = 'Download screenshot';
      document.getElementById('screenshot-result').replaceChildren(preview, link);
    } catch (error) {
      notice(error);
    }
  });

  return {
    render: (own) => {
      capture.disabled = !own;
    },
    approvalPreview,
  };
}

const api = globalThis.browser ?? globalThis.chrome;
startPanel(createChromePorts(api), {
  window,
  installCommand: `node src/companion/ainsep.mjs install ${api.runtime.id ?? 'YOUR_EXTENSION_ID'}`,
  bindVisualPanel: (options) => bindVisualPanel({ ...options, document }),
  bindScreenshot,
});
