import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { readElements, renderStatus, renderTab } from '../../../../src/core/panel/panel-render.js';
import { validateProfileAlias } from '../../../../src/protocol/profile.js';
import { sessionTools } from '../../../../src/protocol/session-tool-definitions.js';
import { deferred, panelDom, settle } from '../../../fixtures/panel-dom.mjs';

async function fixture(t) {
  const { document, node: $ } = await panelDom(t, 'firefox');
  const elements = readElements($);
  const reviews = [];
  const screenshotCalls = [];
  const sends = [];
  const previewNode = document.createElement('figure');
  const controls = {
    $,
    document,
    elements,
    snapshotTab: { id: 7, origin: 'https://fixture.test' },
    button(text, click) {
      const button = document.createElement('button');
      button.textContent = text;
      button.onclick = click;
      return button;
    },
    review: (id, allow) => reviews.push({ id, allow }),
    send: async (type, fields) => sends.push({ type, fields }),
    screenshot: {
      render: (own) => screenshotCalls.push(own),
      approvalPreview: (preview, points) => {
        screenshotCalls.push({ preview, points });
        return previewNode;
      },
    },
  };
  return { $, controls, reviews, screenshotCalls, previewNode, sends };
}

test('sidebar renders tab ownership, attachments, and the existing approval and handoff controls', async (t) => {
  const { $, controls, reviews, screenshotCalls, previewNode, sends } = await fixture(t);
  const view = {
    panel: 'panel',
    paused: true,
    requests: [{ id: 'agent', label: 'Agent' }],
    approvals: [],
  };
  renderTab(view, controls);
  assert.equal($('tab-badge').textContent, 'Stopped', 'show the paused state when no tab is shared');
  assert.equal($('requests').children[0].disabled, true, 'disable requests when there is no active tab');
  renderTab({ ...view, paused: false }, controls);
  assert.equal($('tab-badge').textContent, 'Unshared', 'show the unshared state when available');

  const active = {
    id: 7,
    title: 'Fixture',
    origin: 'https://fixture.test',
    owner: 'agent',
    ownerLabel: 'Agent',
    attachments: ['a.pdf'],
  };
  const preview = { data: 'fixture' };
  const points = [{ x: 2, y: 3 }];
  const approvals = [{ id: 'approval', origin: active.origin, description: 'Approve', preview, points }];
  const handoffs = [
    { id: 'handoff', tabId: 7, reason: 'login' },
    { id: 'other-tab', tabId: 6 },
  ];
  const shared = { ...view, active, approvals, handoffs };
  renderTab(shared, controls);
  assert.equal($('chat-share').textContent.trim(), 'Transfer to chat', 'offer to transfer the agent-owned tab');
  assert.equal($('attachment-names').textContent, 'a.pdf', 'show the attachment on the active tab');
  const [card] = $('reviews').children;
  assert.equal(card.children[2], previewNode, 'place the masked preview before review actions');
  card.children[3].children[1].click();
  assert.deepEqual(reviews, [{ id: 'approval', allow: false }], 'decline the displayed approval');
  assert.deepEqual(screenshotCalls.at(-1), { preview, points }, 'forward the existing preview and its points');
  assert.equal($('handoffs').children.length, 1, 'display handoffs for the active tab only');
  assert.equal(
    $('handoffs').children[0].children[2].textContent,
    'Login',
    'use the handoff reason if instructions are absent',
  );
  $('handoffs').querySelector('button').click();
  assert.deepEqual(sends, [{ type: 'resume-handoff', fields: { handoffId: 'handoff', tabId: 7 } }]);
  renderTab(shared, controls);
  assert.equal($('reviews').children[0], card, 'keep the existing review card on an unchanged refresh');

  $('page-outline').hidden = false;
  renderTab({ ...view, active: { ...active, owner: view.panel } }, controls);
  assert.equal($('chat-share').textContent.trim(), 'Tab shared', 'show that the sidebar owns the tab');
  assert.equal($('page-outline').hidden, false, 'keep the outline for the current snapshot tab');
  renderTab({ ...view, active: { ...active, id: 8, owner: view.panel } }, controls);
  assert.equal($('page-outline').hidden, true, 'hide an outline from another tab');
});

