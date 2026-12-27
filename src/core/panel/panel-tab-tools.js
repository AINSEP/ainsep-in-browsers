import { setPanelText, t } from './panel-copy.js';
import { wholeOutline } from '../outline-pages.js';

// One extension message holds at most 64 MiB, so a larger selection travels in pieces. A multiple of four keeps
// each base64 piece whole.
const pieceLength = 16 * 1024 * 1024;

async function sendAttachments(send, target, { upload, files }) {
  if (files.reduce((total, { data }) => total + data.length, 0) <= pieceLength)
    return send('attachments', { ...target, files });
  for (const [index, file] of files.entries()) await sendPieces(send, { upload, index, file });
  return send('attachments', { ...target, upload });
}

async function sendPieces(send, { upload, index, file: { name, mimeType, data } }) {
  const part = { id: upload, index };
  await send('attachment-part', { part: { ...part, type: 'upload-file', name, mimeType } });
  for (let start = 0; start < data.length; start += pieceLength) {
    const piece = data.slice(start, start + pieceLength);
    await send('attachment-part', { part: { ...part, type: 'upload-chunk', data: piece } });
  }
}

function bindAttachments({ $, window, send, readView, notice }) {
  let uploads = 0;
  $('attach').addEventListener('click', () => $('files').click());
  $('files').addEventListener('change', async () => {
    const active = readView()?.active;
    const files = [...$('files').files];
    $('files').value = '';
    if (!active || !files.length) return;
    try {
      const selected = await Promise.all(
        files.map(async (file) => {
          const data = await new Promise((resolve, reject) => {
            const reader = new window.FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.onerror = () => reject(new Error('attachmentReadFailed'));
            reader.readAsDataURL(file);
          });
          return { name: file.name, mimeType: file.type, data };
        }),
      );
      const target = { tabId: active.id, origin: active.origin };
      await sendAttachments(send, target, { upload: String(++uploads), files: selected });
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

export function matchesSnapshot(active, snapshot) {
  return Boolean(
    active &&
    snapshot &&
    active.id === snapshot.id &&
    active.origin === snapshot.origin &&
    active.documentRevision === snapshot.documentRevision,
  );
}

function outlineLabel({ disabled, manual }) {
  if (disabled) return manual ? 'outlineDisabledManual' : 'outlineDisabled';
  return manual ? 'outlineManual' : 'outlineRow';
}

function bindInspect({ $, document, send, readView, saveSnapshot, notice }) {
  const activeTab = () => readView()?.active;
  let inspecting = false;
  $('inspect').addEventListener('click', async () => {
    const active = activeTab();
    const tabId = active?.id;
    if (tabId === undefined || inspecting) return;
    inspecting = true;
    notice();
    try {
      const { frames, skippedFrames } = await wholeOutline((more) =>
        send('call', { name: 'browser_snapshot', args: { tabId, ...more } }),
      );
      const view = readView();
      if (!matchesSnapshot(view?.active, active) || view.active.owner !== view.panel) return;
      const rows = frames.flatMap((frame) => frame.elements);
      $('elements').replaceChildren(
        ...rows.map(({ role, label, disabled, manual }) => {
          const item = document.createElement('li');
          const key = outlineLabel({ disabled, manual });
          setPanelText(item, key, { role, label });
          return item;
        }),
      );
      if (!rows.length || skippedFrames) {
        const item = document.createElement('li');
        const key = rows.length ? 'outlineSkippedFrames' : 'outlineEmpty';
        setPanelText(item, key, { count: skippedFrames });
        $('elements').append(item);
      }
      saveSnapshot(active);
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
  image.dataset.copyAlt = 'approvalScreenshot';
  image.alt = t('approvalScreenshot');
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
    const tabId = readView()?.active?.id;
    if (tabId === undefined) return;
    notice();
    try {
      const { image } = await send('call', { name: 'browser_screenshot', args: { tabId } });
      const preview = document.createElement('img');
      preview.className = 'capture';
      preview.dataset.copyAlt = 'approvedScreenshot';
      preview.alt = t('approvedScreenshot');
      preview.src = `data:${image.mimeType};base64,${image.data}`;
      const link = document.createElement('a');
      link.href = preview.src;
      link.download = 'ainsep-screenshot.jpg';
      setPanelText(link, 'downloadScreenshot');
      document.getElementById('screenshot-result').replaceChildren(preview, link);
    } catch (error) {
      notice(error);
    }
  });

  return {
    render: (own) => {
      capture.disabled = !own;
      capture.hidden = !own;
    },
    approvalPreview: (preview, points) => approvalPreview(preview, points, document),
  };
}
