import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { applyPanelLanguage, resetPanelLanguage } from '../../../../src/core/panel/panel-copy.js';
import { createSidebarTranslator } from '../../../../src/core/sidebar-language.js';
import { bindVisualPanel } from '../../../../src/chrome/visual/visual-panel.js';
import { maxClipDuration } from '../../../../src/chrome/visual/visual-recording.js';

const tab = { id: 7, owner: 'fixture-panel' };
const opened = { id: 'fixture-recording', origin: 'https://fixture.test' };
const imageFrame = { data: 'AQID', mimeType: 'image/jpeg' };
const pointer = {
  position: { x: 0.25, y: 0.5, ageMs: 0 },
  click: { x: 0.75, y: 0.5, ageMs: 100 },
};
const captureInterval = 500;
const maxClipBytes = 12 * 1024 * 1024;

function setGlobal(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  });
}

function fixture(t, reply = () => assert.fail('Unexpected request')) {
  const nodes = Object.fromEntries([
    'start', 'stop', 'status', 'preview', 'download', 'discard', 'download-gif', 'follow', 'pointer', 'caption', 'options', 'result',
  ].map((id) => [id, {
    textContent: id === 'status' ? 'Share a tab to record a local clip.' : '', dataset: {}, value: '', checked: false,
    hidden: ['stop', 'preview', 'download', 'discard', 'download-gif'].includes(id),
    pause: t.mock.fn(), load: t.mock.fn(),
    querySelector() { return null; },
    setAttribute(name, value) {
      if (name === 'data-copy') this.dataset.copy = value;
      else this[name] = value;
    },
    getAttribute(name) { return name === 'data-copy' ? this.dataset.copy : this[name]; },
    removeAttribute(name) {
      if (name === 'data-copy') delete this.dataset.copy;
      else delete this[name];
    },
  }]));
  const state = { view: { active: tab }, images: [], frames: [], urls: new Map(), samples: [], recorders: [], revoked: [] };
  const context = {
    fillRect: t.mock.fn(), drawImage: t.mock.fn(), save: t.mock.fn(), beginPath: t.mock.fn(),
    rect: t.mock.fn(), clip: t.mock.fn(), arc: t.mock.fn(), fill: t.mock.fn(), stroke: t.mock.fn(),
    measureText: (value) => ({ width: value.length * 6 }), fillText: t.mock.fn(), restore: t.mock.fn(),
  };
  const track = { requestFrame: t.mock.fn(() => state.frames.push(now)), stop: t.mock.fn() };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const canvas = { getContext: () => context, captureStream: t.mock.fn(() => stream) };
  const requests = [];
  let now = 0;

  class Recorder {
    static isTypeSupported(mime) { return mime === 'video/webm' && !state.unsupported; }
    constructor(source, options) {
      assert.equal(source, stream);
      state.recorders.push(this);
      this.options = options;
      this.state = 'inactive';
    }
    start(interval) {
      this.interval = interval;
      this.state = 'recording';
    }
    emit(data) { this.ondataavailable({ data }); }
    stop() {
      this.state = 'inactive';
      if (state.finalChunk) this.emit(state.finalChunk);
      this.onstop();
    }
  }
  class GifCanvas {
    constructor(width, height) { Object.assign(this, { width, height }); }
    getContext(kind, options) {
      assert.equal(kind, '2d');
      assert.deepEqual(options, { willReadFrequently: true });
      return {
        drawImage: (source, ...rectangle) => {
          assert.equal(source, canvas);
          state.samples.push([now, ...rectangle]);
        },
        getImageData(...args) {
          const [, , width, height] = args;
          return { data: new Uint8ClampedArray(width * height * 4) };
        },
      };
    }
  }

  const document = {
    getElementById: (id) => nodes[id.replace(/^visual-/, '')],
    createElement: (name) => {
      assert.equal(name, 'canvas');
      return canvas;
    },
  };
  nodes.start.ownerDocument = document;
  nodes.stop.focus = () => { document.activeElement = nodes.stop; };
  setGlobal(t, 'MediaRecorder', Recorder);
  setGlobal(t, 'OffscreenCanvas', GifCanvas);
  setGlobal(t, 'createImageBitmap', async (blob) => {
    assert.equal(blob.type, 'image/jpeg');
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), Uint8Array.of(1, 2, 3));
    const index = state.images.length;
    const [width, height] = state.sizes?.[index] ?? [80, 40];
    const image = { width, height, close: t.mock.fn() };
    state.images.push(image);
    state.onDecode?.();
    return image;
  });
  t.mock.method(URL, 'createObjectURL', (blob) => {
    const url = `blob:fixture-${state.urls.size + 1}`;
    state.urls.set(url, blob);
    return url;
  });
  t.mock.method(URL, 'revokeObjectURL', (url) => state.revoked.push(url));
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (milliseconds = captureInterval) => {
    now += milliseconds;
    t.mock.timers.tick(milliseconds);
    await setImmediate();
  };
  const panel = bindVisualPanel({
    document,
    readView: () => state.view,
    send: async (operation, args, signal) => {
      requests.push({ operation, args, signal });
      return reply(operation, args, signal);
    },
  });
  const requestOperations = () => requests.map(({ operation }) => operation);
  return { panel, nodes, state, canvas, context, track, requests, requestOperations, tick };
}

