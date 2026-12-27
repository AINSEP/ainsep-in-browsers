import assert from 'node:assert/strict';
import test from 'node:test';
import { panel } from '../../../fixtures/firefox-panel.mjs';
import { ownedTab, panelState, settle } from '../../../fixtures/panel-dom.mjs';

test('a hovered tooltip closes on Escape elsewhere and focus can move within a popup', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  ui.node('agents-tab').focus();
  ui.event('more', 'pointerenter');
  ui.key('agents-tab', 'Escape');
  assert.equal(ui.node('header-tooltip').dataset.visible, 'false');
  ui.node('more').focus();
  ui.click('more');
  ui.node('settings-tab').focus();
  ui.node('workflows-tab').focus();
  assert.equal(ui.node('panel-menu').hidden, false);
  ui.node('agents-tab').focus();
  assert.equal(ui.node('panel-menu').hidden, true);
  assert.equal(ui.node('more').getAttribute('aria-expanded'), 'false');
  assert.equal(ui.document.activeElement.id, 'agents-tab');
});

test('a same-tab navigation invalidates an outline and any late snapshot', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const snapshot = { frames: [{ elements: [{ role: 'button', label: 'Old page' }] }] };
  ui.env.respond = ({ type }) => (type === 'call' ? { result: snapshot } : ui.defaultReply({ type }));
  ui.click('inspect');
  await settle();
  assert.equal(ui.node('page-outline').hidden, false);
  ui.env.respond = ({ type }) => (type === 'call' ? undefined : ui.defaultReply({ type }));
  ui.click('inspect');
  const { id } = ui.messages.at(-1);
  await ui.refresh(panelState({ active: { ...ownedTab, documentRevision: 1 } }));
  assert.equal(ui.node('page-outline').hidden, true);
  ui.channels[0].receive({ id, result: snapshot });
  await settle();
  assert.equal(ui.node('page-outline').hidden, true);
});

test('shortcut saves lock until settlement without closing a newly opened editor', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  ui.env.respond = () => undefined;
  ui.click('new-shortcut');
  const submit = () => ui.event('shortcut-editor', 'submit');
  submit();
  submit();
  assert.equal(ui.commands().length, 1);
  ui.channels[0].receive({ id: ui.messages.at(-1).id, error: 'Retry' });
  await settle();
  submit();
  assert.equal(ui.commands().length, 2);
  ui.click('cancel-shortcut');
  ui.click('new-shortcut');
  ui.channels[0].receive({ id: ui.messages.at(-1).id, result: {} });
  await settle();
  assert.equal(ui.node('shortcut-editor').hidden, false);
  assert.equal(ui.node('shortcut-editor').querySelector('button[type=submit]').disabled, false);
});

test('a single response before each disconnect does not reset reconnect backoff', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  for (const delay of [30, 60, 120]) {
    ui.channels.at(-1).receive({ event: 'changed' });
    ui.channels.at(-1).close();
    if (delay > 30) assert.equal(await ui.clock.run(30), 0, 'queued updates respect the backoff');
    assert.equal(await ui.clock.run(1000), 0, 'a closed channel never resets the retry delay');
    assert.equal(await ui.clock.run(delay), 1);
    assert.equal(ui.messages.at(-1).type, 'state');
  }
  await ui.refresh(panelState());
  assert.equal(await ui.clock.run(1000), 1);
  ui.channels.at(-1).close();
  assert.equal(await ui.clock.run(30), 1);
});
