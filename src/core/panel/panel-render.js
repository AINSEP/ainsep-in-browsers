import { toolStepKey } from '../tool-steps.js';
import { formatList, formatTime, panelLanguage, setPanelRaw, setPanelText, t } from './panel-copy.js';
import { localizedStatus } from './panel-status-copy.js';
import { rememberCardFocus } from './panel-focus.js';
import { prependIcon, setIcon } from './panel-icons.js';
import { matchesSnapshot } from './panel-tab-tools.js';

// Keep the current controls and their focus when polling returns the same data.
const rendered = new WeakMap();
const displayedProfiles = new WeakMap();
const setupStates = new WeakMap();
const pendingHandoffs = new WeakMap();
function changed(node, value) {
  const key = JSON.stringify([panelLanguage(), value]);
  if (rendered.get(node) === key) return false;
  rendered.set(node, key);
  return true;
}

export function readElements($) {
  return {
    stop: $('stop'),
    badge: $('tab-badge'),
    title: $('tab-title'),
    origin: $('tab-origin'),
    share: $('share'),
    release: $('release'),
    inspect: $('inspect'),
    outline: $('page-outline'),
    chatShare: $('chat-share'),
    requests: $('requests'),
    reviews: $('reviews'),
    activity: $('activity'),
    notice: $('notice'),
    connect: $('connect'),
    status: $('connection-status'),
    light: $('connection-light'),
    messages: $('messages'),
    chatStatus: $('chat-status'),
    send: $('send'),
    clear: $('clear'),
    prompt: $('prompt'),
  };
}

function renderActiveHeading(elements, active, { paused, own }) {
  if (active?.title !== undefined) setPanelRaw(elements.title, active.title);
  else setPanelText(elements.title, 'openPageToShare');
  elements.origin.textContent = active?.origin ?? '';
  if (own) setPanelText(elements.badge, 'sharedWithSidebar');
  else if (active?.ownerLabel) setPanelRaw(elements.badge, active.ownerLabel);
  else setPanelText(elements.badge, paused ? 'stopped' : 'unshared');
  elements.badge.dataset.shared = String(Boolean(active?.owner));
}

function renderShareControls(elements, active, own) {
  elements.share.disabled = !active || own;
  elements.share.hidden = own;
  setPanelText(elements.share, active?.owner ? 'transferToSidebar' : 'shareWithSidebar');
  elements.chatShare.disabled = !active || own;
  setPanelText(elements.chatShare, own ? 'tabShared' : active?.owner ? 'transferToChat' : 'shareTab');
  elements.chatShare.title = active?.title ?? t('openPageToShare');
  elements.inspect.disabled = !own;
  elements.inspect.hidden = !own;
}

function renderAttachments($, active) {
  $('attach').hidden = !active?.owner;
  $('attachments').hidden = !active?.attachments.length;
  $('attachment-names').textContent = active ? formatList(active.attachments) : '';
}

function renderShareRequests(active, requests, { $, button, elements, share }) {
  $('share-request').hidden = requests.length === 0;
  $('share-request-site').textContent = active ? `${active.title} · ${active.origin}` : t('openPageForRequest');
  if (changed(elements.requests, [active?.id, active?.owner, requests])) {
    const choices = () =>
      requests.map(({ id, label }) => {
        const key = active?.owner && active.owner !== id ? 'transferToAgent' : 'shareWithAgent';
        const element = button(t(key, { agent: label }), () => share(id), { icon: 'share' });
        element.disabled = !active;
        return element;
      });
    elements.requests.replaceChildren(...choices());
    $('chat-share-requests').replaceChildren(...choices());
  }
  $('add-tab').disabled = !active || (elements.chatShare.disabled && !requests.length);
}

