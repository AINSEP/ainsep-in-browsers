// WebM samples at the sidebar's half-second interval. GIF frames are a second apart, which keeps long clips small.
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
  const signal = AbortSignal.any([clip.abort.signal, clip.grantSignal]);
  try {
    while (!signal.aborted) {
      await pause(signal, { setTimer, clearTimer, interval: clip.interval });
      if (!signal.aborted) await addFrame(clip, { frame, encode });
    }
  } catch (error) {
    if (!signal.aborted) clip.note = error.message;
  } finally {
    if (clip.grantSignal.aborted) clip.note = 'The recorded tab was closed or stopped being shared.';
    await stopOwned(clip.owner, clip.id);
  }
  return encode.finish(clip.id);
}

async function startClip(services, owner, { input, signal, sessionKey }) {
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
  const clip = { id, owner, interval, grantSignal: scope.grantSignal, abort: new AbortController() };
  clips.set(id, clip);
  try {
    signal?.throwIfAborted();
    await encode.start(id, { ...input, ...(sessionKey && { sessionKey }) });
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

async function recoverClip(services, recordingId, { owner, sessionKey }) {
  if (!sessionKey) return undefined;
  const finished = services.encode.recover(recordingId, sessionKey);
  await finished;
  const existing = services.clips.get(recordingId);
  if (existing) return existing;
  const clip = {
    owner,
    abort: new AbortController(),
    finished,
    note: 'The browser background restarted. The recording contains the frames captured before it restarted.',
  };
  services.clips.set(recordingId, clip);
  return clip;
}

export function bindAgentRecording(ports, timers) {
  const { encode } = ports;
  const clips = new Map();
  const services = { ...ports, ...timers, clips };

  async function call({ input, owner, signal, sessionKey }) {
    const { action, recordingId } = input;
    if (action === 'start') return startClip(services, owner, { input, signal, sessionKey });
    const clip = clips.get(recordingId) ?? (await recoverClip(services, recordingId, { owner, sessionKey }));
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

  function interrupt(id) {
    const clip = clips.get(id);
    if (!clip) return;
    clip.note = 'The recording was interrupted because the browser debugger disconnected.';
    clip.abort.abort();
  }

  return { call, disconnect, interrupt };
}
