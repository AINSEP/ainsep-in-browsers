import assert from 'node:assert/strict';
import test from 'node:test';
import { panel } from '../../../fixtures/firefox-panel.mjs';
import { deferred, settle } from '../../../fixtures/panel-dom.mjs';

test('the icon-only tabs switch views, report activity, and target Stop by client ID', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  assert.deepEqual(
    [...ui.document.querySelectorAll('.header-bar .icon-button')].map(({ id }) => id),
    ['back-main', 'companion-status', 'stop', 'more'],
  );
  for (const [id, label] of [
    ['agents-tab', 'Agents'],
    ['chat-tab', 'Chat'],
    ['keys-tab', 'API keys'],
    ['activity-tab', 'Activity'],
    ['settings-nav-tab', 'Settings'],
  ]) {
    assert.equal(ui.node(id).getAttribute('aria-label'), label);
    assert.ok(ui.node(id).querySelector('svg'));
  }
  assert.equal(ui.node('pane-agents').hidden, false, 'Agents opens by default');
  assert.equal(ui.node('agents-empty').hidden, false);
  assert.equal(ui.node('agents-empty').querySelector('h3').textContent, 'Ready when you are');
  assert.match(ui.text('agents-empty'), /signed-in browser/u);
  const docs = ui.node('agents-empty').querySelector('a');
  assert.equal(docs.textContent.trim(), 'How to connect an agent');
  assert.match(docs.href, /\/docs\/companion\.md$/u);
  assert.equal(ui.node('agents-active').hidden, true);
  assert.equal(ui.key('chat-tab', 'Tab'), true);
  assert.equal(ui.key('chat-tab', 'ArrowLeft'), false);
  assert.equal(ui.document.activeElement, ui.node('agents-tab'));
  assert.equal(ui.node('agents-tab').getAttribute('aria-selected'), 'true');
  assert.equal(ui.node('pane-agents').hidden, false);
  assert.equal(ui.node('pane-chat').hidden, true);
  ui.key('agents-tab', 'End');
  assert.equal(ui.node('settings-nav-tab').tabIndex, 0);
  ui.key('settings-nav-tab', 'Home');
  assert.equal(ui.node('agents-tab').tabIndex, 0);

  ui.key('agents-tab', 'ArrowRight');
  assert.equal(ui.node('chat-tab').tabIndex, 0);
  ui.key('chat-tab', 'Home');

  const first = {
    id: 'agent:1',
    label: 'Same name',
    acting: true,
    tabs: [{ origin: 'https://fixture.test', tabId: 1817650413 }],
    steps: ['Opened fixture.test'],
  };
  const second = { id: 'agent:2', label: 'Same name', acting: false, tabs: [], steps: [] };
  await ui.refresh({ ...ui.env.state, agents: [first, second] });
  const [firstCard, secondCard] = ui.node('agent-feed').children;
  assert.equal(ui.node('agents-active').hidden, false);
  assert.equal(ui.node('agents-empty').hidden, true);
  const shared = firstCard.querySelector('.agent-tabs button');
  assert.equal(shared.getAttribute('aria-label'), 'https://fixture.test · Tab 1817650413');
  assert.equal(shared.lastElementChild.textContent, 'Tab 1817650413');
  assert.equal(firstCard.querySelector('.agent-no-tabs').hidden, true);
  assert.equal(secondCard.querySelector('.agent-no-tabs').hidden, false);
  const stopOne = secondCard.querySelector('button');
  assert.equal(stopOne.getAttribute('aria-label'), 'Stop Same name');
  assert.equal(stopOne.title, 'Stop Same name', 'an icon-only button names itself on hover');
  assert.equal(stopOne.textContent.trim(), '');
  await ui.refresh({
    ...ui.env.state,
    agents: [first, second],
    handoffs: [{ id: 'handoff', tabId: first.tabs[0].tabId }],
  });
  assert.equal(firstCard.querySelector('.agent-status').textContent, 'Waiting for you');
  assert.equal(secondCard.querySelector('.agent-status').textContent, 'Connected');
  assert.equal(ui.node('agents-waiting').textContent, '1 waiting');
  assert.equal(ui.node('agents-resume-note').hidden, false);
  assert.equal(ui.node('agents-resume-note').textContent, 'The agent will resume after you click Continue.');
  assert.equal(ui.node('agents-working').hidden, true);
  await ui.refresh({ ...ui.env.state, agents: [first, second], handoffs: [] });
  assert.equal(firstCard.querySelector('.agent-status').textContent, 'Working');
  assert.equal(ui.node('agents-waiting').hidden, true);
  assert.equal(ui.node('agents-resume-note').hidden, true);
  secondCard.querySelector('button').click();
  await settle();
  assert.deepEqual(ui.commands().at(-1), { type: 'stop-agent', owner: 'agent:2' });

  await ui.refresh({
    ...ui.env.state,
    agents: [{ ...first, acting: false, steps: [...first.steps, 'Clicked “Save”'] }],
  });
  assert.equal(secondCard.isConnected, false);
  assert.equal(firstCard.querySelector('.agent-steps li:last-child').textContent, 'Clicked “Save”');
  await ui.refresh({ ...ui.env.state, agents: [{ ...first, acting: false, steps: ['Started again'] }] });
  assert.equal(firstCard.querySelector('.agent-steps').textContent, 'Started again');
  assert.equal(ui.node('agents-active').hidden, true);
  assert.equal(ui.node('agent-feed').firstElementChild, firstCard, 'the existing controls stay in place');
});

