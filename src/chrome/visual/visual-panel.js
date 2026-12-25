import { setPanelRaw, setPanelText } from '../../core/panel/panel-copy.js';
import { localizedNotice } from '../../core/panel/panel-status-copy.js';
import { maxClipDuration } from './visual-recording.js';
import { createGifEncoder } from './gif.js';
import { clipCaption, drawVisualOverlays } from './visual-overlays.js';

const captureInterval = 500;
const maxClipBytes = 12 * 1024 * 1024;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function visualControls(document) {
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
  const options = document.getElementById('visual-options');
  const result = document.getElementById('visual-result');
  return { startButton, stopButton, status, preview, download, discard, gifDownload, followNavigation, pointerOverlay, caption, options, result };
}

function bindClipPreview({ preview, download, discard, gifDownload }, clip) {
  function clearClip() {
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
    download.removeAttribute('href');
    gifDownload.removeAttribute('href');
    if (clip.url) URL.revokeObjectURL(clip.url);
    if (clip.animationUrl) URL.revokeObjectURL(clip.animationUrl);
    clip.url = undefined;
    clip.animationUrl = undefined;
    gifDownload.hidden = true;
    preview.hidden = true;
    download.hidden = true;
    discard.hidden = true;
  }

  function showClip(chunks, gif) {
    clearClip();
    clip.url = URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
    preview.src = clip.url;
    download.href = clip.url;
    const animation = gif?.finish();
    if (animation) {
      clip.animationUrl = URL.createObjectURL(animation);
      gifDownload.href = clip.animationUrl;
      gifDownload.hidden = false;
    }
    preview.hidden = false;
    download.hidden = false;
    discard.hidden = false;
  }

  return { clearClip, showClip };
}

function hasRecordingStatus(status) {
  if ('error' in status.dataset) return true;
  return ![undefined, 'visualShareFirst', 'visualReady'].includes(status.dataset.copy);
}

function showRecordingControls({ startButton, followNavigation, pointerOverlay, caption, options, result },
  { current, clip, shared, busy }) {
  startButton.hidden = Boolean(current);
  startButton.disabled = !shared || startButton.hidden || busy;
  options.hidden = startButton.disabled;
  result.hidden = startButton.hidden || !clip.url;
  followNavigation.disabled = options.hidden;
  pointerOverlay.disabled = options.hidden;
  caption.disabled = options.hidden;
  setPanelText(startButton, clip.url ? 'recordAnotherClip' : 'recordClip');
}

function renderRecording(view, controls,
  { current, clip, setStatus }) {
  const shared = Boolean(view?.active?.owner);
  const { startButton, stopButton, status } = controls;
  const moveFocus = current && startButton.ownerDocument.activeElement === startButton;
  showRecordingControls(controls, { current, clip, shared, busy: Boolean(view?.visualActive) });
  stopButton.hidden = !current;
  stopButton.disabled = Boolean(current?.abort.signal.aborted);
  if (moveFocus) stopButton.focus();
  if (!current && !clip.url && !hasRecordingStatus(status)) {
    setStatus(shared ? 'visualReady' : 'visualShareFirst');
  }
}

function startEncoders(media, image, stop) {
  const { canvas } = media;
  canvas.width = image.width;
  canvas.height = image.height;
  const gifScale = Math.min(1, 260 / Math.max(canvas.width, canvas.height));
  media.gifCanvas = new OffscreenCanvas(Math.max(1, Math.round(canvas.width * gifScale)), Math.max(1, Math.round(canvas.height * gifScale)));
  media.gif = createGifEncoder(media.gifCanvas.width, media.gifCanvas.height);
  media.stream = canvas.captureStream(0);
  media.recorder = new MediaRecorder(media.stream, { mimeType: 'video/webm', videoBitsPerSecond: 640_000 });
  const finished = Promise.withResolvers();
  media.recorder.onstop = finished.resolve;
  media.recorder.ondataavailable = ({ data }) => {
    if (data.size && media.bytes + data.size <= maxClipBytes) {
      media.chunks.push(data);
      media.bytes += data.size;
    } else if (data.size) {
      media.outcome = 'visualSizeLimit';
      stop();
    }
  };
  media.recorder.onerror = () => {
    media.outcome = 'visualEncoderStopped';
    finished.resolve();
    stop();
  };
  media.recorder.start(1000);
  media.stopped = finished.promise;
}

function drawRecordingFrame(media, image, { next, run, timeStarted }) {
  const { canvas } = media;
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
  media.stream.getVideoTracks()[0].requestFrame();
  if (performance.now() - media.gifSampleAt >= 850) {
    const sample = media.gifCanvas.getContext('2d', { willReadFrequently: true });
    sample.drawImage(canvas, 0, 0, media.gifCanvas.width, media.gifCanvas.height);
    media.gif.add(sample.getImageData(0, 0, media.gifCanvas.width, media.gifCanvas.height).data);
    media.gifSampleAt = performance.now();
  }
}