test('a waiting card offers alerts only while they are off', async (t) => {
  const { $, controls, sends } = await fixture(t);
  const enableAlerts = t.mock.fn();
  const active = { id: 7, origin: 'https://fixture.test', attachments: [] };
  const view = { panel: 'panel', requests: [], approvals: [], active };
  const labels = (alerts) => {
    renderTab(
      { ...view, alerts, handoffs: [{ id: 'handoff', tabId: 7, reason: 'login' }] },
      { ...controls, enableAlerts },
    );
    return [...$('handoffs').querySelectorAll('button')].map((button) => button.textContent);
  };
  assert.deepEqual(labels(true), ['Continue']);
  assert.equal($('handoffs').querySelectorAll('p')[1].textContent, 'Login');
  assert.deepEqual(labels(false), ['Continue', 'Enable alerts'], 'an unchanged card gets the button');
  $('handoffs').querySelectorAll('button')[1].click();
  assert.equal(enableAlerts.mock.callCount(), 1);
  assert.deepEqual(sends, [], 'the wait continues');
  renderTab({ ...view, alerts: true, handoffs: [{ id: 'older-handoff', tabId: 7 }] }, { ...controls, enableAlerts });
  assert.equal($('handoffs').querySelectorAll('p')[1].textContent, '', 'an older request can omit optional detail');
});

test('refresh preserves a focused profile edit', async (t) => {
  const { $, controls } = await fixture(t);
  const profile = $('companion-profile');
  profile.value = 'typing';
  profile.focus();
  assert.equal(controls.document.activeElement, profile);
  renderStatus({ activity: [], nativeStatus: 'Connected', nativeEnabled: true, companionProfile: 'saved' }, controls);
  assert.equal(profile.value, 'typing', 'preserve the focused input');
  assert.equal($('save-companion-profile').disabled, true, 'disable profile edits while connected');
  assert.equal($('companion-setup').open, false);
  assert.equal($('connection-light').dataset.state, 'connected', 'render the connected status');
  assert.equal($('companion-status').getAttribute('aria-label'), 'Companion connected');
  renderStatus({ activity: [], nativeStatus: 'Connecting…', nativeEnabled: true }, controls);
  assert.equal($('connection-light').dataset.state, 'pending', 'render an enabled companion that is not connected yet');
  assert.equal($('companion-status').getAttribute('aria-label'), 'Companion connecting');
  assert.equal($('connect').textContent.trim(), 'Disconnect');
  assert.equal($('connect').getAttribute('aria-label'), 'Disconnect companion');
  renderStatus(
    { activity: [], nativeStatus: 'Companion not installed', nativeEnabled: true, companionProfile: 'saved' },
    controls,
  );
  assert.equal($('connection-status').textContent, 'Companion not installed');
  assert.equal($('companion-status').dataset.state, 'off');
  assert.equal($('companion-install-profile').textContent, ' --profile saved');
  $('model').focus();
  assert.equal(controls.document.activeElement, $('model'));
  renderStatus({ activity: [], nativeStatus: 'Disconnected', nativeEnabled: false }, controls);
  assert.equal($('connection-light').dataset.state, 'off', 'render a disconnected companion');
  assert.equal($('companion-status').getAttribute('aria-label'), 'Companion not connected');
  assert.equal($('connect').textContent.trim(), 'Connect companion');
  assert.equal(profile.disabled, true, 'disable the profile while storage is unavailable');
  renderStatus(
    { activity: [], nativeStatus: 'Disconnected', nativeEnabled: false, companionProfile: 'saved' },
    controls,
  );
  assert.equal(profile.value, 'saved', 'show the saved profile once the input is no longer focused');
  assert.equal(profile.disabled, false, 'enable edits after disconnect');
});

test('activity entries show a 24-hour timestamp and put a hostname under site actions', async (t) => {
  const { $, controls } = await fixture(t);
  const at = new Date(2026, 0, 2, 23, 4, 5).getTime();
  renderStatus(
    {
      activity: [
        { at, site: 'fixture.test', copy: { key: 'activityClick' } },
        {
          at,
          site: 'fixture.test',
          copy: { key: 'activityTabShared', values: { origin: 'fixture.test', agent: 'Agent' } },
        },
        { at, site: 'notes.example', copy: { key: 'activityTabReleased', values: { origin: 'notes.example' } } },
        { at, message: 'Read the clipboard text.' },
      ],
      nativeStatus: 'Disconnected',
      nativeEnabled: false,
    },
    controls,
  );
  const [click, shared, released, clipboard] = $('activity').children;
  const [time, text] = click.children;
  assert.equal(time.tagName, 'TIME');
  assert.equal(time.className, 'activity-time');
  assert.equal(time.dateTime, new Date(at).toISOString());
  assert.equal(time.textContent, '23:04:05');
  assert.equal(text.firstChild.textContent, 'Click dispatched.');
  assert.equal(text.querySelector('.activity-site').textContent, 'fixture.test');
  assert.equal(shared.children[1].textContent, 'Shared fixture.test with Agent.');
  assert.equal(released.children[1].textContent, 'Released notes.example.');
  assert.equal(clipboard.children[1].textContent, 'Read the clipboard text.');
  for (const row of [shared, released, clipboard]) assert.equal(row.querySelector('.activity-site'), null);
});

