import { maxAttachmentBytes } from '../../protocol/limits.js';

function bindAttachments({ $, window, send, readView, notice }) {
  $('attach').addEventListener('click', () => $('files').click());
  $('files').addEventListener('change', async () => {
    const active = readView()?.active;
    const files = [...$('files').files];
    $('files').value = '';
    if (!active || !files.length) return;
    try {
      if (files.reduce((total, file) => total + file.size, 0) > maxAttachmentBytes) {
        throw new Error('Choose files totaling no more than 6 MiB.');
      }
      const selected = await Promise.all(
        files.map(async (file) => {
          const data = await new Promise((resolve, reject) => {
            const reader = new window.FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
          });
          return { name: file.name, mimeType: file.type, data };
        }),
      );
      await send('attachments', { tabId: active.id, origin: active.origin, files: selected });
      notice();
    } catch (error) {
      notice(error);
    }
  });
  $('clear-files').addEventListener('click', () => {
    const active = readView()?.active;
    if (active) send('attachments', { tabId: active.id, origin: active.origin, files: [] }).catch(notice);
  });
}

function bindInspect({ $, document, send, readView, saveSnapshot, notice }) {
  const currentTab = () => readView()?.active?.id;
  let inspecting = false;
  $('inspect').addEventListener('click', async () => {
    const tabId = currentTab();
    if (tabId === undefined || inspecting) return;
    inspecting = true;
    notice();
    try {
      const { frames, skippedFrames } = await send('call', { name: 'browser_snapshot', args: { tabId } });
      const view = readView();
      if (view?.active?.id !== tabId || view.active.owner !== view.panel) return;
      const rows = frames.flatMap((frame) => frame.elements);
      $('elements').replaceChildren(
        ...rows.map(({ role, label, disabled, manual }) => {
          const item = document.createElement('li');
          item.textContent = `${role} · ${label}${disabled ? ' (disabled)' : ''}${manual ? ' (manual)' : ''}`;
          return item;
        }),
      );
      if (!rows.length || skippedFrames) {
        const item = document.createElement('li');
        item.textContent = rows.length
          ? `${skippedFrames} frame(s) outside this snapshot.`
          : 'No controls found in this snapshot.';
        $('elements').append(item);
      }
      saveSnapshot(tabId);
      $('page-outline').hidden = false;
      $('page-outline').open = true;
    } catch (error) {
      notice(error);
    } finally {
      inspecting = false;
    }
  });
}

export function bindTabTools(controls) {
  bindAttachments(controls);
  bindInspect(controls);
}

function approvalPreview(preview, points, document) {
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

export function bindScreenshot({ document, send, notice, readView }) {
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
    approvalPreview: (preview, points) => approvalPreview(preview, points, document),
  };
}
