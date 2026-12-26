import assert from 'node:assert/strict';
import { assertOutcome, buttonRef, waitForPage } from './helpers.mjs';

const prompted = {
  dispatched: 'queued',
  requiresDialog: true,
  observed:
    'The browser is asking whether to leave this page, because changes may not be saved. Use browser_dialog to accept and leave, or dismiss and stay.',
};

function leaveTools(tabId, url) {
  return {
    navigate: { name: 'browser_navigate', args: { tabId, url } },
    reload: { name: 'browser_history', args: { tabId, direction: 'reload' } },
    close: { name: 'browser_tab', args: { tabId, action: 'close' } },
  };
}

// The fixture asks before leaving only after this real click, as Chrome requires.
async function openEdited(session) {
  const opened = await session.openFixture('/dialogs');
  await opened.page.click('#beforeunload');
  await opened.page.evaluate('void (window.stayedOpen = true)');
  return opened;
}

async function leave({ mcp }, tabId, tool) {
  await assertOutcome(mcp, tool, (receipt) => assert.deepEqual(receipt, { tabId, ...prompted }));
}

async function answer({ mcp }, tabId, action) {
  await assertOutcome(mcp, { name: 'browser_dialog', args: { tabId, action } }, (receipt) =>
    assert.deepEqual(receipt, { tabId, dispatched: true, type: 'beforeunload', accepted: action === 'accept' }),
  );
}

async function sharesTab({ mcp }, tabId) {
  const { tabs } = await mcp.call('browser_list_tabs');
  return tabs.some((tab) => tab.tabId === tabId);
}

async function run(session) {
  const { fixture, mcp, openFixture, waitFor } = session;
  const next = fixture.url('/next');

  const { tabId, page } = await openEdited(session);
  const tools = leaveTools(tabId, next);
  for (const [name, tool] of Object.entries(tools)) {
    await leave(session, tabId, tool);
    await answer(session, tabId, 'dismiss');
    assert.equal(await page.evaluate('window.stayedOpen'), true, `Dismissing the prompt did not stop the ${name}.`);
    const { frames } = await mcp.call('browser_snapshot', { tabId });
    assert.ok(frames.length > 0, `The page could not be read after the ${name} was dismissed.`);
  }

  await leave(session, tabId, tools.reload);
  await answer(session, tabId, 'accept');
  await waitFor(() => page.evaluate('window.stayedOpen === undefined'), 'the accepted reload to replace the page');

  await page.click('#beforeunload');
  await leave(session, tabId, tools.navigate);
  await answer(session, tabId, 'accept');
  await waitForPage({ page, waitFor }, next);

  const closing = await openEdited(session);
  await leave(session, closing.tabId, leaveTools(closing.tabId, next).close);
  await answer(session, closing.tabId, 'accept');
  await waitFor(async () => !(await sharesTab(session, closing.tabId)), 'the accepted close to end the share');

  // A page that was used but has nothing to lose is left without a prompt.
  const clean = await openFixture('/');
  await clean.page.click('h1');
  await buttonRef(mcp, clean.tabId);
  const receipt = await mcp.call('browser_navigate', { tabId: clean.tabId, url: next });
  assert.equal(receipt.dispatched, true, 'A page without a leave prompt was not left.');
  await waitForPage({ page: clean.page, waitFor }, next);
}

export const leavePrompt = {
  id: 'leave-prompt',
  title: 'Report and answer the prompt a page shows before it is left',
  // Firefox gives extensions no way to see or answer the prompt.
  browsers: ['chrome'],
  dpr: [1],
  run,
};

async function checkFirefoxDeparture(session, action) {
  const { fixture, mcp, waitFor, panel } = session;
  const { tabId, page } = await openEdited(session);
  const target = fixture.url('/next');
  assert.equal(await panel.evaluate(`browser.tabs.get(${tabId}).then((tab) => tab.incognito)`), false);
  const events = await page.watchPrompt();
  const { name, args } = leaveTools(tabId, target)[action];
  let receipt;
  void mcp.call(name, args).then(
    (reply) => {
      receipt = { reply };
    },
    (error) => {
      receipt = { error };
    },
  );
  const opened = await waitFor(events, `the Firefox ${action} leave prompt`);
  assert.equal(opened.type, 'beforeunload');
  // Keep the prompt open until the tool has replied, allowing the browser time to show it under load.
  const result = await waitFor(() => receipt, 'a tool receipt with the prompt still open', 8000);
  assert.ifError(result.error);
  assert.equal(result.reply.dispatched, 'queued');
  assert.match(result.reply.observed, /answer in the tab/i);
  await page.answerPrompt(false);
  assert.equal(await page.evaluate('window.stayedOpen'), true);
  const { frames } = await mcp.call('browser_snapshot', { tabId });
  assert.ok(frames.length > 0);
  // Leave the test profile able to shut down without opening the fixture's prompt again.
  await page.evaluate('void (window.onbeforeunload = null)');
}

export const firefoxLeavePrompt = {
  id: 'firefox-leave-prompt',
  title: 'Return control to the agent while an ordinary Firefox tab asks whether to leave',
  browsers: ['firefox'],
  keepsDialogs: true,
  dpr: [1],
  async run(session) {
    for (const action of ['navigate', 'reload', 'close']) await checkFirefoxDeparture(session, action);
  },
};
