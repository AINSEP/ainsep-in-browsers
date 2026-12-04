import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindPanelTabs,
  readElements,
  renderStatus,
  renderTab,
  selectPane,
} from '../../../../src/core/panel/panel-render.js';

function node() {
  const attributes = new Map();
  return {
    children: [],
    dataset: {},
    events: new Map(),
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: (name) => attributes.get(name),
    addEventListener(type, listener) {
      this.events.set(type, listener);
    },
    focus() {
      this.focused = true;
    },
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
  };
}

function fixture() {
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  const document = { createElement: node };
  const elements = readElements($);
  const reviews = [];
  const screenshotCalls = [];
  const previewNode = node();
  const controls = {
    $,
    document,
    elements,
    readSnapshotTab: () => 7,
    button: (text, click) => ({ text, click }),
    review: (id, allow, site) => reviews.push(site ? { id, allow, site } : { id, allow }),
    screenshot: {
      render: (own) => screenshotCalls.push(own),
      approvalPreview: (preview, points) => {
        screenshotCalls.push({ preview, points });
        return previewNode;
      },
    },
  };
  return { $, controls, reviews, screenshotCalls, previewNode };
}

test('sidebar renders tab ownership, attachments, and the existing approval and handoff controls', () => {
  const { $, controls, reviews, screenshotCalls, previewNode } = fixture();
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
  const embeds = [
    { origin: 'https://embedded.test', frameId: 1 },
    { origin: 'https://embedded.test', frameId: 2, shared: true },
  ];
  const handoffs = [
    { id: 'handoff', tabId: 7, reason: 'Login' },
    { id: 'other-tab', tabId: 6 },
  ];
  const shared = { ...view, active, approvals, embeds, handoffs };
  renderTab(shared, controls);
  assert.equal($('chat-share').textContent, 'Transfer to chat', 'offer to transfer the agent-owned tab');
  assert.equal($('attachment-names').textContent, 'a.pdf', 'show the attachment on the active tab');
  assert.deepEqual(
    $('embedded-frame-actions').children.map(({ text }) => text),
    ['Share https://embedded.test (frame 1)', 'Release https://embedded.test (frame 2)'],
    'identify frames when they share an origin',
  );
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
  renderTab(shared, controls);
  assert.equal($('reviews').children[0], card, 'keep the existing review card on an unchanged refresh');

  $('page-outline').hidden = false;
  renderTab({ ...view, active: { ...active, owner: view.panel } }, controls);
  assert.equal($('chat-share').textContent, 'Tab shared', 'show that the sidebar owns the tab');
  assert.equal($('page-outline').hidden, false, 'keep the outline for the current snapshot tab');
  renderTab({ ...view, active: { ...active, id: 8, owner: view.panel } }, controls);
  assert.equal($('page-outline').hidden, true, 'hide an outline from another tab');
});

test('sidebar tabs wrap on arrow keys and refresh preserves a focused profile edit', () => {
  const { $, controls } = fixture();
  const tabs = [$('first'), $('last')];
  tabs[0].setAttribute('aria-controls', 'pane-first');
  tabs[1].setAttribute('aria-controls', 'pane-last');
  bindPanelTabs(tabs, (selected) => selectPane(selected, tabs, $));
  let handled = false;
  const key = (name) =>
    tabs[0].events.get('keydown')({
      key: name,
      preventDefault: () => {
        handled = true;
      },
    });
  key('Escape');
  assert.equal(handled, false, 'leave unrelated keys alone');
  key('ArrowLeft');
  assert.equal(handled, true, 'consume an arrow key used for tab navigation');
  assert.equal(tabs[1].focused, true, 'wrap to the last tab');
  assert.equal($('pane-last').hidden, false, 'show the selected pane');
  tabs[0].events.get('click')();
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true', 'click to select the first tab');
  assert.equal(tabs[1].tabIndex, -1, 'keep only the selected tab in the tab order');

  const profile = $('companion-profile');
  controls.document.activeElement = profile;
  profile.value = 'typing';
  renderStatus({ activity: [], nativeStatus: 'Connected', nativeEnabled: true, companionProfile: 'saved' }, controls);
  assert.equal(profile.value, 'typing', 'preserve the focused input');
  assert.equal($('save-companion-profile').disabled, true, 'disable profile edits while connected');
  assert.equal($('connection-light').dataset.state, 'connected', 'render the connected status');
  renderStatus({ activity: [], nativeStatus: 'Reconnecting…', nativeEnabled: true }, controls);
  assert.equal($('connection-light').dataset.state, 'pending', 'render an enabled companion that is not connected yet');
  controls.document.activeElement = null;
  renderStatus({ activity: [], nativeStatus: 'Disconnected', nativeEnabled: false }, controls);
  assert.equal($('connection-light').dataset.state, 'off', 'render a disconnected companion');
  assert.equal(profile.disabled, true, 'disable the profile while storage is unavailable');
  renderStatus(
    { activity: [], nativeStatus: 'Disconnected', nativeEnabled: false, companionProfile: 'saved' },
    controls,
  );
  assert.equal(profile.value, 'saved', 'show the saved profile once the input is no longer focused');
  assert.equal(profile.disabled, false, 'enable edits after disconnect');
});

test('activity entries render a machine-readable time beside the message', () => {
  const { $, controls } = fixture();
  const at = Date.UTC(2026, 0, 2, 3, 4, 5);
  renderStatus(
    { activity: [{ at, message: 'Tab shared' }], nativeStatus: 'Disconnected', nativeEnabled: false },
    controls,
  );
  const [item] = $('activity').children;
  const [time, text] = item.children;
  assert.equal(time.className, 'activity-time');
  assert.equal(time.dateTime, '2026-01-02T03:04:05.000Z');
  assert.equal(time.textContent, new Date(at).toLocaleTimeString());
  assert.equal(text.textContent, 'Tab shared');
});

test('site approvals explain their scope and pass the site origin only when allowed', () => {
  const { $, controls, reviews } = fixture();
  const approval = {
    id: 'site',
    label: 'MCP session 1',
    origin: 'https://news.test',
    description: 'Open https://news.test/ and let this session open other pages on https://news.test',
    site: true,
  };
  renderTab({ panel: 'panel', paused: false, requests: [], approvals: [approval] }, controls);
  const [card] = $('reviews').children;
  assert.deepEqual(
    card.children.slice(0, 3).map(({ textContent }) => textContent),
    [
      approval.description,
      'MCP session 1 · https://news.test',
      'Lets this session open and navigate pages on this site until it disconnects. Clicks, typing and other actions still ask.',
    ],
    'describe the site, the session and what the approval covers',
  );
  const [allow, decline] = card.children[3].children;
  assert.deepEqual([allow.text, decline.text], ['Allow site', 'Decline'], 'label the site decision');
  allow.click();
  decline.click();
  assert.deepEqual(
    reviews,
    [
      { id: 'site', allow: true, site: 'https://news.test' },
      { id: 'site', allow: false },
    ],
    'request host access only for an allowed site',
  );
});