test('the designed links and state words lead where they say', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  await ui.refresh({ ...ui.env.state, nativeStatus: 'Disconnected' });
  assert.equal(ui.node('companion-status').textContent.trim(), 'Not connected');
  assert.equal(ui.node('agents-lead').textContent, 'Start a task in an MCP client to see its browser actions here.');
  await ui.refresh({ ...ui.env.state, nativeStatus: 'Connected' });
  assert.match(ui.text('agents-lead'), /^Your companion is connected\./u);
  ui.click('view-activity');
  assert.equal(ui.node('pane-activity').hidden, false);
  assert.equal(ui.document.activeElement, ui.node('activity-heading'));
  ui.click('settings-workflows');
  ui.click('check-alerts-hint');
  assert.equal(ui.node('pane-settings').hidden, false);
  assert.equal(ui.document.activeElement, ui.node('settings-heading'));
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

test('without a saved key the chat composer is off and points to the API keys tab', async (t) => {
  const ui = await panel(t);
  const workflows = { items: [{ id: 'prompt', kind: 'prompt', name: 'Read a page' }], running: [] };
  const chat = { running: true, messages: [{ role: 'error', text: 'Provider setup needed' }] };
  ui.env.state = { ...ui.env.state, nativeStatus: 'Connected', workflows, chat };
  await ui.clock.run(30);
  ui.click('chat-tab');
  const prompt = ui.node('prompt');
  assert.equal(prompt.placeholder, 'Add an API key to chat');
  assert.equal(prompt.disabled, true);
  ui.node('chat-tab').focus();
  prompt.focus();
  assert.equal(ui.document.activeElement, ui.node('chat-tab'));
  assert.equal(ui.node('pane-chat').hidden, false);
  for (const id of ['compose-actions', 'clear', 'task-controls', 'notice']) {
    assert.equal(ui.node(id).hidden, true, id);
  }
  assert.equal(ui.node('notice-keys'), null);
  assert.doesNotMatch(ui.text('panel-menu'), /API keys/u);
  assert.equal(ui.ports.storage.session.get.mock.callCount(), 0);
  assert.doesNotMatch(ui.text('workflow-list'), /Run prompt/u);
  prompt.value = 'Do work';
  ui.event('prompt-form', 'submit');
  assert.deepEqual(ui.commands(), []);
  assert.equal(ui.node('chat-add-key').hidden, false);
  ui.click('chat-add-key');
  assert.equal(ui.node('pane-keys').hidden, false);
  assert.equal(ui.node('keys-tab').getAttribute('aria-selected'), 'true');
  assert.equal(ui.document.activeElement, ui.node('keys-heading'));
});

test('remembers the main view independently of Activity and Settings', async (t) => {
  let preference = 'settings';
  const storage = {
    local: {
      get: async () => ({ ainsepSidebarTab: preference }),
      set: t.mock.fn(async ({ ainsepSidebarTab }) => {
        preference = ainsepSidebarTab;
      }),
    },
  };
  const ui = await panel(t, { ports: { storage } });
  await settle();
  assert.equal(ui.node('pane-agents').hidden, false, 'Only a valid main tab can be restored');
  ui.click('chat-tab');
  ui.click('activity-tab');
  ui.click('activity-tab');
  assert.equal(ui.document.activeElement, ui.node('activity-heading'));
  assert.equal(ui.node('activity-tab').getAttribute('aria-selected'), 'true');
  ui.click('settings-tab');
  ui.click('back-main');
  assert.equal(ui.node('pane-chat').hidden, false);
  assert.equal(storage.local.set.mock.callCount(), 1);
  const reopened = await panel(t, { ports: { storage } });
  await settle();
  assert.equal(reopened.node('pane-chat').hidden, false);
  assert.equal(reopened.node('chat-tab').getAttribute('aria-selected'), 'true');
});

test('a late preference read does not override a new tab pick, even when saving fails', async (t) => {
  const read = deferred();
  const set = t.mock.fn(async () => {
    throw new Error('Preferences are read-only');
  });
  const ui = await panel(t, { ports: { storage: { local: { get: () => read.promise, set } } } });
  ui.click('agents-tab');
  read.resolve({ ainsepSidebarTab: 'chat' });
  await settle();
  assert.equal(ui.node('pane-agents').hidden, false);
  assert.deepEqual(set.mock.calls[0].arguments, [{ ainsepSidebarTab: 'agents' }]);
});

test('Agents remains usable if the saved tab cannot be read', async (t) => {
  const read = deferred();
  const ui = await panel(t, { ports: { storage: { local: { get: () => read.promise } } } });
  read.reject(new Error('Preferences unavailable'));
  await settle();
  assert.equal(ui.node('pane-agents').hidden, false);
  assert.equal(ui.node('notice').hidden, true);
});

test('the shared-tab button activates the exact tab that is waiting for a handoff', async (t) => {
  const tabId = 1817650413;
  const focusTab = t.mock.fn(async () => {});
  const ui = await panel(t, { ports: { browser: { focusTab } } });
  await ui.clock.run(30);
  const agents = [
    { id: 'agent:1', label: 'Notes', acting: false, tabs: [{ origin: 'https://fixture.test', tabId }], steps: [] },
  ];
  const handoffs = [{ id: 'handoff', tabId, origin: 'https://fixture.test', reason: 'payment' }];
  const next = { ...ui.env.state, agents, handoffs };
  await ui.refresh(next);
  assert.equal(ui.node('handoffs').hidden, false, 'a request from a tab behind is listed');
  ui.node('handoffs').querySelector('button.request-site').click();
  await settle();
  assert.deepEqual(focusTab.mock.calls[0].arguments, [tabId]);
  const control = ui.node('agent-feed').querySelector('.agent-tab');
  control.click();
  await settle();
  assert.deepEqual(focusTab.mock.calls[1].arguments, [tabId]);
  ui.env.state = { ...next, active: { id: tabId, attachments: [] } };
  await ui.clock.run(30);
  assert.equal(ui.node('handoffs').querySelector('button.request-site'), null, 'the front tab needs no link');
  focusTab.mock.mockImplementation(async () => {
    throw new Error('Tab closed');
  });
  control.click();
  await settle();
  assert.equal(ui.text('notice-message'), 'Could not open that tab.');
});

test('agent tab changes preserve focus on the same tab or its agent heading', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const first = { origin: 'https://fixture.test', tabId: 17 };
  const next = { origin: 'https://another-fixture.test', tabId: 28 };
  const agent = { id: 'agent:1', label: 'Notes', steps: [], acting: false };
  const refresh = (tabs) => ui.refresh({ ...ui.env.state, agents: [{ ...agent, tabs }] });
  const card = () => ui.node('agent-feed').firstElementChild;
  await refresh([first]);
  const tab = card().querySelector('.agent-tab');
  tab.focus();
  await refresh([next, first]);
  assert.notEqual(ui.document.activeElement, tab);
  assert.equal(ui.document.activeElement, card().querySelector('.agent-tabs li:last-child button'));
  await refresh([next]);
  assert.equal(ui.document.activeElement, card().querySelector('h3'));
  await ui.refresh({ ...ui.env.state, agents: [] });
  assert.equal(ui.document.activeElement, ui.node('agents-heading'));
});

