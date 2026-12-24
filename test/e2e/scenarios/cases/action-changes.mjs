import assert from 'node:assert/strict';

const hiddenAnswer =
  'None yet. The tab is in the background, so the action may have worked. Check the page before repeating it.';

async function run(session) {
  const { mcp } = session;
  const { tabId, page } = await session.openFixture('/action-changes');
  const click = async (target) => {
    const { dispatched, changes } = await mcp.call('browser_click', { tabId, ...target });
    assert.equal(dispatched, true);
    return changes;
  };

  const opened = await click({ selector: '#open' });
  assert.equal(opened.controls?.length, 2, `The receipt missed the menu: ${JSON.stringify(opened)}`);
  const [button, item] = opened.controls;
  assert.deepEqual([button.label, button.expanded], ['Open menu', true], 'The receipt missed the opened menu.');
  assert.deepEqual([item.role, item.label], ['menuitem', 'Archive order'], 'The receipt missed the new menu item.');
  assert.deepEqual(opened.shown, ['One action']);
  const chosen = await click({ ref: item.ref });
  assert.deepEqual(chosen, { shown: ['Order archived'] }, 'The ref from the receipt did not work.');

  assert.deepEqual(await click({ selector: '#next' }), { shown: ['2 of 9'], gone: ['1 of 9'] });

  const saved = await click({ selector: '#save' });
  assert.equal(saved.controls?.length, 1, `The receipt missed the rejected field: ${JSON.stringify(saved)}`);
  const [rejected] = saved.controls;
  assert.equal(rejected.label, 'Quantity');
  assert.ok(rejected.message, 'The receipt did not say why the page rejected the field.');

  const typed = await mcp.call('browser_type', { tabId, ref: rejected.ref, text: '12' });
  assert.deepEqual(typed.changes.controls, [{ ref: rejected.ref, role: 'textbox', label: 'Quantity', value: '12' }]);

  const idle = async () => ({
    expected: (await page.evaluate('document.hidden')) ? hiddenAnswer : 'None',
    changes: await click({ selector: '#idle' }),
  });
  const background = await idle();
  assert.equal(background.changes, background.expected);
  await mcp.call('browser_tab', { tabId, action: 'focus' });
  const focused = await idle();
  assert.equal(focused.changes, focused.expected);
}

export const actionChanges = {
  id: 'action-changes',
  title: 'Report what an action changed on the page, with refs for new controls and reasons for rejected fields',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
