import { createGifEncoder } from '../visual/gif.js';
import { clipCaption, drawVisualOverlays } from '../visual/visual-overlays.js';

// Match the sidebar's clip resolution, bitrate and storage budget.
const gifEdge = 260;
const webmBitrate = 640_000;
const maxClipBytes = 12 * 1024 * 1024;
// GIF delays are measured in centiseconds, so 100 matches the one-second sampling interval.
const gifDelay = 100;

function drawFrame(canvas, image, overlays) {
  const context = canvas.getContext('2d');
  const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  const frame = { x: (canvas.width - width) / 2, y: (canvas.height - height) / 2, width, height };
  context.fillStyle = '#14201e';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, frame.x, frame.y, width, height);
  drawVisualOverlays(context, frame, overlays);
}

function gifEncoder(canvas) {
  const scale = Math.min(1, gifEdge / Math.max(canvas.width, canvas.height));
  canvas.width = Math.max(1, Math.round(canvas.width * scale));
  canvas.height = Math.max(1, Math.round(canvas.height * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const gif = createGifEncoder(canvas.width, canvas.height);
  return {
    sample: () => gif.add(context.getImageData(0, 0, canvas.width, canvas.height).data, gifDelay),
    finish: () => gif.finish(),
  };
}

function webmEncoder(canvas, MediaRecorder) {
  const stream = canvas.captureStream(0);
  const [track] = stream.getVideoTracks();
  const chunks = [];
  const done = Promise.withResolvers();
  const recorder = new MediaRecorder(stream, { mimeType: 'video/webm', videoBitsPerSecond: webmBitrate });
  let bytes = 0;
  recorder.ondataavailable = ({ data }) => {
    chunks.push(data);
    bytes += data.size;
  };
  recorder.onstop = () => done.resolve(new Blob(chunks, { type: 'video/webm' }));
  recorder.onerror = () => done.reject(new Error('The WebM encoder stopped.'));
  done.promise.catch(() => {});
  // Request chunks every second so the existing clip budget can be checked as it grows.
  recorder.start(1000);
  return {
    sample() {
      if (bytes >= maxClipBytes) throw new Error('Clip reached its size limit.');
      track.requestFrame();
    },
    async finish() {
      try {
        if (recorder.state === 'recording') recorder.stop();
        return await done.promise;
      } finally {
        track.stop();
      }
    },
  };
}

function startMedia({ document, MediaRecorder }, clip, image) {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  clip.canvas = canvas;
  clip.media = clip.format === 'gif' ? gifEncoder(canvas) : webmEncoder(canvas, MediaRecorder);
}

async function appendFrame(ports, clip, frame) {
  const bytes = Uint8Array.from(atob(frame.data), (value) => value.charCodeAt(0));
  const image = await ports.createImageBitmap(new Blob([bytes], { type: frame.mimeType }));
  try {
    if (!clip.media) startMedia(ports, clip, image);
    const { pointer, clicks, caption, startAt } = clip;
    const markers = { position: pointer && frame.pointer?.position, click: clicks && frame.pointer?.click };
    drawFrame(clip.canvas, image, { pointer: markers, caption, elapsedMs: ports.now() - startAt });
    clip.media.sample();
  } finally {
    image.close();
  }
}

export function createClipEncoder(ports) {
  const clips = new Map();

  async function finish(clip) {
    const blob = await clip.media?.finish();
    if (!blob?.size) throw new Error('No recording frames were captured.');
    const { type: mimeType, size: bytes } = blob;
    const url = ports.url.createObjectURL(blob);
    clip.url = url;
    return { bytes, mimeType, url };
  }

  return async function encode({ operation, id, input, frame }) {
    if (operation === 'start') {
      clips.set(id, { ...input, caption: clipCaption(input.caption ?? ''), startAt: ports.now() });
      return {};
    }
    const clip = clips.get(id);
    if (operation === 'discard') {
      clips.delete(id);
      if (clip?.url) ports.url.revokeObjectURL(clip.url);
      else await clip?.media?.finish();
      return {};
    }
    if (!clip) throw new Error('The recording encoder was closed.');
    if (operation === 'add') {
      await appendFrame(ports, clip, frame);
      return {};
    }
    return finish(clip);
  };
}
