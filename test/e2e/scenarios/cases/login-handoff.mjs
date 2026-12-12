import assert from 'node:assert/strict';
import { assertOutcome, assertToolError } from './helpers.mjs';

export const loginHandoff = {
  id: 'login-handoff',
  title: 'Pause at sign-in, then resume in the new document on the same tab',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, fixture, panel, findPage, waitFor, note }) {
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
        await waitFor(
          () =>
            panel.evaluate(`document.querySelector('#handoffs h2')?.textContent === 'Sign in, then click Continue'`),
          'the sign-in card',
        );
      },
    );
    const waiting = mcp.call('browser_handoff', { tabId, action: 'wait' });
    assertToolError(
      await mcp.callRaw('browser_snapshot', { tabId }),
      'The tab is waiting for you to resume it in the sidebar. Use browser_handoff wait to continue after takeover.',
    );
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
    await mcp.call('browser_handoff', { tabId, action: 'request', reason: 'verification' });
    await waitFor(
      () =>
        panel.evaluate(
          `document.querySelector('#handoffs h2')?.textContent === 'Complete the verification, then click Continue'`,
        ),
      'the verification card',
    );
    const verification = mcp.call('browser_handoff', { tabId, action: 'wait' });
    await panel.click('#handoffs button', { label: 'Continue' });
    assert.deepEqual(await verification, { tabId, status: 'ready' });
    note(
      'The browser displayed Continue, blocked tools during handoff, and resumed on a new document without a click in the sidebar. A second handoff resumed from Continue.',
    );
  },
};