function approvalCard({ id, label, origin, description }, { button, document, review }) {
  const block = document.createElement('article');
  block.className = 'review';
  block.dataset.focusItem = id;
  const heading = document.createElement('h2');
  heading.textContent = description;
  const details = document.createElement('p');
  details.className = 'secondary';
  details.textContent = `${label} · ${origin}`;
  const actions = document.createElement('div');
  actions.className = 'actions';
  const allow = button(t('reviewAllow'), () => review(id, true), { className: 'primary', icon: 'check' });
  const decline = button(t('reviewDecline'), () => review(id, false), { icon: 'close' });
  allow.dataset.focusControl = 'allow';
  decline.dataset.focusControl = 'decline';
  actions.append(allow, decline);
  block.append(heading, details, actions);
  return block;
}

function renderApprovals(approvals, controls) {
  const { document, elements } = controls;
  const list = elements.reviews;
  if (
    !changed(
      list,
      approvals.map(({ id }) => id),
    )
  )
    return;
  const restore = rememberCardFocus(list, document.querySelector('.main-tabs [aria-selected="true"]'));
  list.replaceChildren(...approvals.map((approval) => approvalCard(approval, controls)));
  list.hidden = approvals.length === 0;
  restore();
}

const handoffTitles = new Map(
  Object.entries({
    login: 'handoffLogin',
    verification: 'handoffVerification',
    sensitive_input: 'handoffSensitiveInput',
    payment: 'handoffPayment',
    permission: 'handoffPermission',
    manual: 'handoffManual',
  }),
);

function handoffHeading(document, { label, reason }) {
  const header = document.createElement('header');
  prependIcon(header, 'lock');
  const copy = document.createElement('div');
  if (label && reason !== 'manual') {
    const status = document.createElement('p');
    status.className = 'secondary';
    setPanelText(status, 'alertHandoffTitle', { agent: label });
    copy.append(status);
  }
  const heading = document.createElement('h2');
  setPanelText(heading, handoffTitles.get(reason) ?? 'handoffOther');
  copy.append(heading);
  header.append(copy);
  return header;
}

function handoffContinue({ id, tabId }, { button, notice, send, pending }) {
  const control = button(t('handoffContinue'), undefined, { className: 'primary', icon: 'arrow' });
  control.dataset.focusControl = 'continue';
  control.onclick = async () => {
    if (pending.has(id)) return;
    // Keep the button focusable while blocking duplicate requests.
    control.setAttribute('aria-disabled', 'true');
    pending.set(id, control);
    try {
      await send('resume-handoff', { handoffId: id, tabId });
    } catch (error) {
      notice(error);
    } finally {
      // A language change or poll can replace the button while the request is pending.
      pending.get(id).removeAttribute('aria-disabled');
      pending.delete(id);
    }
  };
  if (pending.has(id)) {
    control.setAttribute('aria-disabled', 'true');
    pending.set(id, control);
  }
  return control;
}

// A request from a tab that is not in front names that tab and opens it.
function handoffSite({ tabId, origin }, { active, document, button, focusTab }) {
  if (tabId !== active?.id) {
    const caption = t('agentTab', { origin, tab: String(tabId) });
    const open = button(caption, () => focusTab(tabId), { className: 'quiet request-site', icon: 'tab' });
    open.dataset.focusControl = 'tab';
    return open;
  }
  const site = document.createElement('p');
  site.className = 'secondary request-site';
  if (origin) {
    site.textContent = origin;
    prependIcon(site, 'tab');
  }
  site.hidden = !origin;
  return site;
}

function handoffCard({ id, tabId, origin, label, reason, instructions }, alerts, controls) {
  const { button, document, enableAlerts } = controls;
  const request = document.createElement('article');
  request.className = 'review handoff';
  request.dataset.focusItem = id;
  const site = handoffSite({ tabId, origin }, controls);
  const details = document.createElement('p');
  const reasonKeys = { login: 'handoffReasonLogin', verification: 'handoffReasonVerification' };
  details.textContent = instructions || (Object.hasOwn(reasonKeys, reason) ? t(reasonKeys[reason]) : '');
  details.hidden = !details.textContent;
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(handoffContinue({ id, tabId }, controls));
  if (alerts === false) actions.append(button(t('enableAlerts'), enableAlerts, { icon: 'bellring' }));
  request.append(handoffHeading(document, { label, reason }), site, details, actions);
  return request;
}