test('reacts to storage.watch updates for ainsepSidebarTab without interrupting non-main views', async (t) => {
  let preference = 'agents';
  const listeners = [];
  const notify = (changed) => {
    for (const listener of listeners) listener(changed);
  };
  const storage = {
    local: {
      get: async () => ({ ainsepSidebarTab: preference }),
      set: t.mock.fn(async ({ ainsepSidebarTab }) => {
        preference = ainsepSidebarTab;
      }),
      watch: (listener) => {
        listeners.push(listener);
        return () => {};
      },
    },
  };
  const ui = await panel(t, { ports: { storage } });
  await settle();
  assert.equal(ui.node('pane-agents').hidden, false);

  preference = 'chat';
  ui.node('agents-heading').focus();
  notify({ otherSetting: { newValue: true } });
  await settle();
  assert.equal(ui.node('pane-agents').hidden, false, 'Unrelated storage keys do not switch tabs');

  notify({ ainsepSidebarTab: { newValue: 'chat' } });
  await settle();
  assert.equal(ui.node('pane-chat').hidden, false);
  assert.equal(ui.node('chat-tab').getAttribute('aria-selected'), 'true');
  assert.equal(ui.document.activeElement, ui.node('chat-tab'));

  notify({ ainsepSidebarTab: { newValue: 'chat' } });
  await settle();
  assert.equal(ui.node('pane-chat').hidden, false, 'A duplicate tab change is ignored');

  preference = 'agents';
  notify({ ainsepSidebarTab: { newValue: 'agents' } });
  await settle();
  assert.equal(ui.document.activeElement, ui.node('agents-heading'), 'Focus moves from the previously selected tab');
  ui.node('companion-status').focus();
  preference = 'chat';
  notify({ ainsepSidebarTab: { newValue: 'chat' } });
  await settle();
  assert.equal(ui.document.activeElement, ui.node('companion-status'), 'Focus outside the previous view stays put');

  ui.click('settings-tab');
  assert.equal(ui.node('pane-settings').hidden, false);
  preference = 'agents';
  notify({ ainsepSidebarTab: { newValue: 'agents' } });
  await settle();
  assert.equal(ui.node('pane-settings').hidden, false, 'External tab updates do not leave Settings');
  ui.click('back-main');
  assert.equal(ui.node('pane-agents').hidden, false);
  assert.equal(ui.node('agents-tab').getAttribute('aria-selected'), 'true');
});