function useRecordingImage(media, image, { next, run, timeStarted, stop, signal }) {
  try {
    signal.throwIfAborted();
    if (!media.recorder) startEncoders(media, image, stop);
    drawRecordingFrame(media, image, { next, run, timeStarted });
  } finally {
    image.close();
  }
}

function stopEncoder(media) {
  if (media.recorder?.state === 'recording') media.recorder.stop();
}

function publishRecording(media, { showClip, finishRecording }) {
  media.stream?.getTracks().forEach((track) => track.stop());
  if (media.chunks.length) showClip(media.chunks, media.gif);
  finishRecording(media);
}

async function recordClip(tabId, { run, media }, { send, setStatus, stop, showClip, finishRecording }) {
  try {
    const { id, origin } = await send('visual-start', {
      tabId, followNavigation: run.followNavigation, ...(run.pointerOverlay && { pointerOverlay: true }),
    });
    run.id = id;
    const signal = run.abort.signal;
    signal.throwIfAborted();
    // Recording duration is stored in milliseconds, and the display uses minutes.
    setStatus('visualRecordingLocal', { recording: true, values: { origin, count: maxClipDuration / 60_000 } });
    const timeStarted = performance.now();
    while (!signal.aborted && performance.now() - timeStarted < maxClipDuration && media.bytes < maxClipBytes) {
      const next = await send('visual-frame', { recordingId: id }, signal);
      if (next.skipped) {
        await wait(captureInterval);
        continue;
      }
      const jpeg = Uint8Array.from(atob(next.data), (character) => character.charCodeAt(0));
      const image = await createImageBitmap(new Blob([jpeg], { type: next.mimeType }));
      useRecordingImage(media, image, { next, run, timeStarted, stop, signal });
      await wait(captureInterval);
    }
  } catch (error) {
    if (!run.abort.signal.aborted) {
      media.outcome = 'visualEnded';
      media.error = error.message;
    }
  } finally {
    if (run.id) await send('visual-stop', { recordingId: run.id }).catch(() => {});
    stopEncoder(media);
    if (media.stopped) await media.stopped;
    publishRecording(media, { showClip, finishRecording });
  }
}

/** @param {{ recording?: boolean, values?: import('../../core/sidebar-language.js').MessageValues, error?: string }} [options] */
function setRecordingStatus(status, key, options = {}) {
  const { recording = false, values, error } = options;
  if (error) {
    setPanelRaw(status, localizedNotice(error));
    status.dataset.error = '';
  }
  else {
    setPanelText(status, key, values);
    delete status.dataset.error;
  }
  status.dataset.recording = String(recording);
}

export function bindVisualPanel({ document, send, readView }) {
  const controls = visualControls(document);
  const { startButton, stopButton, discard, status } = controls;
  const clip = {};
  const state = { current: undefined };
  const { clearClip, showClip } = bindClipPreview(controls, clip);
  const setStatus = (key, options) => setRecordingStatus(status, key, options);
  const render = (view) => renderRecording(view, controls, { current: state.current, clip, setStatus });

  function stop() {
    const { current } = state;
    if (!current || current.abort.signal.aborted) return;
    current.abort.abort();
    if (current.id) void send('visual-stop', { recordingId: current.id }).catch(() => {});
    setStatus('visualFinishing');
    render(readView());
  }

  function finishRecording({ chunks, outcome, error }) {
    state.current = undefined;
    setStatus(chunks.length || outcome !== 'visualReadyToDownload' ? outcome : 'visualNoFrames', { error });
    render(readView());
  }

  async function start() {
    const { followNavigation, pointerOverlay, caption } = controls;
    const tabId = readView()?.active?.id;
    if (!tabId || startButton.hidden || readView().visualActive) return;
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported('video/webm')) {
      setStatus('visualWebmUnavailable');
      return;
    }
    const run = {
      abort: new AbortController(), followNavigation: followNavigation.checked,
      pointerOverlay: pointerOverlay.checked, caption: clipCaption(caption.value),
    };
    state.current = run;
    render(readView());
    setStatus('visualStarting', { recording: true });
    const media = { error: undefined, canvas: document.createElement('canvas'), chunks: [], bytes: 0, gifSampleAt: -Infinity,
      outcome: 'visualReadyToDownload' };
    return recordClip(tabId, { run, media }, { send, setStatus, stop, showClip, finishRecording });
  }

  startButton.onclick = start;
  stopButton.onclick = stop;
  discard.onclick = () => {
    clearClip();
    setStatus('visualDiscarded');
    render(readView());
  };

  return { render, stop };
}