// Every waiting request is listed: an agent's tab is often not the one in front. The front tab's request is first.
function renderHandoffs({ active, handoffs = [], alerts }, controls) {
  const { $, document } = controls;
  const behind = ({ tabId }) => Number(tabId !== active?.id);
  const waiting = [...handoffs].sort((a, b) => behind(a) - behind(b));
  const list = $('handoffs');
  if (!changed(list, [alerts, active?.id, waiting])) return;
  const restore = rememberCardFocus(list, document.querySelector('.main-tabs [aria-selected="true"]'));
  list.hidden = !waiting.length;
  if (!pendingHandoffs.has(list)) pendingHandoffs.set(list, new Map());
  const context = { ...controls, active, pending: pendingHandoffs.get(list) };
  list.replaceChildren(...waiting.map((handoff) => handoffCard(handoff, alerts, context)));
  restore();
}

function activityItem(document, { at, message, copy, site }) {
  const item = document.createElement('li');
  const time = document.createElement('time');
  const date = new Date(at);
  time.className = 'activity-time';
  time.dateTime = date.toISOString();
  time.textContent = formatTime(date);
  const text = document.createElement('div');
  text.textContent = copy ? t(copy.key, copy.values) : message;
  if (site && !copy?.values?.origin) {
    const hostname = document.createElement('span');
    hostname.className = 'activity-site';
    hostname.textContent = site;
    text.append(hostname);
  }
  item.append(time, text);
  return item;
}

function stepStatus(outcome) {
  const label = localizedStatus(outcome);
  return label.slice(0, 1).toLocaleUpperCase(panelLanguage()) + label.slice(1);
}

function historyItem(document, { id, prompt, tabs, steps, outcome, result }, open) {
  const item = document.createElement('li');
  const details = document.createElement('details');
  details.dataset.taskId = id;
  details.open = open;
  const summary = document.createElement('summary');
  const heading = document.createElement('div');
  const badge = document.createElement('span');
  badge.className = 'pill history-outcome';
  badge.dataset.outcome = outcome;
  badge.textContent = outcome === 'completed' ? t('historyCompletedBadge') : localizedStatus(outcome);
  if (outcome === 'completed') prependIcon(badge, 'check');
  const name = document.createElement('h3');
  name.textContent = prompt;
  heading.append(badge, name);
  summary.append(heading);
  const scope = document.createElement('p');
  scope.className = 'secondary';
  scope.textContent = tabs.length
    ? t('historyTabs', { count: tabs.length, tabs: formatList(tabs.map(String)) })
    : t('historyNoTabs');
  const list = document.createElement('ol');
  for (const { name, outcome } of steps) {
    const step = document.createElement('li');
    step.textContent = t('activityEntry', { name: t(toolStepKey(name)), status: stepStatus(outcome) });
    list.append(step);
  }
  details.append(summary, scope, list);
  if (result) {
    const reply = document.createElement('p');
    reply.className = 'history-result';
    reply.textContent = result;
    details.append(reply);
  }
  item.append(details);
  return item;
}

function renderCompanionIcon(icon, light, status) {
  const state = status === 'Connected' ? 'connected' : status === 'Connecting…' ? 'pending' : 'off';
  const label = { connected: 'companionConnected', pending: 'companionConnecting', off: 'companionNotConnected' }[
    state
  ];
  icon.dataset.copyLabel = label;
  setIcon(icon, state === 'off' ? 'unplug' : 'plug');
  icon.dataset.state = state;
  light.dataset.state = state;
  icon.setAttribute('aria-label', t(label));
}

