import assert from 'node:assert/strict';
import { assertToolError, elementRef, mainFrame } from './helpers.mjs';

// Exceed the former prompt-text cap on a real page.
const promptReply = 'Fixture reply '.repeat(40);
const dialogs = [
  { type: 'alert', action: 'accept', outcome: 'Alert closed' },
  { type: 'confirm', action: 'dismiss', outcome: 'Confirm: false' },
  { type: 'prompt', action: 'accept', outcome: 'Prompt: ' + promptReply, text: promptReply },
];

function dialog(session, tabId, { action, text }) {
  return session.mcp.call('browser_dialog', { tabId, action, ...(text !== undefined && { text }) });
}

async function answerDialog(session, tabId, { type, message, action, text, outcome }) {
  const status = await dialog(session, tabId, { action: 'status' });
  assert.equal(status.tabId, tabId, 'Dialog status identified the wrong tab.');
  assert.equal(status.watching, true, 'The dialog watcher stopped while the dialog was open.');
  assert.equal(status.untrustedPageContent, true, 'Dialog status did not mark the message as untrusted.');
  const { id, ...details } = status.dialog;
  assert.match(
    id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    'The observed dialog has a UUID.',
  );
  assert.deepEqual(details, { type, message, manual: false }, 'Unexpected observed dialog details.');
  const receipt = await dialog(session, tabId, { action, text });
  assert.deepEqual(
    receipt,
    { tabId, dispatched: true, type, accepted: action === 'accept' },
    `Unexpected ${type} response receipt.`,
  );
  await session.waitFor(
    () => session.page.evaluate(`document.querySelector('#outcome').textContent === ${JSON.stringify(outcome)}`),
    `the page to report "${outcome}"`,
  );
  assert.deepEqual(
    await dialog(session, tabId, { action: 'status' }),
    { tabId, watching: true, dialog: null, untrustedPageContent: true },
    'The handled dialog was still reported by the watcher.',
  );
}

async function exerciseDialogs(session, tabId) {
  const frame = await mainFrame(session, tabId);
  for (const { type, action, text, outcome } of dialogs) {
    const description = `Open fixture ${type}`;
    const ref = elementRef(frame, description);
    const { downloadWatchId, ...clicked } = await session.mcp.call('browser_click', { tabId, ref });
    assert.ok(downloadWatchId);
    assert.deepEqual(
      clicked,
      {
        tabId,
        action: 'click',
        dispatched: 'queued',
        requiresDialog: true,
        observed: 'Chrome opened a JavaScript dialog. Handle it before continuing.',
      },
      `The ${type} click did not return the dialog interruption receipt.`,
    );
    await answerDialog(session, tabId, { type, message: `Fixture ${type}`, action, text, outcome });
  }
}

async function armCaptureAlert(session, tabId) {
  const worker = await session.worker();
  // Forward the capture command and hold its reply until the fixture alert closes. The alert opens only during the recheck.
  const armed = await worker.evaluate(`(() => {
    const api = chrome.debugger;
    const send = api.sendCommand;
    api.sendCommand = async (target, method, ...args) => {
      const capture = send.call(api, target, method, ...args);
      if (target.tabId !== ${JSON.stringify(tabId)} || method !== 'Page.captureScreenshot') return capture;
      api.sendCommand = send;
      const alert = chrome.scripting.executeScript({
        target: { tabId: target.tabId },
        world: 'MAIN',
        func: () => new Promise((done) => {
          setTimeout(() => {
            window.openFixtureCaptureAlert();
            done();
          });
        }),
      });
      const [image] = await Promise.all([capture, alert]);
      return image;
    };
    return api.sendCommand !== send;
  })()`);
  assert.equal(armed, true, 'Chrome did not arm the fixture timer for the next screenshot command.');
}

async function interruptedPointer(session, tabId, { screenshotId, point }) {
  // Keep the assertion well below the harness MCP timeout and the companion's ordinary action deadline.
  const limitMs = 10_000;
  const started = performance.now();
  let timer;
  try {
    const raw = await Promise.race([
      session.mcp.callRaw('browser_pointer', { tabId, screenshotId, gesture: 'click', point }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('The pointer recheck hung for 10 seconds after arming the alert.')),
          limitMs,
        );
      }),
    ]);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < limitMs, `The interrupted pointer took ${Math.round(elapsed)} ms to return.`);
    assertToolError(raw, 'A JavaScript dialog opened before any pointer input was sent. Handle it before continuing.');
  } finally {
    clearTimeout(timer);
  }
}

async function exercisePointer(session, tabId) {
  const { screenshotId } = await session.mcp.call('browser_screenshot', { tabId });
  assert.ok(screenshotId, 'The viewport screenshot did not return a screenshotId for pointer input.');
  const point = await session.page.evaluate(`(() => {
    const { left, top, width, height } = document.querySelector('#pointer').getBoundingClientRect();
    return { x: Math.floor(left + width / 2), y: Math.floor(top + height / 2) };
  })()`);
  await armCaptureAlert(session, tabId);
  await interruptedPointer(session, tabId, { screenshotId, point });
  await answerDialog(session, tabId, {
    type: 'alert',
    message: 'Fixture capture alert',
    action: 'accept',
    outcome: 'Capture alert closed',
  });
  assert.equal(
    await session.page.evaluate("document.querySelector('#pointer-count').textContent"),
    '0',
    'The interrupted screenshot pointer clicked the fixture.',
  );
}

async function run(scenario) {
  const { tabId, page } = await scenario.openFixture('/leased-dialogs');
  const session = { ...scenario, page };
  assert.deepEqual(
    await dialog(session, tabId, { action: 'watch' }),
    { tabId, watching: true, expiresInMs: 90_000 },
    'The dialog tracker did not acquire its watcher lease.',
  );
  await session.mcp.call('browser_tab', { tabId, action: 'focus' });
  await exerciseDialogs(session, tabId);
  await exercisePointer(session, tabId);
  assert.deepEqual(
    await dialog(session, tabId, { action: 'stop' }),
    { tabId, watching: false },
    'The dialog watcher did not stop.',
  );
  const description = 'Click after dialog';
  const ref = elementRef(await mainFrame(session, tabId), description);
  // A native click has to acquire a new operation lease after the watch and the pointer recheck are finished.
  const clicked = await session.mcp.call('browser_click', { tabId, ref, gesture: 'click' });
  assert.equal(clicked.dispatched, true, 'The debugger could not dispatch a native click after closing both leases.');
  assert.equal(
    await session.page.evaluate("document.querySelector('#after-count').textContent"),
    '1',
    'The follow-up click did not reach the fixture exactly once.',
  );
}

export const dialogsAndLeases = {
  id: 'dialogs-and-leases',
  title: 'Handle JavaScript dialogs and release the interrupted screenshot-pointer lease',
  browsers: ['chrome'],
  dpr: [1],
  run,
};