function normalReply(frame) {
  return (operation, args, signal) => {
    if (operation === 'visual-start') return opened;
    assert.equal(args.recordingId, opened.id);
    if (operation === 'visual-stop') return {};
    assert.equal(operation, 'visual-frame');
    assert.ok(signal instanceof AbortSignal);
    return frame(signal);
  };
}

test('visual controls reflect tab sharing, external activity, and unavailable WebM support', async (t) => {
  const { panel, nodes, state, requests } = fixture(t);
  state.view = undefined;
  panel.render(state.view);
  assert.equal(nodes.status.textContent, 'Share a tab to record a local clip.');
  assert.ok(nodes.start.disabled);
  assert.ok(nodes.follow.disabled);
  assert.ok(nodes.pointer.disabled);
  assert.ok(nodes.caption.disabled);
  assert.ok(nodes.stop.hidden);
  panel.stop();
  await nodes.start.onclick();

  state.view = { active: tab, visualActive: true };
  panel.render(state.view);
  assert.equal(nodes.status.textContent, 'Record a masked clip of the shared tab.');
  assert.ok(nodes.start.disabled);
  await nodes.start.onclick();

  state.view.visualActive = false;
  panel.render(state.view);
  assert.equal(nodes.start.disabled, false);
  state.unsupported = true;
  await nodes.start.onclick();
  assert.equal(nodes.status.textContent, 'WebM recording is unavailable in this browser.');

  const recorder = globalThis.MediaRecorder;
  globalThis.MediaRecorder = undefined;
  await nodes.start.onclick();
  assert.equal(nodes.status.textContent, 'WebM recording is unavailable in this browser.');
  globalThis.MediaRecorder = recorder;
  assert.equal(requests.length, 0);
});