test('Follow stays focused on the same card and sends the next pressed state', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const agent = { id: 'agent:one', label: 'Agent One', tabs: [], steps: [] };
  await ui.refresh({ ...ui.env.state, agents: [agent] });
  const button = ui.document.querySelector('.agent-follow');
  assert.equal(button.textContent.trim(), 'Follow');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(button.getAttribute('aria-label'), 'Follow Agent One');
  assert.equal(button.classList.contains('primary'), false, 'an offer to follow is an outline button');
  assert.equal(button.querySelector('use').getAttribute('href'), '../core/panel/icons.svg#eye');
  button.focus();
  button.click();
  await settle();
  assert.deepEqual(ui.commands().at(-1), { type: 'follow-agent', owner: agent.id, enabled: true });
  await ui.refresh({ ...ui.env.state, agents: [{ ...agent, following: true }] });
  assert.equal(ui.document.activeElement, button);
  assert.equal(button.textContent.trim(), 'Following');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.classList.contains('primary'), true, 'following is filled, so the two states differ');
  assert.equal(button.querySelector('use').getAttribute('href'), '../core/panel/icons.svg#check');
  button.click();
  await settle();
  assert.deepEqual(ui.commands().at(-1), { type: 'follow-agent', owner: agent.id, enabled: false });
});

test('the Agents card sends selection and opens the picker without changing views', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const agent = { id: 'agent:one', label: 'Agent One', tabs: [], steps: [] };
  const agents = [agent];
  ui.env.respond = (request) =>
    request.type === 'send-selection'
      ? { result: { id: 'page' } }
      : request.type === 'pick-element'
        ? undefined
        : ui.defaultReply(request);
  await ui.refresh({ ...ui.env.state, agents });
  const selection = ui.document.querySelector('[data-agent-send="send-selection"]');
  assert.equal(selection.getAttribute('aria-label'), 'Send selection to Agent One');
  selection.click();
  await settle();
  assert.deepEqual(ui.commands().at(-1), { type: 'send-selection', owner: agent.id });
  assert.equal(ui.node('notice-message').textContent, 'Sent to agent.');
  ui.document.querySelector('[data-agent-send="pick-element"]').click();
  await settle();
  assert.deepEqual(ui.commands().at(-1), { type: 'pick-element', owner: agent.id });
  assert.equal(ui.node('notice-message').textContent, 'Click an element on the page. Press Escape to cancel.');
  assert.equal(ui.node('pane-chat').hidden, true);
  ui.env.respond = (request) =>
    request.type === 'pick-element'
      ? { result: null }
      : request.type === 'send-selection'
        ? { error: 'pageSendNoSelection' }
        : ui.defaultReply(request);
  // The first press cancels the pick that is still waiting; the second starts one the page then cancels.
  ui.document.querySelector('[data-agent-send="pick-element"]').click();
  await settle();
  ui.document.querySelector('[data-agent-send="pick-element"]').click();
  await settle();
  assert.equal(ui.node('notice').hidden, true);
  selection.click();
  await settle();
  assert.equal(ui.node('notice-message').textContent, 'Select readable text on the page first.');
  await ui.refresh({ ...ui.env.state, pageSendNotice: 'pageSendNoAgent' });
  assert.equal(ui.node('notice-message').textContent, 'Connect an agent before sending page content.');
});

