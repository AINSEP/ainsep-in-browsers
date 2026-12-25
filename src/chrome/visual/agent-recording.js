// WebM samples at the sidebar's half-second interval. A second per GIF frame fits the shared 120-frame encoder.
const captureInterval = 500;
const gifInterval = 1000;

function pause(signal, { setTimer, clearTimer, interval }) {
  return new Promise((resolve) => {
    function done() {
      clearTimer(timer);
      signal.removeEventListener('abort', done);
      resolve(undefined);
    }
    const timer = setTimer(done, interval);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function addFrame(clip, { frame, encode }) {
  const image = await frame(clip.owner, clip.id);
  if (!image.skipped) await encode.add(clip.id, image);
}

async function finishClip(clip, { frame, encode, stopOwned, setTimer, clearTimer }) {
  try {
    while (!clip.abort.signal.aborted) {
      await pause(clip.abort.signal, { setTimer, clearTimer, interval: clip.interval });
      if (!clip.abort.signal.aborted) await addFrame(clip, { frame, encode });
    }
  } catch (error) {
    if (!clip.abort.signal.aborted) clip.note = error.message;
  } finally {
    await stopOwned(clip.owner, clip.id);
  }
  return encode.finish(clip.id);
}

async function startClip(services, owner, { input, signal }) {
  const { browser, controller, start, frame, encode, clips, stopOwned } = services;
  const { tabId, pointer, clicks } = input;
  const scope = await controller.visualScope(tabId, owner);
  signal?.throwIfAborted();
  const { windowId } = await browser.focusTab(tabId);
  await scope.check();
  const { id } = await start({
    ...input,
    owner,
    panel: owner,
    windowId,
    pointerOverlay: pointer || clicks,
    signal,
    preparedScope: scope,
  });
  const interval = input.format === 'gif' ? gifInterval : captureInterval;
  const clip = { id, owner, interval, abort: new AbortController() };
  clips.set(id, clip);
  try {
    signal?.throwIfAborted();
    await encode.start(id, input);
    await addFrame(clip, { frame, encode });
    signal?.throwIfAborted();
    scope.grantSignal.throwIfAborted();
    clip.finished = finishClip(clip, services);
    // The stop and export calls surface encoding failures.
    clip.finished.catch(() => {});
    return { recordingId: id, status: 'recording' };
  } catch (error) {
    clips.delete(id);
    await stopOwned(owner, id);
    await encode.discard(id).catch(() => {});
    throw error;
  }
}

export function bindAgentRecording(ports, timers) {
  const { encode } = ports;
  const clips = new Map();
  const services = { ...ports, ...timers, clips };

  async function call({ input, owner, signal }) {
    const { action, recordingId } = input;
    if (action === 'start') return startClip(services, owner, { input, signal });
    const clip = clips.get(recordingId);
    if (clip?.owner !== owner || !clip.finished) throw new Error('No recording with this ID belongs to this session.');
    clip.abort.abort();
    if (action === 'stop') {
      await clip.finished;
      return { recordingId, status: 'stopped', ...(clip.note && { note: clip.note }) };
    }
    const file = await clip.finished;
    signal?.throwIfAborted();
    return encode.export(recordingId, file, signal);
  }

  function disconnect(owner) {
    for (const [id, clip] of clips) {
      if (clip.owner !== owner) continue;
      clips.delete(id);
      clip.abort.abort();
      void Promise.resolve(clip.finished)
        .catch(() => {})
        .then(() => encode.discard(id))
        .catch(() => {});
    }
  }

  return { call, disconnect };
}
