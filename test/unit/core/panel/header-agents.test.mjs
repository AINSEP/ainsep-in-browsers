import assert from 'node:assert/strict';
import test from 'node:test';
import { panel } from '../../../fixtures/firefox-panel.mjs';
import { settle } from '../../../fixtures/panel-dom.mjs';

test('the icon-only tabs switch views, report activity, and target Stop by client ID', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  assert.deepEqual([...ui.document.querySelectorAll('.app-header button')].map(({ id }) => id).slice(0, 8), [
    'back-chat',
    'chat-tab',
    'agents-tab',
    'companion-status',
    'activity-tab',
    'clear',
    'stop',
    'more',
  ]);
  for (const [id, label] of [
    ['chat-tab', 'Chat'],
    ['agents-tab', 'Agents'],
  ]) {
    assert.equal(ui.node(id).getAttribute('aria-label'), label);
    assert.ok(ui.node(id).querySelector('svg'));
  }
  assert.equal(ui.node('agents-empty').hidden, false);
  assert.equal(ui.node('agents-active').hidden, true);
  assert.equal(ui.key('chat-tab', 'Tab'), true);
  assert.equal(ui.key('chat-tab', 'ArrowRight'), false);
  assert.equal(ui.document.activeElement, ui.node('agents-tab'));
  assert.equal(ui.node('agents-tab').getAttribute('aria-selected'), 'true');
  assert.equal(ui.node('pane-agents').hidden, false);
  assert.equal(ui.node('pane-chat').hidden, true);
  ui.key('agents-tab', 'Home');
  assert.equal(ui.node('chat-tab').tabIndex, 0);
  ui.key('chat-tab', 'End');
  assert.equal(ui.node('agents-tab').tabIndex, 0);

  const first = {
    id: 'agent:1',
    label: 'Same name',
    acting: true,
    tabs: [{ origin: 'https://fixture.test', tabId: 7 }],
    steps: ['Opened fixture.test'],
  };
  const second = { id: 'agent:2', label: 'Same name', acting: false, tabs: [], steps: [] };
  await ui.refresh({ ...ui.env.state, agents: [first, second] });
  const [firstCard, secondCard] = ui.node('agent-feed').children;
  assert.equal(ui.node('agents-active').hidden, false);
  assert.equal(ui.node('agents-empty').hidden, true);
  assert.equal(firstCard.querySelector('.agent-tabs li').textContent, 'https://fixture.test · Tab 7');
  assert.equal(firstCard.querySelector('.agent-no-tabs').hidden, true);
  assert.equal(secondCard.querySelector('.agent-no-tabs').hidden, false);
  assert.equal(secondCard.querySelector('button').getAttribute('aria-label'), 'Stop Same name');
  secondCard.querySelector('button').click();
  await settle();
  assert.deepEqual(ui.commands().at(-1), { type: 'stop-agent', owner: 'agent:2' });

  await ui.refresh({
    ...ui.env.state,
    agents: [{ ...first, acting: false, steps: [...first.steps, 'Clicked “Save”'] }],
  });
  assert.equal(secondCard.isConnected, false);
  assert.equal(firstCard.querySelector('.agent-steps li:last-child').textContent, 'Clicked “Save”');
  assert.equal(ui.node('agents-active').hidden, true);
  assert.equal(ui.node('agent-feed').firstElementChild, firstCard, 'the existing controls stay in place');
});

test('Stop all is visible for any work and reports a short count summary', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const stop = ui.node('stop');
  assert.equal(stop.hidden, true);
  for (const kind of ['tasks', 'agents', 'workflows', 'recordings']) {
    await ui.refresh({ ...ui.env.state, running: { [kind]: 1 } });
    assert.equal(stop.hidden, false, kind);
  }
  let counts = { agents: 2, recordings: 1 };
  ui.env.respond = ({ type }) => (type === 'stop' ? { result: counts } : ui.defaultReply({ type }));
  stop.click();
  await settle();
  assert.equal(ui.text('stop-message'), 'Stopped 2 agents and 1 recording.');
  assert.equal(ui.node('stop-toast').hidden, false);
  await ui.refresh({ ...ui.env.state, running: { agents: 0, recordings: 0 } });
  assert.equal(stop.hidden, true);
  assert.equal(await ui.clock.run(4000), 1);
  assert.equal(ui.node('stop-toast').hidden, true);
  counts = {};
  stop.click();
  await settle();
  assert.equal(ui.text('stop-message'), 'Nothing was running.');
  ui.click('dismiss-stop');
  assert.equal(await ui.clock.run(4000), 0);
  assert.equal(ui.node('stop-toast').hidden, true);
});

test('one shared tooltip follows hover and keyboard focus, including live status and narrow edges', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const tooltip = ui.node('header-tooltip');
  Object.defineProperty(tooltip, 'offsetWidth', { value: 100 });
  Object.defineProperty(ui.document.documentElement, 'clientWidth', { value: 260 });
  const status = ui.node('companion-status');
  status.getBoundingClientRect = () => ({ left: 240, width: 28, bottom: 32 });
  for (const button of ui.document.querySelectorAll('.app-header .icon-button')) {
    assert.equal(button.hasAttribute('title'), false);
    if (button.hidden) continue;
    ui.event(button.id, 'pointerenter');
    assert.equal(tooltip.textContent, button.getAttribute('aria-label'));
    ui.event(button.id, 'pointerleave');
    assert.equal(tooltip.dataset.visible, 'false');
  }
  ui.event(status.id, 'pointerenter');
  assert.equal(tooltip.style.left, '152px');
  ui.window.dispatchEvent(new ui.window.Event('resize'));
  await ui.refresh({ ...ui.env.state, nativeStatus: 'Connected' });
  assert.equal(tooltip.dataset.visible, 'true');
  assert.equal(tooltip.textContent, 'Companion connected');
  ui.key(status.id, 'Escape');
  assert.equal(tooltip.dataset.visible, 'false');

  const chat = ui.node('chat-tab');
  const matches = t.mock.method(chat, 'matches', () => false);
  ui.event(chat.id, 'focus');
  assert.equal(tooltip.dataset.visible, 'false');
  matches.mock.mockImplementation(() => true);
  ui.event(chat.id, 'focus');
  assert.equal(tooltip.dataset.visible, 'true');
  assert.equal(tooltip.style.left, '8px');
  ui.event(chat.id, 'blur');
  assert.equal(tooltip.dataset.visible, 'false');
  await ui.refresh({ ...ui.env.state, running: { agents: 1 } });
  ui.event('stop', 'pointerenter');
  await ui.refresh({ ...ui.env.state, running: {} });
  assert.equal(tooltip.dataset.visible, 'false');
});