test('decorative site icons use the neutral fallback on error and keep tab-button focus', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const tab = { tabId: 7, origin: 'https://fixture.test' };
  const refresh = (updates) =>
    ui.refresh({
      ...ui.env.state,
      agents: [{ id: 'agent:one', label: 'Agent One', tabs: [{ ...tab, ...updates }], steps: [] }],
    });
  await refresh({});
  const button = ui.document.querySelector('.agent-tab');
  const fallback = button.querySelector('svg');
  assert.equal(fallback.getAttribute('aria-hidden'), 'true');
  button.focus();
  await refresh({ icon: 'data:image/png;base64,AQID' });
  const icon = button.querySelector('img');
  assert.equal(icon.alt, '');
  assert.equal(icon.getAttribute('aria-hidden'), 'true');
  assert.equal(icon.hidden, true);
  icon.onload();
  assert.equal(fallback.hasAttribute('hidden'), true);
  assert.equal(icon.hidden, false);
  icon.onerror();
  assert.equal(fallback.hasAttribute('hidden'), false);
  assert.equal(icon.hidden, true);
  await refresh({ icon: 'data:image/png;base64,BAUG' });
  icon.onload();
  icon.onerror();
  assert.equal(fallback.hasAttribute('hidden'), false);
  await refresh({});
  assert.equal(button.querySelector('img'), null);
  assert.equal(ui.document.activeElement, button);
});

test('Escape in the sidebar, the same Pick button and another agent cancel a pick', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const agents = ['agent:one', 'agent:two'].map((id) => ({ id, label: id, tabs: [], steps: [] }));
  ui.env.respond = (request) => (request.type === 'pick-element' ? undefined : ui.defaultReply(request));
  await ui.refresh({ ...ui.env.state, agents });
  const [first, second] = ui.document.querySelectorAll('[data-agent-send="pick-element"]');
  const press = (key) => {
    const { KeyboardEvent } = ui.document.defaultView;
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    ui.document.dispatchEvent(event);
    return event;
  };
  const picks = () => ui.commands().filter(({ type }) => type === 'pick-element').length;

  first.click();
  await settle();
  press('Enter');
  assert.equal(ui.node('notice').hidden, false);
  assert.equal(press('Escape').defaultPrevented, true);
  await settle();
  assert.equal(ui.node('notice').hidden, true);
  assert.equal(ui.commands().at(-1).type, 'cancel');
  assert.equal(press('Escape').defaultPrevented, false, 'Escape is left alone once no pick is waiting');

  first.click();
  await settle();
  first.click();
  await settle();
  assert.equal(picks(), 2);
  assert.equal(ui.commands().at(-1).type, 'cancel');
  assert.equal(ui.node('notice').hidden, true);

  first.click();
  await settle();
  second.click();
  await settle();
  assert.deepEqual(
    ui
      .commands()
      .slice(-2)
      .map(({ type, owner }) => [type, owner]),
    [
      ['cancel', undefined],
      ['pick-element', 'agent:two'],
    ],
  );
  assert.equal(ui.node('notice').hidden, false);
});

test('a failed profile change is named in the companion settings', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const shown = async (companionProfileFailed) => {
    await ui.refresh({ ...ui.env.state, companionProfile: '', companionProfileFailed });
    const node = ui.node('companion-profile-failed');
    return node.hidden ? null : node.textContent;
  };
  assert.equal(await shown(undefined), null);
  assert.equal(await shown('typo'), 'Could not connect with profile typo. The previous profile is back.');
  assert.equal(await shown(''), 'Could not connect with profile Default. The previous profile is back.');
});