test('Activity gives the time track the width of its content', async (t) => {
  const { document, window, node } = await panelDom(t, 'firefox');
  const style = document.createElement('style');
  style.textContent = await readFile(new URL('../../../../src/core/panel/panel.css', import.meta.url), 'utf8');
  document.head.append(style);
  const entry = document.createElement('li');
  node('activity').append(entry);
  assert.equal(window.getComputedStyle(entry).gridTemplateColumns, 'max-content minmax(0, 1fr)');
});

test('task history renders large tab IDs as identifiers in the formatted list', async (t) => {
  const { $, controls } = await fixture(t);
  renderStatus(
    {
      activity: [],
      nativeStatus: 'Disconnected',
      nativeEnabled: false,
      tasks: [
        { prompt: 'One tab', tabs: [1817650413], steps: [], outcome: 'completed' },
        { prompt: 'Two tabs', tabs: [1817650413, 1917650413], steps: [], outcome: 'completed' },
      ],
    },
    controls,
  );
  const scopes = [...$('task-history').querySelectorAll('p')].map(({ textContent }) => textContent);
  assert.deepEqual(scopes, ['Tab 1817650413', 'Tabs 1817650413 and 1917650413']);
});

test('review actions remain available when an approval has no preview', async (t) => {
  const { $, controls } = await fixture(t);
  const approvals = [{ id: 'text', description: 'Review', origin: 'https://fixture.test' }];
  renderTab({ requests: [], approvals, panel: 'sidebar' }, controls);
  assert.equal($('reviews').querySelectorAll('button').length, 2);
  assert.equal($('reviews').querySelector('figure'), null);
});

test('both panel inputs enforce the protocol profile alias boundaries', async (t) => {
  const longest = `a${'0'.repeat(22)}_`;
  assert.equal(validateProfileAlias(longest), longest);
  assert.throws(() => validateProfileAlias(`${longest}0`));
  assert.throws(() => validateProfileAlias('2work'));
  for (const browser of ['chrome', 'firefox']) {
    const { node } = await panelDom(t, browser);
    const field = node('companion-profile');
    const pattern = new RegExp(`^(?:${field.getAttribute('pattern')})$`);
    assert.equal(field.getAttribute('maxlength'), String(longest.length), browser);
    assert.equal(pattern.test(longest), true, browser);
    assert.equal(pattern.test(`${longest}0`), false, browser);
    assert.equal(pattern.test('2work'), false, browser);
  }
});

test('task history stays expanded when its live result changes', async (t) => {
  const { $, controls } = await fixture(t);
  const task = { id: 'task', outcome: 'running', prompt: 'Find notes', tabs: [7], steps: [] };
  const view = { nativeStatus: 'Connected', nativeEnabled: true, activity: [] };
  renderStatus({ ...view, tasks: [task] }, controls);
  $('task-history').querySelector('details').open = true;
  renderStatus({ ...view, tasks: [{ ...task, outcome: 'completed', result: 'Notes found.' }] }, controls);
  const details = $('task-history').querySelector('details');
  assert.equal(details.open, true);
  assert.equal(details.querySelector('.history-result').textContent, 'Notes found.');
  assert.equal(details.querySelector('.history-outcome').textContent, 'Completed');
});

test('every protocol handoff reason is displayed without raw codes', async (t) => {
  const { $, controls } = await fixture(t);
  const view = { requests: [], approvals: [], active: { id: 7, attachments: [] } };
  const titles = {
    login: 'Sign in to continue',
    verification: 'Verify to continue',
    sensitive_input: 'Enter sensitive information to continue',
    payment: 'Complete the payment to continue',
    permission: 'Review the permission request to continue',
    manual: 'You have control of this tab',
  };
  for (const reason of sessionTools.browser_handoff.inputSchema.properties.reason.enum) {
    renderTab({ ...view, handoffs: [{ id: reason, tabId: 7, reason, label: 'Notes agent' }] }, controls);
    const card = $('handoffs').querySelector('article');
    assert.equal(card.querySelector('h2').textContent, titles[reason]);
    assert.equal(card.textContent.includes('Notes agent needs you'), reason !== 'manual');
  }
});

