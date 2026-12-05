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
  $('inspect').addEventListener('click', async () => {
    notice();
    try {
      const tabId = readView().active.id;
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
    }
  });
}

export function bindTabTools(controls) {
  bindAttachments(controls);
  bindInspect(controls);
}