test('recording uses the shared tab, samples the returned frames, and exports then discards both formats', async (t) => {
  let frames = 0;
  const reply = normalReply((signal) => {
    switch (++frames) {
      case 1: return { skipped: true };
      case 2: return { ...imageFrame, pointer };
      case 3:
      case 4: return imageFrame;
      default: return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
  });
  const { panel, nodes, requests, state, canvas, track, context, tick } = fixture(t, reply);
  state.sizes = [[400, 200], [100, 200], [80, 40]];
  state.finalChunk = new Blob(['fixture-webm']);
  nodes.follow.checked = true;
  nodes.pointer.checked = true;
  nodes.caption.value = '  Fixture    caption  ';
  panel.render(state.view);

  nodes.start.ownerDocument.activeElement = nodes.start;
  const recording = nodes.start.onclick();
  assert.equal(nodes.start.ownerDocument.activeElement, nodes.stop);
  assert.equal(nodes.status.textContent, 'Starting recording…');
  assert.equal(nodes.status.dataset.recording, 'true');
  assert.equal(nodes.start.disabled, true);
  assert.equal(nodes.stop.hidden, false);
  assert.equal(nodes.discard.hidden, true);
  assert.equal(nodes.options.hidden, true);
  await nodes.start.onclick();
  await setImmediate();
  assert.equal(nodes.status.textContent, 'Recording https://fixture.test locally · up to 2 minutes');
  assert.deepEqual(requests[0].args, { tabId: tab.id, followNavigation: true, pointerOverlay: true });
  assert.equal(state.images.length, 0);

  await tick();
  assert.deepEqual([canvas.width, canvas.height], [400, 200]);
  assert.deepEqual(canvas.captureStream.mock.calls[0].arguments, [0]);
  assert.deepEqual(state.recorders[0].options, { mimeType: 'video/webm', videoBitsPerSecond: 640_000 });
  assert.equal(state.recorders[0].interval, 1000);
  await tick();
  await tick();
  await tick();
  assert.deepEqual(state.frames, [500, 1000, 1500]);
  assert.deepEqual(state.samples, [[500, 0, 0, 260, 130], [1500, 0, 0, 260, 130]]);
  assert.deepEqual(context.drawImage.mock.calls[1].arguments.slice(1), [150, 0, 100, 200]);
  assert.deepEqual(context.fillText.mock.calls.map(({ arguments: [value] }) => value),
    ['00:00.4', 'Fixture caption', 'Fixture', 'caption', 'Fixture caption']);
  assert.equal(context.arc.mock.callCount(), 2);
  assert.equal(state.images.length, 3, 'each drawn frame decoded one image');
  assert.ok(state.images.every((image) => image.close.mock.callCount() === 1));

  nodes.stop.onclick();
  assert.equal(nodes.stop.disabled, true);
  assert.equal(nodes.status.textContent, 'Finishing clip…');
  nodes.stop.onclick();
  await recording;
  assert.equal(requests.filter(({ operation }) => operation === 'visual-stop').length, 2);
  assert.equal(track.stop.mock.callCount(), 1);
  assert.equal(nodes.status.textContent, 'Clip ready to download.');
  assert.equal(nodes.status.dataset.recording, 'false');
  assert.equal(nodes.stop.hidden, true);
  assert.equal(nodes.preview.hidden, false);
  assert.equal(nodes.options.hidden, false);
  assert.equal(nodes.caption.disabled, false);
  assert.equal(nodes.download.hidden, false);
  assert.equal(nodes['download-gif'].hidden, false);
  assert.equal(nodes.discard.hidden, false);
  const { href: webm } = nodes.download;
  const { href: gif } = nodes['download-gif'];
  assert.equal(nodes.preview.src, webm);
  assert.equal(state.urls.get(webm).type, 'video/webm');
  assert.equal(await state.urls.get(webm).text(), 'fixture-webm');
  assert.equal(state.urls.get(gif).type, 'image/gif');
  assert.equal(await state.urls.get(gif).slice(0, 6).text(), 'GIF89a');

  nodes.discard.onclick();
  assert.deepEqual(state.revoked, [webm, gif]);
  assert.equal(nodes.status.textContent, 'Clip discarded.');
  assert.equal(nodes.preview.hidden, true);
  assert.equal(nodes.download.hidden, true);
  assert.equal(nodes['download-gif'].hidden, true);
  assert.equal(nodes.discard.hidden, true);
  assert.equal(nodes.preview.src, undefined);
  assert.equal(nodes.download.href, undefined);
  assert.equal(nodes['download-gif'].href, undefined);
  assert.equal(nodes.preview.pause.mock.callCount(), 2);
  assert.equal(nodes.preview.load.mock.callCount(), 2);
});

test('cancel while starting releases the eventual recording without requesting a frame', async (t) => {
  const pending = Promise.withResolvers();
  const { nodes, requestOperations } = fixture(t, (operation) => {
    if (operation === 'visual-start') return pending.promise;
    assert.equal(operation, 'visual-stop');
    throw new Error('The recording already ended.');
  });
  const recording = nodes.start.onclick();
  nodes.stop.onclick();
  assert.deepEqual(requestOperations(), ['visual-start']);
  pending.resolve(opened);
  await recording;
  assert.deepEqual(requestOperations(), ['visual-start', 'visual-stop']);
  assert.equal(nodes.status.textContent, 'No frames were captured.');
  assert.equal(nodes.preview.hidden, true);
  assert.equal(nodes.start.disabled, false);
});

test('the duration limit ends a skipped capture without an export', async (t) => {
  const { nodes, requests, requestOperations, tick } = fixture(t, normalReply(() => ({ skipped: true })));
  const recording = nodes.start.onclick();
  await setImmediate();
  await tick(maxClipDuration);
  await recording;
  assert.deepEqual(requestOperations(), ['visual-start', 'visual-frame', 'visual-stop']);
  assert.deepEqual(requests[0].args, { tabId: tab.id, followNavigation: false });
  assert.equal(nodes.status.textContent, 'No frames were captured.');
  assert.equal(nodes.download.hidden, true);
  assert.equal(nodes['download-gif'].hidden, true);
});

test('failed starts report the specific or fallback error and restore the controls', async (t) => {
  let failure = new Error('The shared tab was released.');
  const { nodes, requestOperations } = fixture(t, (operation) => {
    assert.equal(operation, 'visual-start');
    throw failure;
  });
  await nodes.start.onclick();
  assert.equal(nodes.status.textContent, failure.message);
  assert.equal(nodes.start.disabled, false);
  assert.equal(nodes.stop.hidden, true);
  assert.equal(nodes.discard.hidden, true);
  assert.equal(nodes.options.hidden, false);
  failure = new Error();
  await nodes.start.onclick();
  assert.equal(nodes.status.textContent, 'Recording ended.');
  assert.deepEqual(requestOperations(), ['visual-start', 'visual-start']);
});

test('aborting a decoded frame closes the bitmap before starting the encoder', async (t) => {
  const { panel, nodes, state, track, requestOperations } = fixture(t, normalReply(() => imageFrame));
  state.onDecode = panel.stop;
  await nodes.start.onclick();
  assert.equal(state.images[0].close.mock.callCount(), 1);
  assert.equal(state.recorders.length, 0);
  assert.equal(track.stop.mock.callCount(), 0);
  assert.equal(nodes.status.textContent, 'No frames were captured.');
  assert.deepEqual(requestOperations(), ['visual-start', 'visual-frame', 'visual-stop', 'visual-stop']);
});

test('a failed frame can preserve the bytes already encoded without a GIF sample', async (t) => {
  const { nodes, state, context, track, requestOperations } = fixture(t, normalReply(() => imageFrame));
  state.finalChunk = new Blob(['partial-webm']);
  context.drawImage.mock.mockImplementation(() => { throw new Error('Frame could not be drawn.'); });
  await nodes.start.onclick();
  assert.equal(state.images[0].close.mock.callCount(), 1);
  assert.equal(track.stop.mock.callCount(), 1);
  assert.equal(nodes.status.textContent, 'Frame could not be drawn.');
  assert.equal(nodes.preview.hidden, false);
  assert.equal(nodes['download-gif'].hidden, true);
  assert.deepEqual(requestOperations(), ['visual-start', 'visual-frame', 'visual-stop']);
});

test('encoder failure stops the stream and preserves the previous successful clip on retry failure', async (t) => {
  let failStart = false;
  const record = normalReply(() => imageFrame);
  const { nodes, state, tick, track } = fixture(t, (operation, ...args) => {
    if (operation === 'visual-start' && failStart) throw new Error('Camera disabled.');
    return record(operation, ...args);
  });
  const recording = nodes.start.onclick();
  await setImmediate();
  const recorder = state.recorders[0];
  recorder.emit(new Blob());
  recorder.emit(new Blob(['partial-webm']));
  recorder.state = 'inactive';
  recorder.onerror();
  await tick();
  await recording;
  const firstClip = nodes.download.href;
  assert.equal(nodes.status.textContent, 'Chrome stopped the video encoder.');
  assert.equal(await state.urls.get(firstClip).text(), 'partial-webm');
  assert.equal(track.stop.mock.callCount(), 1);

  assert.equal(nodes.start.hidden, false);
  assert.equal(nodes.start.textContent, 'Record another clip');
  assert.equal(nodes.result.hidden, false);
  failStart = true;
  await nodes.start.onclick();
  assert.equal(nodes.status.textContent, 'Camera disabled.');
  assert.equal(nodes.download.hidden, false);
  assert.equal(nodes.download.href, firstClip);
  assert.deepEqual(state.revoked, []);
});

test('a chunk over the size limit stops capture and retries cleanup after a stop error', async (t) => {
  let stopAttempts = 0;
  const record = normalReply(() => imageFrame);
  const { nodes, state, tick } = fixture(t, (operation, ...args) => {
    if (operation === 'visual-stop' && ++stopAttempts === 1) throw new Error('Temporary stop failure.');
    return record(operation, ...args);
  });
  const recording = nodes.start.onclick();
  await setImmediate();
  const recorder = state.recorders[0];
  recorder.emit(new Blob(['within-budget']));
  recorder.emit({ size: maxClipBytes });
  await tick();
  await recording;
  assert.equal(nodes.status.textContent, 'Clip reached its size limit.');
  assert.equal(stopAttempts, 2);
  assert.equal(await state.urls.get(nodes.download.href).text(), 'within-budget');
});

test('reaching the exact size limit finalizes without requesting another frame', async (t) => {
  const { nodes, state, tick, requestOperations } = fixture(t, normalReply(() => imageFrame));
  const recording = nodes.start.onclick();
  await setImmediate();
  state.recorders[0].emit(new Blob([new Uint8Array(maxClipBytes)]));
  await tick();
  await recording;
  assert.equal(nodes.status.textContent, 'Clip ready to download.');
  assert.equal(state.urls.get(nodes.download.href).size, maxClipBytes);
  assert.deepEqual(requestOperations(), ['visual-start', 'visual-frame', 'visual-stop']);
});

test('a displayed recording error updates with the sidebar language', async (t) => {
  const { nodes } = fixture(t, async () => { throw new Error('activeTabChanged'); });
  const mockDocument = {
    documentElement: {},
    querySelectorAll: (selector) => selector === 'template' ? [] : [nodes.status],
  };
  t.after(() => resetPanelLanguage(mockDocument));
  await nodes.start.onclick();
  assert.equal(nodes.status.textContent, 'The active tab changed.');
  const translated = 'Translated recording error';
  applyPanelLanguage(mockDocument, { tag: 'en-XA', dir: 'ltr' }, createSidebarTranslator('en-XA', { activeTabChanged: translated }));
  assert.equal(nodes.status.textContent, translated);
});