function renderProfile($, document, { saved, nativeStatus, failed }) {
  const failure = $('companion-profile-failed');
  failure.hidden = failed === undefined;
  if (failed !== undefined) setPanelText(failure, 'companionProfileFailed', { profile: failed || t('default') });
  const profile = $('companion-profile');
  if (document.activeElement !== profile && saved !== undefined && displayedProfiles.get(profile) !== saved) {
    profile.value = saved;
    displayedProfiles.set(profile, saved);
  }
  profile.disabled = nativeStatus === 'Connected' || saved === undefined;
  $('save-companion-profile').disabled = profile.disabled;
}

function renderHistory(list, tasks, document) {
  if (!changed(list, tasks)) return;
  const expanded = [...list.querySelectorAll('details')].filter((entry) => entry.open);
  const opened = new Set(expanded.map(({ dataset }) => dataset.taskId));
  list.replaceChildren(...tasks.map((entry) => historyItem(document, entry, opened.has(entry.id))));
}

function renderCompanionSetup(setup, connected) {
  const previous = setupStates.get(setup) ?? true;
  if (previous === 'manual') return;
  if (setup.open !== previous) {
    setupStates.set(setup, 'manual');
    return;
  }
  setup.open = !connected;
  setupStates.set(setup, setup.open);
}

export function renderStatus(next, { $, document, elements }) {
  const { activity, nativeStatus, nativeEnabled, tasks = [] } = next;
  renderHistory($('task-history'), tasks, document);
  if (changed(elements.activity, activity))
    elements.activity.replaceChildren(...activity.map((entry) => activityItem(document, entry)));
  // Rewriting an unchanged live region makes some screen readers announce it again.
  setPanelRaw(elements.status, localizedStatus(nativeStatus));
  $('companion-install-profile').textContent = next.companionProfile ? ` --profile ${next.companionProfile}` : '';
  setPanelText(elements.connect, nativeEnabled ? 'disconnect' : 'connectCompanion');
  elements.connect.dataset.copyLabel = nativeEnabled ? 'disconnectCompanion' : 'connectCompanion';
  elements.connect.setAttribute('aria-label', t(elements.connect.dataset.copyLabel));
  setIcon(elements.connect, nativeEnabled ? 'unplug' : 'plug');
  elements.connect.classList.toggle('primary', !nativeEnabled);
  elements.connect.disabled = false;
  renderCompanionIcon($('companion-status'), elements.light, nativeStatus);
  const connected = nativeStatus === 'Connected';
  $('agent-settings').dataset.connected = String(connected);
  elements.status.closest('.companion').dataset.disconnected = String(nativeStatus === 'Disconnected');
  setPanelText($('agents-lead'), connected ? 'agentsLeadConnected' : 'agentsLead');
  renderCompanionSetup($('companion-setup'), connected);
  const profile = $('companion-profile-label');
  profile.hidden = !connected;
  if (next.companionProfile) setPanelRaw(profile, next.companionProfile);
  else setPanelText(profile, 'default');
  const failed = next.companionProfileFailed;
  renderProfile($, document, { saved: next.companionProfile, nativeStatus, failed });
}

export function renderTab(next, controls) {
  const { active, panel, paused, requests, approvals, handoffs = [] } = next;
  const { $, elements, screenshot, snapshotTab } = controls;
  const own = Boolean(active?.owner && active.owner === panel);
  renderActiveHeading(elements, active, { paused, own });
  renderShareControls(elements, active, own);
  screenshot?.render(own);
  renderAttachments($, active);
  elements.release.hidden = !active?.owner;
  $('take-over').hidden = !active?.owner || handoffs.some(({ tabId }) => tabId === active.id);
  if (!own || !matchesSnapshot(active, snapshotTab)) elements.outline.hidden = true;
  renderShareRequests(active, requests, controls);
  renderApprovals(approvals, controls);
  renderHandoffs(next, controls);
}