test('pending Continue is guarded across handoff card rebuilds', async (t) => {
  const { $, controls } = await fixture(t);
  $('task-prompts').hidden = false;
  const result = deferred();
  const send = t.mock.fn(() => result.promise);
  const notice = t.mock.fn();
  const view = {
    requests: [],
    approvals: [],
    active: { id: 7, attachments: [] },
    handoffs: [{ id: 'waiting', tabId: 7, reason: 'manual', instructions: 'Use the fixture.' }],
  };
  const button = () => $('handoffs').querySelector('button');
  const render = (alerts) => renderTab({ ...view, alerts }, { ...controls, send, notice });
  render(true);
  button().focus();
  button().click();
  button().onclick();
  assert.equal(button().getAttribute('aria-disabled'), 'true');
  assert.equal(controls.document.activeElement, button());
  render(false);
  button().onclick();
  assert.equal(button().getAttribute('aria-disabled'), 'true');
  assert.equal(controls.document.activeElement, button());
  assert.equal(send.mock.callCount(), 1);
  const error = new Error('Please retry');
  result.reject(error);
  await settle();
  assert.equal(notice.mock.calls[0].arguments[0], error);
  assert.equal(button().hasAttribute('aria-disabled'), false);
  assert.equal(controls.document.activeElement, button());
});

test('approval rebuilds keep focus on the same action and request', async (t) => {
  const { $, controls } = await fixture(t);
  $('task-prompts').hidden = false;
  const original = { id: 'original', description: 'Review this change' };
  const added = { id: 'added', description: 'Review another change' };
  const view = { requests: [], approvals: [original] };
  renderTab(view, controls);
  const decline = $('reviews').querySelector('button:last-child');
  decline.focus();
  assert.equal(controls.document.activeElement, decline);
  renderTab({ ...view, approvals: [added, original] }, controls);
  const rebuilt = $('reviews').lastElementChild.querySelector('button:last-child');
  assert.notEqual(rebuilt, decline);
  assert.equal(controls.document.activeElement, rebuilt);
  renderTab({ ...view, approvals: [added] }, controls);
  assert.equal(controls.document.activeElement, $('agents-tab'));
});

test('manual closure of companion setup persists through reconnect attempts', async (t) => {
  const { $, controls } = await fixture(t);
  const setup = $('companion-setup');
  const render = (nativeStatus) => renderStatus({ activity: [], nativeStatus, nativeEnabled: true }, controls);
  render('Disconnected');
  assert.equal(setup.open, true);
  setup.open = false;
  for (const status of ['Connecting…', 'Disconnected', 'Connected', 'Connecting…', 'Disconnected']) {
    render(status);
    assert.equal(setup.open, false, status);
  }
  setup.open = true;
  render('Connecting…');
  assert.equal(setup.open, true, 'a later manual choice remains in effect');
});

test('the disconnected companion exposes its status and puts the explanation before Connect in both panels', async (t) => {
  for (const browser of ['chrome', 'firefox']) {
    const { document, node: $ } = await panelDom(t, browser);
    const render = (nativeStatus, nativeEnabled) =>
      renderStatus({ activity: [], nativeStatus, nativeEnabled }, { $, document, elements: readElements($) });
    const card = $('connection-status').closest('.companion');
    render('Disconnected', false);
    assert.equal(card.dataset.disconnected, 'true');
    assert.equal($('connection-status').getAttribute('role'), 'status');
    assert.equal($('connection-status').textContent, 'Disconnected');
    assert.ok(
      card.querySelector('.companion-lead').compareDocumentPosition($('connect')) &
        document.defaultView.Node.DOCUMENT_POSITION_FOLLOWING,
    );
    assert.ok($('connect').classList.contains('primary'));
    for (const status of ['Connecting…', 'Companion not installed', 'Connected']) {
      render(status, true);
      assert.equal(card.dataset.disconnected, 'false');
      assert.equal($('connect').textContent.trim(), 'Disconnect');
    }
  }
});

test('task steps begin with an uppercase status while sentence copy is unchanged', async (t) => {
  const { $, controls } = await fixture(t);
  const statuses = ['completed', 'failed', 'interrupted', 'running', 'Stopped'];
  const task = {
    id: 'task',
    outcome: 'running',
    prompt: 'Find notes',
    tabs: [],
    steps: statuses.map((outcome) => ({ name: 'browser_open', outcome })),
  };
  renderStatus({ nativeStatus: 'Connected', nativeEnabled: true, activity: [], tasks: [task] }, controls);
  const steps = [...$('task-history').querySelectorAll('details ol > li')].map((li) =>
    li.textContent.split(' · ').at(-1),
  );
  assert.deepEqual(steps, ['Completed', 'Failed', 'Interrupted', 'Running', 'Stopped']);
  assert.equal($('task-history').querySelector('.history-outcome').textContent, 'running');
});
