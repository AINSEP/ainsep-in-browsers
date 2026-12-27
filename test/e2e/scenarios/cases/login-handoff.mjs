import assert from 'node:assert/strict';
import { assertOutcome, assertToolError, handoffPending } from './helpers.mjs';

export const loginHandoff = {
  id: 'login-handoff',
  title: 'Pause at sign-in, then resume in the new document on the same tab',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, fixture, panel, findPage, waitFor, note }) {
    await turnOffAlerts(panel);
    const url = fixture.url('/login');
    const { tabId } = await mcp.call('browser_open', { url });
    const page = await findPage(url);
    await waitFor(() => page.evaluate("document.readyState === 'complete'"), 'the sign-in page');
    const before = await mcp.call('browser_snapshot', { tabId });
    const password = before.frames.flatMap(({ elements }) => elements).find(({ label }) => label === 'Sensitive field');
    assert.equal(password.manual, true, 'the existing credential guard identifies the password control');

    await assertOutcome(
      mcp,
      { name: 'browser_handoff', args: { tabId, action: 'request', reason: 'login' } },
      async ({ status }) => {
        assert.equal(status, 'waiting_for_user');
        // The card shows at once with a button to its tab; the plain address replaces it when that tab reaches the front.
        await waitFor(
          () =>
            panel.evaluate(
              `document.querySelector('#handoffs h2')?.textContent === 'Sign in to continue' && Boolean(document.querySelector('#handoffs p.request-site'))`,
            ),
          'the sign-in card for the front tab',
        );
      },
    );
    const cardButtons = await panel.evaluate(
      "[...document.querySelectorAll('#handoffs button')].map((button) => button.textContent).join()",
    );
    assert.equal(cardButtons, 'Continue,Enable alerts', 'the card offers desktop alerts while they are off');
    const waiting = mcp.call('browser_handoff', { tabId, action: 'wait' });
    assertToolError(await mcp.callRaw('browser_snapshot', { tabId }), handoffPending);
    await page.click('#signed-in');
    assert.deepEqual(await waiting, { tabId, status: 'ready' });
    await assertOutcome(mcp, { name: 'browser_page_text', args: { tabId } }, ({ text }) =>
      assert.match(text, /Welcome to the fixture account/),
    );
    assertToolError(
      await mcp.callRaw('browser_element', { tabId, ref: password.ref }),
      'Stale or unknown element reference. Take a fresh snapshot.',
    );
    await waitFor(() => panel.evaluate("document.querySelector('#handoffs').hidden"), 'the cleared handoff card');
    await resumeFromContinue({ mcp, panel, waitFor }, tabId);
    await reportDone({ mcp, panel, waitFor }, tabId);
    note(
      'The browser displayed Continue, blocked tools during handoff, and resumed on a new document without a click in the sidebar. A second handoff resumed from Continue. With desktop alerts off, the finished task appeared in Activity and the agent was told to report it.',
    );
  },
};

async function turnOffAlerts(panel) {
  assert.equal(
    await panel.evaluate(
      "(globalThis.browser ?? globalThis.chrome).storage.local.get('ainsepDesktopAlerts').then(prefs => prefs.ainsepDesktopAlerts ?? true)",
    ),
    true,
    'desktop alerts start on',
  );
  await panel.evaluate('(globalThis.browser ?? globalThis.chrome).storage.local.set({ ainsepDesktopAlerts: false })');
}

async function resumeFromContinue({ mcp, panel, waitFor }, tabId) {
  await mcp.call('browser_handoff', { tabId, action: 'request', reason: 'verification' });
  await waitFor(
    () => panel.evaluate(`document.querySelector('#handoffs h2')?.textContent === 'Verify to continue'`),
    'the verification card',
  );
  const verification = mcp.call('browser_handoff', { tabId, action: 'wait' });
  await panel.click('#handoffs button', { label: 'Continue' });
  assert.deepEqual(await verification, { tabId, status: 'ready' });
}

async function reportDone({ mcp, panel, waitFor }, tabId) {
  const message = 'The fixture account is ready.';
  await assertOutcome(
    mcp,
    { name: 'browser_handoff', args: { tabId, action: 'done', message } },
    async ({ status, alerted, next }) => {
      assert.equal(status, 'done');
      assert.equal(alerted, false, 'the desktop alerts preference is off');
      assert.match(next, /Enable alerts/);
      await waitFor(
        () => panel.evaluate(`document.querySelector('#activity').textContent.includes('${message}')`),
        'the finished task in Activity',
      );
    },
  );
}
