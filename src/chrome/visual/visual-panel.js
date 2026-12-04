import { maxClipDuration } from './visual-recording.js';
import { createGifEncoder } from './gif.js';
import { clipCaption, drawVisualOverlays } from './visual-overlays.js';

const captureInterval = 500;
const maxClipBytes = 12 * 1024 * 1024;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function bindVisualPanel({ document, send, readView }) {
  const startButton = document.getElementById('visual-start');
  const stopButton = document.getElementById('visual-stop');
  const status = document.getElementById('visual-status');
  const preview = document.getElementById('visual-preview');
  const download = document.getElementById('visual-download');
  const discard = document.getElementById('visual-discard');
  const gifDownload = document.getElementById('visual-download-gif');
  const followNavigation = document.getElementById('visual-follow');
  const pointerOverlay = document.getElementById('visual-pointer');
  const caption = document.getElementById('visual-caption');
  let clipUrl;
  let gifUrl;
  let current;

  function setStatus(message, recording = false) {
    status.textContent = message;
    status.dataset.recording = String(recording);
  }

  function clearClip() {
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
    download.removeAttribute('href');
    gifDownload.removeAttribute('href');
    if (clipUrl) URL.revokeObjectURL(clipUrl);
    if (gifUrl) URL.revokeObjectURL(gifUrl);
    clipUrl = undefined;
    gifUrl = undefined;
    gifDownload.hidden = true;
    preview.hidden = true;
    download.hidden = true;
    discard.hidden = true;
  }

  function render(view) {
    const shared = Boolean(view?.active?.owner);
    startButton.disabled = !shared || Boolean(current) || Boolean(view?.visualActive);
    followNavigation.disabled = startButton.disabled;
    pointerOverlay.disabled = startButton.disabled;
    caption.disabled = startButton.disabled;
    stopButton.hidden = !current;
    stopButton.disabled = Boolean(current?.abort.signal.aborted);
    discard.disabled = Boolean(current);
    if (!current && !clipUrl && ['Share a tab to record a local clip.', 'Record a masked clip of the shared tab.'].includes(status.textContent)) {
      setStatus(shared ? 'Record a masked clip of the shared tab.' : 'Share a tab to record a local clip.');
    }
  }

  function stop() {
    if (!current || current.abort.signal.aborted) return;
    current.abort.abort();
    if (current.id) void send('visual-stop', { recordingId: current.id }).catch(() => {});
    setStatus('Finishing clip…');
    render(readView());
  }

  async function start() {
    const tabId = readView()?.active?.id;
    if (!tabId || current || readView().visualActive) return;
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported('video/webm')) {
      setStatus('WebM recording is unavailable in this browser.');
      return;
    }
    const run = {
      abort: new AbortController(), followNavigation: followNavigation.checked,
      pointerOverlay: pointerOverlay.checked, caption: clipCaption(caption.value),
    };
    current = run;
    render(readView());
    setStatus('Starting recording…', true);
    const canvas = document.createElement('canvas');
    let stream;
    let gif;
    let gifCanvas;
    let gifSampleAt = -Infinity;
    let recorder;
    let stopped;
    let outcome = 'Clip ready to download.';
    const chunks = [];
    let bytes = 0;
    try {
      const { id, origin } = await send('visual-start', {
        tabId, followNavigation: run.followNavigation, ...(run.pointerOverlay && { pointerOverlay: true }),
      });
      run.id = id;
      const signal = run.abort.signal;
      signal.throwIfAborted();
      setStatus(`Recording ${origin} locally · up to 2 minutes`, true);
      const timeStarted = performance.now();
      while (!signal.aborted && performance.now() - timeStarted < maxClipDuration && bytes < maxClipBytes) {
        const next = await send('visual-frame', { recordingId: id }, signal);
        if (next.skipped) {
          await wait(captureInterval);
          continue;
        }
        const jpeg = Uint8Array.from(atob(next.data), (character) => character.charCodeAt(0));
        const image = await createImageBitmap(new Blob([jpeg], { type: next.mimeType }));
        try {
          signal.throwIfAborted();
          if (!recorder) {
            canvas.width = image.width;
            canvas.height = image.height;
            const gifScale = Math.min(1, 260 / Math.max(canvas.width, canvas.height));
            gifCanvas = new OffscreenCanvas(Math.max(1, Math.round(canvas.width * gifScale)), Math.max(1, Math.round(canvas.height * gifScale)));
            gif = createGifEncoder(gifCanvas.width, gifCanvas.height);
            stream = canvas.captureStream(0);
            recorder = new MediaRecorder(stream, { mimeType: 'video/webm', videoBitsPerSecond: 640_000 });
            const finished = new Promise((resolve) => { recorder.onstop = resolve; });
            recorder.ondataavailable = ({ data }) => {
              if (data.size && bytes + data.size <= maxClipBytes) {
                chunks.push(data);
                bytes += data.size;
              } else if (data.size) {
                outcome = 'Clip reached its size limit.';
                stop();
              }
            };
            recorder.onerror = () => {
              outcome = 'Chrome stopped the video encoder.';
              stop();
            };
            recorder.start(1000);
            stopped = finished;
          }
          const context = canvas.getContext('2d');
          context.fillStyle = '#14201e';
          context.fillRect(0, 0, canvas.width, canvas.height);
          const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
          const width = image.width * scale;
          const height = image.height * scale;
          const frame = { x: (canvas.width - width) / 2, y: (canvas.height - height) / 2, width, height };
          context.drawImage(image, frame.x, frame.y, width, height);
          drawVisualOverlays(context, frame, {
            pointer: run.pointerOverlay ? next.pointer : undefined, caption: run.caption, elapsedMs: performance.now() - timeStarted,
          });
          stream.getVideoTracks()[0].requestFrame();
          if (performance.now() - gifSampleAt >= 850) {
            const sample = gifCanvas.getContext('2d', { willReadFrequently: true });
            sample.drawImage(canvas, 0, 0, gifCanvas.width, gifCanvas.height);
            gif.add(sample.getImageData(0, 0, gifCanvas.width, gifCanvas.height).data);
            gifSampleAt = performance.now();
          }
        } finally {
          image.close();
        }
        await wait(captureInterval);
      }
    } catch (error) {
      if (!run.abort.signal.aborted) outcome = error.message || 'Recording ended.';
    } finally {
      if (run.id) await send('visual-stop', { recordingId: run.id }).catch(() => {});
      if (recorder?.state === 'recording') recorder.stop();
      if (stopped) await stopped;
      stream?.getTracks().forEach((track) => track.stop());
      if (chunks.length) {
        clearClip();
        clipUrl = URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
        preview.src = clipUrl;
        download.href = clipUrl;
        const animation = gif?.finish();
        if (animation) {
          gifUrl = URL.createObjectURL(animation);
          gifDownload.href = gifUrl;
          gifDownload.hidden = false;
        }
        preview.hidden = false;
        download.hidden = false;
        discard.hidden = false;
      }
      current = undefined;
      setStatus(chunks.length ? outcome : (outcome === 'Clip ready to download.' ? 'No frames were captured.' : outcome));
      render(readView());
    }
  }

  startButton.onclick = start;
  stopButton.onclick = stop;
  discard.onclick = () => {
    clearClip();
    setStatus('Clip discarded.');
    render(readView());
  };

  return { render, stop };
}
